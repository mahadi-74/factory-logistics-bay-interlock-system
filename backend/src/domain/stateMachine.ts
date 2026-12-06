import crypto from "crypto";
import {
  AuditEntryInput,
  ControllerAckInput,
  Corridor,
  CreateJunctionInput,
  DEFAULT_TIMING_CONFIG,
  DIRECTIONS,
  Direction,
  DirectionQueueState,
  DomainConflictError,
  JunctionMode,
  JunctionState,
  OperatorCommandInput,
  QueuedVehicleState,
  ScheduledTimerIntent,
  ScheduledTimerKind,
  SignalPhase,
  StateTransitionResult,
  TelemetryEventInput,
  ValidationError,
} from "./types";
import {
  assertLegalPhaseTransition,
  assertNoConflictingGreens,
  assertSafetyInvariants,
  corridorToGreenPhase,
  corridorToYellowPhase,
  directionToCorridor,
  isGreenPhase,
  isYellowPhase,
  phaseToCorridor,
  phaseToSignals,
  signalsEqual,
} from "./invariants";
import { selectNextCorridor } from "./scheduler";

function generateId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function createEmptyDirectionQueue(
  direction: Direction
): DirectionQueueState {
  return {
    direction,
    vehicleCount: 0,
    emergencyCount: 0,
    truckCount: 0,
    forkliftCount: 0,
    employeeCount: 0,
    oldestArrivedAt: null,
  };
}

export function createInitialJunctionState(
  input: CreateJunctionInput,
  now: Date
): JunctionState {
  const nowIso = now.toISOString();
  const timing = {
    ...DEFAULT_TIMING_CONFIG,
    ...(input.timing ?? {}),
  };

  const allRed = phaseToSignals("ALL_RED");

  const state: JunctionState = {
    id: input.id,
    name: input.name,
    mode: "AUTOMATIC",
    desiredPhase: "ALL_RED",
    actualPhase: "ALL_RED",
    desiredSignals: { ...allRed },
    actualSignals: { ...allRed },
    targetPhase: null,
    transitionId: null,
    transitionStartedAt: null,
    phaseEnteredAt: nowIso,
    manualExpiresAt: null,
    controllerStatus: "ONLINE",
    pendingCommand: null,
    degradedReason: null,
    timing,
    queues: {
      NORTH: createEmptyDirectionQueue("NORTH"),
      SOUTH: createEmptyDirectionQueue("SOUTH"),
      EAST: createEmptyDirectionQueue("EAST"),
      WEST: createEmptyDirectionQueue("WEST"),
    },
    queuedVehicles: [],
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  assertSafetyInvariants(state);
  return state;
}

function cloneState(state: JunctionState): JunctionState {
  return {
    ...state,
    desiredSignals: { ...state.desiredSignals },
    actualSignals: { ...state.actualSignals },
    pendingCommand: state.pendingCommand ? { ...state.pendingCommand } : null,
    timing: { ...state.timing },
    queues: {
      NORTH: { ...state.queues.NORTH },
      SOUTH: { ...state.queues.SOUTH },
      EAST: { ...state.queues.EAST },
      WEST: { ...state.queues.WEST },
    },
    queuedVehicles: state.queuedVehicles.map((v) => ({ ...v })),
  };
}

function rebuildQueuesFromVehicles(
  vehicles: QueuedVehicleState[]
): Record<Direction, DirectionQueueState> {
  const queues: Record<Direction, DirectionQueueState> = {
    NORTH: createEmptyDirectionQueue("NORTH"),
    SOUTH: createEmptyDirectionQueue("SOUTH"),
    EAST: createEmptyDirectionQueue("EAST"),
    WEST: createEmptyDirectionQueue("WEST"),
  };

  for (const v of vehicles) {
    const q = queues[v.direction];
    q.vehicleCount += 1;
    if (v.vehicleType === "EMERGENCY") q.emergencyCount += 1;
    else if (v.vehicleType === "TRUCK") q.truckCount += 1;
    else if (v.vehicleType === "FORKLIFT") q.forkliftCount += 1;
    else if (v.vehicleType === "EMPLOYEE_VEHICLE") q.employeeCount += 1;

    if (
      q.oldestArrivedAt === null ||
      new Date(v.arrivedAt).getTime() < new Date(q.oldestArrivedAt).getTime()
    ) {
      q.oldestArrivedAt = v.arrivedAt;
    }
  }

  return queues;
}

function hasActiveEmergency(state: JunctionState): {
  ns: boolean;
  ew: boolean;
} {
  return {
    ns:
      state.queues.NORTH.emergencyCount > 0 ||
      state.queues.SOUTH.emergencyCount > 0,
    ew:
      state.queues.EAST.emergencyCount > 0 ||
      state.queues.WEST.emergencyCount > 0,
  };
}

function issueDesiredPhaseChange(
  state: JunctionState,
  newPhase: SignalPhase,
  now: Date,
  options?: { allowFailSafeAllRed?: boolean }
): {
  commandId: string;
  deadlineAt: string;
} {
  assertLegalPhaseTransition(state.desiredPhase, newPhase, options);

  const nowIso = now.toISOString();
  const newSignals = phaseToSignals(newPhase);
  assertNoConflictingGreens(newSignals, "desired_signals");

  const commandId = generateId("cmd");
  const deadlineAt = new Date(
    now.getTime() + state.timing.ackTimeoutMs
  ).toISOString();

  state.desiredPhase = newPhase;
  state.desiredSignals = newSignals;
  state.phaseEnteredAt = nowIso;
  state.updatedAt = nowIso;
  state.controllerStatus = "PENDING_ACK";
  state.pendingCommand = {
    commandId,
    targetPhase: newPhase,
    targetSignals: { ...newSignals },
    issuedAt: nowIso,
    deadlineAt,
  };

  return { commandId, deadlineAt };
}

/**
 * Initiates a safe transition toward targetCorridor GREEN.
 * Guarantees GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN.
 * Never performs a direct GREEN -> GREEN jump.
 */
function initiateSafeTransitionToCorridor(
  state: JunctionState,
  targetCorridor: Corridor,
  now: Date,
  reason: string,
  actor: AuditEntryInput["actor"]
): {
  dispatchCommand?: StateTransitionResult["dispatchCommand"];
  timersToSchedule: ScheduledTimerIntent[];
  timersToCancel: ScheduledTimerKind[];
  auditEntries: AuditEntryInput[];
} {
  const targetGreen = corridorToGreenPhase(targetCorridor);
  const timersToSchedule: ScheduledTimerIntent[] = [];
  const timersToCancel: ScheduledTimerKind[] = [];
  const auditEntries: AuditEntryInput[] = [];
  const nowIso = now.toISOString();

  // Case 1: Already GREEN on target corridor
  if (state.desiredPhase === targetGreen && state.targetPhase === null) {
    return { timersToSchedule, timersToCancel, auditEntries };
  }

  // Case 2: Currently ALL_RED (steady or mid-clearance)
  if (state.desiredPhase === "ALL_RED") {
    // If already in an active ALL_RED clearance timer, retarget cleanly without cutting ALL_RED short
    if (state.transitionId && state.targetPhase) {
      state.targetPhase = targetGreen;
      state.updatedAt = nowIso;
      auditEntries.push({
        junctionId: state.id,
        eventType: "TRANSITION_RETARGETED",
        direction: null,
        mode: state.mode,
        actor,
        summary: `Retargeted active ALL_RED clearance toward ${targetGreen} (${reason})`,
        payload: {
          transitionId: state.transitionId,
          targetPhase: targetGreen,
          reason,
        },
      });
      return { timersToSchedule, timersToCancel, auditEntries };
    }

    // Steady ALL_RED -> directly eligible to grant GREEN
    const { commandId, deadlineAt } = issueDesiredPhaseChange(
      state,
      targetGreen,
      now
    );
    state.targetPhase = null;
    state.transitionId = null;
    state.transitionStartedAt = null;

    timersToSchedule.push({
      kind: "ACK_TIMEOUT",
      delayMs: state.timing.ackTimeoutMs,
      commandId,
    });
    timersToSchedule.push({
      kind: "SCHEDULE_EVAL",
      delayMs: state.timing.minGreenDurationMs,
    });

    auditEntries.push({
      junctionId: state.id,
      eventType: "PHASE_CHANGED",
      direction: null,
      mode: state.mode,
      actor,
      summary: `Desired phase changed ALL_RED -> ${targetGreen} (${reason})`,
      payload: {
        fromPhase: "ALL_RED",
        toPhase: targetGreen,
        commandId,
        reason,
      },
    });

    return {
      dispatchCommand: {
        commandId,
        junctionId: state.id,
        targetPhase: targetGreen,
        targetSignals: { ...state.desiredSignals },
        deadlineAt,
      },
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  // Case 3: Currently YELLOW (mid-clearance) -> NEVER bypass ALL_RED; retarget final destination
  if (isYellowPhase(state.desiredPhase)) {
    state.targetPhase = targetGreen;
    state.updatedAt = nowIso;
    auditEntries.push({
      junctionId: state.id,
      eventType: "TRANSITION_RETARGETED",
      direction: null,
      mode: state.mode,
      actor,
      summary: `Active ${state.desiredPhase} clearance will complete via ALL_RED before granting ${targetGreen}`,
      payload: {
        currentPhase: state.desiredPhase,
        targetPhase: targetGreen,
        transitionId: state.transitionId,
        reason,
      },
    });
    return { timersToSchedule, timersToCancel, auditEntries };
  }

  // Case 4: Currently GREEN on the opposite corridor -> MUST enter YELLOW (5s) -> ALL_RED (2s) -> targetGreen
  if (isGreenPhase(state.desiredPhase)) {
    const activeCorridor = phaseToCorridor(state.desiredPhase)!;
    const yellowPhase = corridorToYellowPhase(activeCorridor);
    const transitionId = generateId("trn");

    const fromPhase = state.desiredPhase;
    const { commandId, deadlineAt } = issueDesiredPhaseChange(
      state,
      yellowPhase,
      now
    );

    state.targetPhase = targetGreen;
    state.transitionId = transitionId;
    state.transitionStartedAt = nowIso;

    timersToCancel.push("YELLOW_COMPLETE", "ALL_RED_COMPLETE", "ACK_TIMEOUT");
    timersToSchedule.push(
      {
        kind: "YELLOW_COMPLETE",
        delayMs: state.timing.yellowDurationMs,
        transitionId,
      },
      {
        kind: "ACK_TIMEOUT",
        delayMs: state.timing.ackTimeoutMs,
        commandId,
      }
    );

    auditEntries.push({
      junctionId: state.id,
      eventType: "CLEARANCE_STARTED",
      direction: null,
      mode: state.mode,
      actor,
      summary: `Started mandatory clearance ${fromPhase} -> ${yellowPhase} (${state.timing.yellowDurationMs}ms) -> ALL_RED (${state.timing.allRedDurationMs}ms) -> ${targetGreen} (${reason})`,
      payload: {
        fromPhase,
        yellowPhase,
        targetPhase: targetGreen,
        transitionId,
        commandId,
        yellowDurationMs: state.timing.yellowDurationMs,
        allRedDurationMs: state.timing.allRedDurationMs,
        reason,
      },
    });

    return {
      dispatchCommand: {
        commandId,
        junctionId: state.id,
        targetPhase: yellowPhase,
        targetSignals: { ...state.desiredSignals },
        deadlineAt,
      },
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  return { timersToSchedule, timersToCancel, auditEntries };
}

/**
 * Transitions junction into DEGRADED / FAIL_SAFE with ALL_RED desired state.
 */
function enterDegradedFailSafe(
  state: JunctionState,
  now: Date,
  reason: string,
  controllerStatus: JunctionState["controllerStatus"],
  actor: AuditEntryInput["actor"],
  eventType = "FAIL_SAFE_TRIGGERED"
): StateTransitionResult {
  const nowIso = now.toISOString();
  const prevMode = state.mode;
  const prevPhase = state.desiredPhase;

  state.mode = "DEGRADED";
  state.degradedReason = reason;
  state.manualExpiresAt = null;
  state.targetPhase = null;
  state.transitionId = null;
  state.transitionStartedAt = null;

  const allRed = phaseToSignals("ALL_RED");
  assertLegalPhaseTransition(state.desiredPhase, "ALL_RED", {
    allowFailSafeAllRed: true,
  });
  state.desiredPhase = "ALL_RED";
  state.desiredSignals = allRed;
  state.phaseEnteredAt = nowIso;
  state.controllerStatus = controllerStatus;
  state.pendingCommand = null;
  state.updatedAt = nowIso;

  assertSafetyInvariants(state);

  return {
    nextState: state,
    timersToSchedule: [],
    timersToCancel: [
      "YELLOW_COMPLETE",
      "ALL_RED_COMPLETE",
      "MANUAL_EXPIRY",
      "ACK_TIMEOUT",
      "SCHEDULE_EVAL",
    ],
    auditEntries: [
      {
        junctionId: state.id,
        eventType,
        direction: null,
        mode: "DEGRADED",
        actor,
        summary: `Entered DEGRADED / FAIL_SAFE (ALL_RED): ${reason}`,
        payload: {
          previousMode: prevMode,
          previousDesiredPhase: prevPhase,
          controllerStatus,
          reason,
        },
      },
    ],
  };
}

/**
 * Applies a validated, deduplicated, in-order telemetry event to the junction state.
 */
export function applyTelemetryEvent(
  currentState: JunctionState,
  event: TelemetryEventInput,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  const nowIso = now.toISOString();
  const auditEntries: AuditEntryInput[] = [];
  const timersToSchedule: ScheduledTimerIntent[] = [];
  const timersToCancel: ScheduledTimerKind[] = [];
  let dispatchCommand: StateTransitionResult["dispatchCommand"];

  if (event.event_type === "VEHICLE_ARRIVED") {
    const existingIdx = state.queuedVehicles.findIndex(
      (v) => v.vehicleId === event.vehicle_id
    );
    if (existingIdx >= 0) {
      // Update vehicle direction/type if already tracked (prevents double counting)
      state.queuedVehicles[existingIdx] = {
        vehicleId: event.vehicle_id,
        direction: event.direction,
        vehicleType: event.vehicle_type,
        arrivedAt: state.queuedVehicles[existingIdx].arrivedAt,
      };
    } else {
      state.queuedVehicles.push({
        vehicleId: event.vehicle_id,
        direction: event.direction,
        vehicleType: event.vehicle_type,
        arrivedAt: event.timestamp || nowIso,
      });
    }
    state.queues = rebuildQueuesFromVehicles(state.queuedVehicles);
    state.updatedAt = nowIso;

    auditEntries.push({
      junctionId: state.id,
      eventType: "VEHICLE_ARRIVED",
      direction: event.direction,
      mode: state.mode,
      actor: "TELEMETRY",
      summary: `${event.vehicle_type} (${event.vehicle_id}) arrived at ${event.direction} (queue=${state.queues[event.direction].vehicleCount})`,
      payload: {
        eventId: event.event_id,
        vehicleId: event.vehicle_id,
        vehicleType: event.vehicle_type,
        sequenceNo: event.sequence_no,
        queueCount: state.queues[event.direction].vehicleCount,
      },
    });
  } else {
    // VEHICLE_CLEARED: never drop queue below 0
    const idx = state.queuedVehicles.findIndex(
      (v) => v.vehicleId === event.vehicle_id
    );
    let cleared = false;
    if (idx >= 0) {
      state.queuedVehicles.splice(idx, 1);
      cleared = true;
    } else {
      // Fallback: if unmatched vehicle_id, clear oldest matching direction+type if present (still >= 0)
      const fallbackIdx = state.queuedVehicles.findIndex(
        (v) =>
          v.direction === event.direction &&
          v.vehicleType === event.vehicle_type
      );
      if (fallbackIdx >= 0) {
        state.queuedVehicles.splice(fallbackIdx, 1);
        cleared = true;
      }
    }

    state.queues = rebuildQueuesFromVehicles(state.queuedVehicles);
    state.updatedAt = nowIso;

    auditEntries.push({
      junctionId: state.id,
      eventType: "VEHICLE_CLEARED",
      direction: event.direction,
      mode: state.mode,
      actor: "TELEMETRY",
      summary: cleared
        ? `${event.vehicle_type} (${event.vehicle_id}) cleared ${event.direction} (queue=${state.queues[event.direction].vehicleCount})`
        : `Clear event for ${event.vehicle_id} on ${event.direction} ignored safely (queue clamped at ${state.queues[event.direction].vehicleCount})`,
      payload: {
        eventId: event.event_id,
        vehicleId: event.vehicle_id,
        vehicleType: event.vehicle_type,
        sequenceNo: event.sequence_no,
        matchedQueueEntry: cleared,
        queueCount: state.queues[event.direction].vehicleCount,
      },
    });
  }

  // If in DEGRADED mode, accept telemetry for visibility but do NOT actuate signals until recovered
  if (state.mode === "DEGRADED") {
    assertSafetyInvariants(state);
    return {
      nextState: state,
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  // Check Emergency Preemption (preempts BOTH AUTOMATIC and MANUAL modes!)
  const emergencies = hasActiveEmergency(state);
  if (emergencies.ns || emergencies.ew) {
    const emergencyCorridor: Corridor =
      event.event_type === "VEHICLE_ARRIVED" &&
      event.vehicle_type === "EMERGENCY"
        ? directionToCorridor(event.direction)
        : emergencies.ns
          ? "NS"
          : "EW";

    const prevMode = state.mode;
    if (prevMode !== "EMERGENCY") {
      state.mode = "EMERGENCY";
      if (prevMode === "MANUAL") {
        state.manualExpiresAt = null;
        timersToCancel.push("MANUAL_EXPIRY");
        auditEntries.push({
          junctionId: state.id,
          eventType: "EMERGENCY_PREEMPTED_MANUAL",
          direction: event.direction,
          mode: "EMERGENCY",
          actor: "SYSTEM",
          summary: `EMERGENCY preempted active MANUAL override for corridor ${emergencyCorridor}`,
          payload: {
            previousMode: prevMode,
            emergencyCorridor,
            vehicleId: event.vehicle_id,
          },
        });
      } else {
        auditEntries.push({
          junctionId: state.id,
          eventType: "EMERGENCY_PREEMPTION",
          direction: event.direction,
          mode: "EMERGENCY",
          actor: "SYSTEM",
          summary: `Emergency preemption activated for corridor ${emergencyCorridor}`,
          payload: {
            emergencyCorridor,
            vehicleId: event.vehicle_id,
          },
        });
      }
    }

    const tr = initiateSafeTransitionToCorridor(
      state,
      emergencyCorridor,
      now,
      "Emergency Preemption",
      "SYSTEM"
    );
    dispatchCommand = tr.dispatchCommand;
    timersToSchedule.push(...tr.timersToSchedule);
    timersToCancel.push(...tr.timersToCancel);
    auditEntries.push(...tr.auditEntries);

    assertSafetyInvariants(state);
    return {
      nextState: state,
      dispatchCommand,
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  // If we were in EMERGENCY mode and all emergencies have now cleared, return to AUTOMATIC
  if (state.mode === "EMERGENCY" && !emergencies.ns && !emergencies.ew) {
    state.mode = "AUTOMATIC";
    auditEntries.push({
      junctionId: state.id,
      eventType: "EMERGENCY_CLEARED",
      direction: event.direction,
      mode: "AUTOMATIC",
      actor: "SYSTEM",
      summary: "All emergency vehicles cleared; resuming AUTOMATIC scheduling",
      payload: { clearedByVehicleId: event.vehicle_id },
    });
  }

  // If AUTOMATIC and not currently mid-clearance, run deterministic scheduler
  if (state.mode === "AUTOMATIC" && state.transitionId === null) {
    const decision = selectNextCorridor(state, now.getTime());
    if (decision.recommendedCorridor) {
      const targetGreen = corridorToGreenPhase(decision.recommendedCorridor);
      if (state.desiredPhase !== targetGreen) {
        const tr = initiateSafeTransitionToCorridor(
          state,
          decision.recommendedCorridor,
          now,
          decision.reason,
          "SYSTEM"
        );
        dispatchCommand = tr.dispatchCommand;
        timersToSchedule.push(...tr.timersToSchedule);
        timersToCancel.push(...tr.timersToCancel);
        auditEntries.push(...tr.auditEntries);
      } else if (!decision.minGreenSatisfied && decision.msUntilMinGreen > 0) {
        // Schedule automatic re-evaluation right when min green time completes
        timersToSchedule.push({
          kind: "SCHEDULE_EVAL",
          delayMs: decision.msUntilMinGreen + 50,
        });
      }
    }
  }

  assertSafetyInvariants(state);
  return {
    nextState: state,
    dispatchCommand,
    timersToSchedule,
    timersToCancel,
    auditEntries,
  };
}

/**
 * Applies operator intent commands:
 *  - MANUAL_GREEN_REQUEST
 *  - RETURN_TO_AUTOMATIC
 *  - RECOVER_DEGRADED
 */
export function applyOperatorCommand(
  currentState: JunctionState,
  cmd: OperatorCommandInput,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  const nowIso = now.toISOString();
  const operatorId = cmd.operator_id ?? "operator";

  if (cmd.command === "RECOVER_DEGRADED") {
    if (state.mode !== "DEGRADED") {
      throw new DomainConflictError(
        `Junction ${state.id} is in ${state.mode} mode; RECOVER_DEGRADED is only valid in DEGRADED mode`
      );
    }

    // Dispatch an ALL_RED reconciliation check to the PLC.
    // Staying DEGRADED until ACK arrives, or if desired is ALL_RED, issue verification command.
    const commandId = generateId("cmd-rec");
    const deadlineAt = new Date(
      now.getTime() + state.timing.ackTimeoutMs
    ).toISOString();
    const allRed = phaseToSignals("ALL_RED");

    state.desiredPhase = "ALL_RED";
    state.desiredSignals = allRed;
    state.controllerStatus = "PENDING_ACK";
    state.pendingCommand = {
      commandId,
      targetPhase: "ALL_RED",
      targetSignals: { ...allRed },
      issuedAt: nowIso,
      deadlineAt,
    };
    state.updatedAt = nowIso;

    assertSafetyInvariants(state);
    return {
      nextState: state,
      dispatchCommand: {
        commandId,
        junctionId: state.id,
        targetPhase: "ALL_RED",
        targetSignals: { ...allRed },
        deadlineAt,
      },
      timersToSchedule: [
        {
          kind: "ACK_TIMEOUT",
          delayMs: state.timing.ackTimeoutMs,
          commandId,
        },
      ],
      timersToCancel: ["ACK_TIMEOUT"],
      auditEntries: [
        {
          junctionId: state.id,
          eventType: "RECOVERY_REQUESTED",
          direction: null,
          mode: state.mode,
          actor: "OPERATOR",
          summary: `Operator ${operatorId} initiated FAIL_SAFE recovery (awaiting PLC ALL_RED ACK)`,
          payload: { operatorId, commandId, reason: cmd.reason ?? null },
        },
      ],
    };
  }

  if (cmd.command === "RETURN_TO_AUTOMATIC") {
    if (state.mode === "EMERGENCY") {
      throw new DomainConflictError(
        "Cannot return to AUTOMATIC while an EMERGENCY vehicle is actively preempting the junction"
      );
    }
    if (state.mode === "DEGRADED") {
      throw new DomainConflictError(
        "Junction is in DEGRADED / FAIL_SAFE mode; submit RECOVER_DEGRADED after PLC health is restored"
      );
    }

    const prevMode = state.mode;
    state.mode = "AUTOMATIC";
    state.manualExpiresAt = null;
    state.updatedAt = nowIso;

    const auditEntries: AuditEntryInput[] = [
      {
        junctionId: state.id,
        eventType: "RETURN_TO_AUTOMATIC",
        direction: null,
        mode: "AUTOMATIC",
        actor: "OPERATOR",
        summary: `Operator ${operatorId} returned junction from ${prevMode} to AUTOMATIC mode`,
        payload: { operatorId, previousMode: prevMode, reason: cmd.reason ?? null },
      },
    ];

    const timersToCancel: ScheduledTimerKind[] = ["MANUAL_EXPIRY"];
    const timersToSchedule: ScheduledTimerIntent[] = [];
    let dispatchCommand: StateTransitionResult["dispatchCommand"];

    if (state.transitionId === null) {
      const decision = selectNextCorridor(state, now.getTime());
      if (decision.recommendedCorridor) {
        const targetGreen = corridorToGreenPhase(decision.recommendedCorridor);
        if (state.desiredPhase !== targetGreen) {
          const tr = initiateSafeTransitionToCorridor(
            state,
            decision.recommendedCorridor,
            now,
            decision.reason,
            "SYSTEM"
          );
          dispatchCommand = tr.dispatchCommand;
          timersToSchedule.push(...tr.timersToSchedule);
          timersToCancel.push(...tr.timersToCancel);
          auditEntries.push(...tr.auditEntries);
        }
      }
    }

    assertSafetyInvariants(state);
    return {
      nextState: state,
      dispatchCommand,
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  // MANUAL_GREEN_REQUEST
  if (state.mode === "EMERGENCY") {
    throw new DomainConflictError(
      "Manual override rejected: EMERGENCY preemption has strict priority over operator commands"
    );
  }
  if (state.mode === "DEGRADED") {
    throw new DomainConflictError(
      "Manual override rejected: Junction is in DEGRADED / FAIL_SAFE mode"
    );
  }
  if (state.transitionId !== null) {
    throw new DomainConflictError(
      `Manual override rejected: Safety clearance transition (${state.desiredPhase} -> ${state.targetPhase}) is currently in progress`
    );
  }

  const targetCorridor: Corridor | undefined =
    cmd.corridor ?? (cmd.direction ? directionToCorridor(cmd.direction) : undefined);

  if (!targetCorridor) {
    throw new ValidationError(
      "MANUAL_GREEN_REQUEST requires either 'corridor' ('NS' | 'EW') or 'direction' ('NORTH' | 'SOUTH' | 'EAST' | 'WEST')"
    );
  }

  const ttlSec = cmd.ttl_seconds ?? state.timing.defaultManualTtlSec;
  if (ttlSec <= 0 || ttlSec > 3600) {
    throw new ValidationError("ttl_seconds must be between 1 and 3600 seconds");
  }

  const expiresAt = new Date(now.getTime() + ttlSec * 1000).toISOString();
  state.mode = "MANUAL";
  state.manualExpiresAt = expiresAt;
  state.updatedAt = nowIso;

  const auditEntries: AuditEntryInput[] = [
    {
      junctionId: state.id,
      eventType: "MANUAL_GREEN_REQUEST",
      direction: cmd.direction ?? null,
      mode: "MANUAL",
      actor: "OPERATOR",
      summary: `Operator ${operatorId} requested MANUAL GREEN for ${targetCorridor} (TTL ${ttlSec}s)`,
      payload: {
        operatorId,
        targetCorridor,
        ttlSeconds: ttlSec,
        expiresAt,
        reason: cmd.reason ?? null,
      },
    },
  ];

  const tr = initiateSafeTransitionToCorridor(
    state,
    targetCorridor,
    now,
    `Manual override (${operatorId})`,
    "OPERATOR"
  );

  const timersToCancel: ScheduledTimerKind[] = [
    "MANUAL_EXPIRY",
    "SCHEDULE_EVAL",
    ...tr.timersToCancel,
  ];
  const timersToSchedule: ScheduledTimerIntent[] = [
    { kind: "MANUAL_EXPIRY", delayMs: ttlSec * 1000 },
    ...tr.timersToSchedule,
  ];
  auditEntries.push(...tr.auditEntries);

  assertSafetyInvariants(state);
  return {
    nextState: state,
    dispatchCommand: tr.dispatchCommand,
    timersToSchedule,
    timersToCancel,
    auditEntries,
  };
}

/**
 * Handles non-blocking clearance timers: YELLOW_COMPLETE and ALL_RED_COMPLETE.
 */
export function applyClearanceTimer(
  currentState: JunctionState,
  kind: "YELLOW_COMPLETE" | "ALL_RED_COMPLETE",
  transitionId: string,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);

  // Guard against stale/cancelled timers
  if (state.mode === "DEGRADED" || state.transitionId !== transitionId) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  if (kind === "YELLOW_COMPLETE") {
    if (!isYellowPhase(state.desiredPhase)) {
      return {
        nextState: state,
        timersToSchedule: [],
        timersToCancel: [],
        auditEntries: [],
      };
    }

    const fromPhase = state.desiredPhase;
    const { commandId, deadlineAt } = issueDesiredPhaseChange(
      state,
      "ALL_RED",
      now
    );

    assertSafetyInvariants(state);
    return {
      nextState: state,
      dispatchCommand: {
        commandId,
        junctionId: state.id,
        targetPhase: "ALL_RED",
        targetSignals: { ...state.desiredSignals },
        deadlineAt,
      },
      timersToSchedule: [
        {
          kind: "ALL_RED_COMPLETE",
          delayMs: state.timing.allRedDurationMs,
          transitionId,
        },
        {
          kind: "ACK_TIMEOUT",
          delayMs: state.timing.ackTimeoutMs,
          commandId,
        },
      ],
      timersToCancel: ["ACK_TIMEOUT"],
      auditEntries: [
        {
          junctionId: state.id,
          eventType: "CLEARANCE_ALL_RED",
          direction: null,
          mode: state.mode,
          actor: "SYSTEM",
          summary: `Clearance advanced ${fromPhase} -> ALL_RED (${state.timing.allRedDurationMs}ms safety hold before ${state.targetPhase})`,
          payload: {
            fromPhase,
            toPhase: "ALL_RED",
            targetPhase: state.targetPhase,
            transitionId,
            commandId,
          },
        },
      ],
    };
  }

  // ALL_RED_COMPLETE
  if (state.desiredPhase !== "ALL_RED" || !state.targetPhase) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  const targetGreen = state.targetPhase;
  const { commandId, deadlineAt } = issueDesiredPhaseChange(
    state,
    targetGreen,
    now
  );
  state.targetPhase = null;
  state.transitionId = null;
  state.transitionStartedAt = null;

  const timersToSchedule: ScheduledTimerIntent[] = [
    {
      kind: "ACK_TIMEOUT",
      delayMs: state.timing.ackTimeoutMs,
      commandId,
    },
  ];

  if (state.mode === "AUTOMATIC") {
    timersToSchedule.push({
      kind: "SCHEDULE_EVAL",
      delayMs: state.timing.minGreenDurationMs,
    });
  }

  assertSafetyInvariants(state);
  return {
    nextState: state,
    dispatchCommand: {
      commandId,
      junctionId: state.id,
      targetPhase: targetGreen,
      targetSignals: { ...state.desiredSignals },
      deadlineAt,
    },
    timersToSchedule,
    timersToCancel: ["ACK_TIMEOUT"],
    auditEntries: [
      {
        junctionId: state.id,
        eventType: "CLEARANCE_COMPLETE",
        direction: null,
        mode: state.mode,
        actor: "SYSTEM",
        summary: `Clearance completed: ALL_RED -> ${targetGreen}`,
        payload: {
          fromPhase: "ALL_RED",
          toPhase: targetGreen,
          transitionId,
          commandId,
        },
      },
    ],
  };
}

/**
 * Handles automatic expiration of MANUAL override after TTL.
 */
export function applyManualExpiryTimer(
  currentState: JunctionState,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  if (state.mode !== "MANUAL" || !state.manualExpiresAt) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  if (now.getTime() < new Date(state.manualExpiresAt).getTime() - 25) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  state.mode = "AUTOMATIC";
  state.manualExpiresAt = null;
  state.updatedAt = now.toISOString();

  const auditEntries: AuditEntryInput[] = [
    {
      junctionId: state.id,
      eventType: "MANUAL_OVERRIDE_EXPIRED",
      direction: null,
      mode: "AUTOMATIC",
      actor: "SYSTEM",
      summary: "Manual override TTL expired; automatically returned to AUTOMATIC mode",
      payload: {},
    },
  ];

  const timersToSchedule: ScheduledTimerIntent[] = [];
  const timersToCancel: ScheduledTimerKind[] = [];
  let dispatchCommand: StateTransitionResult["dispatchCommand"];

  if (state.transitionId === null) {
    const decision = selectNextCorridor(state, now.getTime());
    if (decision.recommendedCorridor) {
      const targetGreen = corridorToGreenPhase(decision.recommendedCorridor);
      if (state.desiredPhase !== targetGreen) {
        const tr = initiateSafeTransitionToCorridor(
          state,
          decision.recommendedCorridor,
          now,
          decision.reason,
          "SYSTEM"
        );
        dispatchCommand = tr.dispatchCommand;
        timersToSchedule.push(...tr.timersToSchedule);
        timersToCancel.push(...tr.timersToCancel);
        auditEntries.push(...tr.auditEntries);
      }
    }
  }

  assertSafetyInvariants(state);
  return {
    nextState: state,
    dispatchCommand,
    timersToSchedule,
    timersToCancel,
    auditEntries,
  };
}

/**
 * Periodic / post-min-green deterministic scheduling evaluation in AUTOMATIC mode.
 */
export function applyScheduleEvaluation(
  currentState: JunctionState,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);

  if (state.mode !== "AUTOMATIC" || state.transitionId !== null) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  const decision = selectNextCorridor(state, now.getTime());
  if (!decision.recommendedCorridor) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  const targetGreen = corridorToGreenPhase(decision.recommendedCorridor);
  if (state.desiredPhase === targetGreen) {
    // If opposite corridor has waiting vehicles, schedule next evaluation to monitor wait/starvation growth
    const opp: Corridor = decision.recommendedCorridor === "NS" ? "EW" : "NS";
    const timersToSchedule: ScheduledTimerIntent[] =
      decision.scores[opp].vehicleCount > 0
        ? [{ kind: "SCHEDULE_EVAL", delayMs: 2000 }]
        : [];

    return {
      nextState: state,
      timersToSchedule,
      timersToCancel: [],
      auditEntries: [],
    };
  }

  const tr = initiateSafeTransitionToCorridor(
    state,
    decision.recommendedCorridor,
    now,
    decision.reason,
    "SYSTEM"
  );

  assertSafetyInvariants(state);
  return {
    nextState: state,
    dispatchCommand: tr.dispatchCommand,
    timersToSchedule: tr.timersToSchedule,
    timersToCancel: tr.timersToCancel,
    auditEntries: tr.auditEntries,
  };
}

/**
 * Handles PLC controller feedback: ACK, NACK, OFFLINE, or command ACK timeout.
 * Hard Safety Invariant #4: Desired vs. Actual State tracking.
 */
export function applyControllerFeedback(
  currentState: JunctionState,
  feedback: ControllerAckInput,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  const nowIso = now.toISOString();

  if (feedback.status === "OFFLINE") {
    return enterDegradedFailSafe(
      state,
      now,
      feedback.reason ?? "Physical PLC controller reported OFFLINE",
      "OFFLINE",
      "PLC_CONTROLLER",
      "CONTROLLER_OFFLINE"
    );
  }

  if (feedback.status === "NACK") {
    return enterDegradedFailSafe(
      state,
      now,
      feedback.reason ??
        `PLC controller NACKed command ${feedback.command_id ?? state.pendingCommand?.commandId ?? "unknown"}`,
      "NACK",
      "PLC_CONTROLLER",
      "CONTROLLER_NACK"
    );
  }

  if (feedback.status === "ACK") {
    // Check if controller reported divergent signals
    if (feedback.reported_signals) {
      assertNoConflictingGreens(
        feedback.reported_signals,
        "controller_reported_signals"
      );
      if (!signalsEqual(feedback.reported_signals, state.desiredSignals)) {
        state.actualSignals = { ...feedback.reported_signals };
        return enterDegradedFailSafe(
          state,
          now,
          "State divergence detected: controller actual_signals do not match desired_signals",
          "NACK",
          "PLC_CONTROLLER",
          "STATE_DIVERGENCE_DETECTED"
        );
      }
    }

    // If a specific command_id was supplied and doesn't match pending command, ignore stale ACK safely
    if (
      feedback.command_id &&
      state.pendingCommand &&
      feedback.command_id !== state.pendingCommand.commandId
    ) {
      return {
        nextState: state,
        timersToSchedule: [],
        timersToCancel: [],
        auditEntries: [
          {
            junctionId: state.id,
            eventType: "STALE_ACK_IGNORED",
            direction: null,
            mode: state.mode,
            actor: "PLC_CONTROLLER",
            summary: `Ignored stale ACK for ${feedback.command_id} (active pending=${state.pendingCommand.commandId})`,
            payload: {
              receivedCommandId: feedback.command_id,
              pendingCommandId: state.pendingCommand.commandId,
            },
          },
        ],
      };
    }

    const ackedCmdId =
      feedback.command_id ?? state.pendingCommand?.commandId ?? "manual-ack";
    state.actualPhase = state.desiredPhase;
    state.actualSignals = { ...state.desiredSignals };
    state.controllerStatus = "ONLINE";
    state.pendingCommand = null;
    state.updatedAt = nowIso;

    const auditEntries: AuditEntryInput[] = [
      {
        junctionId: state.id,
        eventType: "CONTROLLER_ACK",
        direction: null,
        mode: state.mode,
        actor: "PLC_CONTROLLER",
        summary: `PLC ACKed ${state.actualPhase} (${ackedCmdId}); actual_signals synchronized with desired_signals`,
        payload: {
          commandId: ackedCmdId,
          actualPhase: state.actualPhase,
          actualSignals: state.actualSignals,
        },
      },
    ];

    const timersToSchedule: ScheduledTimerIntent[] = [];
    const timersToCancel: ScheduledTimerKind[] = ["ACK_TIMEOUT"];
    let dispatchCommand: StateTransitionResult["dispatchCommand"];

    // If recovering from DEGRADED and PLC ACKed ALL_RED, restore to AUTOMATIC!
    if (state.mode === "DEGRADED" && state.actualPhase === "ALL_RED") {
      state.mode = "AUTOMATIC";
      state.degradedReason = null;
      auditEntries.push({
        junctionId: state.id,
        eventType: "DEGRADED_RECOVERED",
        direction: null,
        mode: "AUTOMATIC",
        actor: "SYSTEM",
        summary: "PLC verified ALL_RED; junction recovered from DEGRADED to AUTOMATIC",
        payload: { commandId: ackedCmdId },
      });

      // Evaluate queues right away after recovery
      const decision = selectNextCorridor(state, now.getTime());
      if (
        decision.recommendedCorridor &&
        (decision.scores.NS.vehicleCount > 0 ||
          decision.scores.EW.vehicleCount > 0)
      ) {
        const tr = initiateSafeTransitionToCorridor(
          state,
          decision.recommendedCorridor,
          now,
          decision.reason,
          "SYSTEM"
        );
        dispatchCommand = tr.dispatchCommand;
        timersToSchedule.push(...tr.timersToSchedule);
        timersToCancel.push(...tr.timersToCancel);
        auditEntries.push(...tr.auditEntries);
      }
    }

    assertSafetyInvariants(state);
    return {
      nextState: state,
      dispatchCommand,
      timersToSchedule,
      timersToCancel,
      auditEntries,
    };
  }

  // DELAYED_ACK is handled at the controller adapter level before emitting ACK
  return {
    nextState: state,
    timersToSchedule: [],
    timersToCancel: [],
    auditEntries: [],
  };
}

/**
 * Triggered when a dispatched PLC command exceeds its ACK deadline.
 */
export function applyAckTimeout(
  currentState: JunctionState,
  commandId: string,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  if (!state.pendingCommand || state.pendingCommand.commandId !== commandId) {
    return {
      nextState: state,
      timersToSchedule: [],
      timersToCancel: [],
      auditEntries: [],
    };
  }

  return enterDegradedFailSafe(
    state,
    now,
    `PLC ACK timeout after ${state.timing.ackTimeoutMs}ms for command ${commandId} (desired=${state.desiredPhase}, actual=${state.actualPhase})`,
    "TIMEOUT",
    "SYSTEM",
    "CONTROLLER_ACK_TIMEOUT"
  );
}

/**
 * Startup crash recovery protocol for a junction loaded from PostgreSQL.
 * If killed mid-transition or with un-ACKed hardware commands / desired!=actual divergence,
 * boots into DEGRADED / ALL_RED fail-safe to prevent unsafe signal state.
 */
export function applyCrashRecovery(
  currentState: JunctionState,
  now: Date
): StateTransitionResult {
  const state = cloneState(currentState);
  const midTransition =
    state.transitionId !== null ||
    isYellowPhase(state.desiredPhase) ||
    (state.desiredPhase === "ALL_RED" && state.targetPhase !== null);
  const diverged =
    state.pendingCommand !== null ||
    state.desiredPhase !== state.actualPhase ||
    !signalsEqual(state.desiredSignals, state.actualSignals);

  if (midTransition || diverged) {
    const reason = midTransition
      ? `Backend restarted mid-transition (phase=${state.desiredPhase}, target=${state.targetPhase ?? "none"}); enforcing ALL_RED fail-safe until PLC reconciliation`
      : `Backend restarted with un-ACKed/diverged PLC state (desired=${state.desiredPhase}, actual=${state.actualPhase}); enforcing ALL_RED fail-safe`;

    return enterDegradedFailSafe(
      state,
      now,
      reason,
      "TIMEOUT",
      "RECOVERY",
      "CRASH_RECOVERY_FAIL_SAFE"
    );
  }

  const timersToSchedule: ScheduledTimerIntent[] = [];
  const auditEntries: AuditEntryInput[] = [
    {
      junctionId: state.id,
      eventType: "CRASH_RECOVERY_RESTORED",
      direction: null,
      mode: state.mode,
      actor: "RECOVERY",
      summary: `Restored steady-state junction after restart (mode=${state.mode}, phase=${state.desiredPhase})`,
      payload: {
        mode: state.mode,
        phase: state.desiredPhase,
        queuedVehicles: state.queuedVehicles.length,
      },
    },
  ];

  // Restore manual override expiry timer if in MANUAL mode
  if (state.mode === "MANUAL" && state.manualExpiresAt) {
    const remainingMs = Math.max(
      0,
      new Date(state.manualExpiresAt).getTime() - now.getTime()
    );
    timersToSchedule.push({ kind: "MANUAL_EXPIRY", delayMs: remainingMs });
  } else if (state.mode === "AUTOMATIC") {
    timersToSchedule.push({ kind: "SCHEDULE_EVAL", delayMs: 500 });
  }

  assertSafetyInvariants(state);
  return {
    nextState: state,
    timersToSchedule,
    timersToCancel: [],
    auditEntries,
  };
}
