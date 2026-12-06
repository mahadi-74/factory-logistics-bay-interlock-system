import { Clock, TimerHandle } from "../domain/clock";
import {
  ControllerBehaviorConfig,
  InterlockRepository,
  RealtimeEventBus,
  SignalControllerAdapter,
} from "../domain/ports";
import { computePhaseScores } from "../domain/scheduler";
import {
  applyAckTimeout,
  applyClearanceTimer,
  applyControllerFeedback,
  applyCrashRecovery,
  applyManualExpiryTimer,
  applyOperatorCommand,
  applyScheduleEvaluation,
  applyTelemetryEvent,
  createInitialJunctionState,
} from "../domain/stateMachine";
import {
  AuditEntry,
  AuditHistoryFilter,
  ControllerAckInput,
  Corridor,
  CreateJunctionInput,
  JunctionState,
  NotFoundError,
  OperatorCommandInput,
  PhaseScoreBreakdown,
  ScheduledTimerIntent,
  ScheduledTimerKind,
  StateTransitionResult,
  TelemetryEventInput,
} from "../domain/types";
import { JunctionActorRegistry } from "./junctionActor";

export interface JunctionView extends JunctionState {
  scores: Record<Corridor, PhaseScoreBreakdown>;
  controllerBehavior: ControllerBehaviorConfig;
  diverged: boolean;
}

export interface TelemetryIngestionResponse {
  status: "APPLIED" | "DUPLICATE_IGNORED" | "OUT_OF_ORDER_IGNORED";
  event_id: string;
  junction: JunctionView;
}

/**
 * Application-layer orchestrator coordinating:
 *  - Per-junction serialized actors (race-condition prevention)
 *  - Domain state machine transitions & safety invariants
 *  - Transactional persistence with optimistic locking
 *  - Non-blocking timer management (YELLOW, ALL_RED, MANUAL_EXPIRY, ACK_TIMEOUT, SCHEDULE_EVAL)
 *  - Simulated PLC Controller Adapter & real-time SSE broadcasts
 */
export class InterlockService {
  private readonly actors = new JunctionActorRegistry();
  private readonly timers = new Map<
    string,
    Partial<Record<ScheduledTimerKind, TimerHandle>>
  >();

  constructor(
    private readonly repo: InterlockRepository,
    private readonly controller: SignalControllerAdapter,
    private readonly clock: Clock,
    private readonly eventBus: RealtimeEventBus
  ) {
    this.controller.onFeedback(async (feedback) => {
      await this.handleControllerFeedbackInternal(feedback);
    });
  }

  /**
   * Startup crash recovery across all persisted junctions.
   */
  async recoverOnStartup(): Promise<JunctionView[]> {
    const junctions = await this.repo.listJunctions();
    const recovered: JunctionView[] = [];

    for (const j of junctions) {
      const view = await this.actors.enqueue(j.id, async () => {
        const fresh = await this.repo.getJunction(j.id);
        if (!fresh) return null;

        const result = applyCrashRecovery(fresh, this.clock.now());
        const saved = await this.repo.saveJunctionTransition(
          fresh.version,
          result.nextState,
          result.auditEntries
        );
        await this.applySideEffects(saved.id, result);
        return this.toView(saved);
      });

      if (view) {
        recovered.push(view);
      }
    }

    return recovered;
  }

  async listJunctions(): Promise<JunctionView[]> {
    const junctions = await this.repo.listJunctions();
    return junctions.map((j) => this.toView(j));
  }

  async getJunction(junctionId: string): Promise<JunctionView> {
    const j = await this.repo.getJunction(junctionId);
    if (!j) {
      throw new NotFoundError(`Junction "${junctionId}" not found`);
    }
    return this.toView(j);
  }

  async createJunction(input: CreateJunctionInput): Promise<JunctionView> {
    const initialState = createInitialJunctionState(input, this.clock.now());
    const saved = await this.repo.createJunction(initialState, {
      junctionId: initialState.id,
      eventType: "JUNCTION_CREATED",
      direction: null,
      mode: initialState.mode,
      actor: "OPERATOR",
      summary: `Created junction "${initialState.name}" (${initialState.id}) in safe ALL_RED state`,
      payload: {
        timing: initialState.timing,
      },
    });

    const view = this.toView(saved);
    this.eventBus.publish("junction_created", {
      junctionId: saved.id,
      junction: view,
    });
    return view;
  }

  async ingestTelemetry(
    event: TelemetryEventInput
  ): Promise<TelemetryIngestionResponse> {
    return this.actors.enqueue(event.junction_id, async () => {
      const current = await this.repo.getJunction(event.junction_id);
      if (!current) {
        throw new NotFoundError(`Junction "${event.junction_id}" not found`);
      }

      const streamKey = event.vehicle_id;
      const check = await this.repo.checkTelemetryEvent(
        event.junction_id,
        event.event_id,
        streamKey
      );

      // Idempotency: deduplicate by event_id
      if (check.alreadyProcessed) {
        return {
          status: "DUPLICATE_IGNORED",
          event_id: event.event_id,
          junction: this.toView(current),
        };
      }

      // Out-of-order sequence_no protection
      if (
        check.lastSequenceNo !== null &&
        event.sequence_no <= check.lastSequenceNo
      ) {
        const saved = await this.repo.saveTelemetryOutcome({
          event,
          streamKey,
          outcome: "OUT_OF_ORDER_IGNORED",
          auditEntries: [
            {
              junctionId: current.id,
              eventType: "STALE_EVENT_IGNORED",
              direction: event.direction,
              mode: current.mode,
              actor: "TELEMETRY",
              summary: `Ignored out-of-order ${event.event_type} for ${event.vehicle_id} (seq=${event.sequence_no} <= last=${check.lastSequenceNo})`,
              payload: {
                eventId: event.event_id,
                vehicleId: event.vehicle_id,
                sequenceNo: event.sequence_no,
                lastSequenceNo: check.lastSequenceNo,
              },
            },
          ],
        });

        const view = this.toView(saved);
        this.broadcastUpdate(view, "STALE_EVENT_IGNORED");
        return {
          status: "OUT_OF_ORDER_IGNORED",
          event_id: event.event_id,
          junction: view,
        };
      }

      const result = applyTelemetryEvent(current, event, this.clock.now());
      const saved = await this.repo.saveTelemetryOutcome({
        event,
        streamKey,
        outcome: "APPLIED",
        expectedVersion: current.version,
        nextState: result.nextState,
        auditEntries: result.auditEntries,
      });

      await this.applySideEffects(saved.id, result);
      const view = this.toView(saved);
      this.broadcastUpdate(view, event.event_type);

      return {
        status: "APPLIED",
        event_id: event.event_id,
        junction: view,
      };
    });
  }

  async submitOperatorCommand(
    junctionId: string,
    command: OperatorCommandInput
  ): Promise<JunctionView> {
    return this.actors.enqueue(junctionId, async () => {
      const current = await this.repo.getJunction(junctionId);
      if (!current) {
        throw new NotFoundError(`Junction "${junctionId}" not found`);
      }

      const result = applyOperatorCommand(current, command, this.clock.now());
      const saved = await this.repo.saveJunctionTransition(
        current.version,
        result.nextState,
        result.auditEntries
      );

      await this.applySideEffects(saved.id, result);
      const view = this.toView(saved);
      this.broadcastUpdate(view, command.command);
      return view;
    });
  }

  async submitControllerAck(
    feedback: ControllerAckInput
  ): Promise<{
    accepted: boolean;
    delayed: boolean;
    junction: JunctionView;
  }> {
    const existing = await this.repo.getJunction(feedback.junction_id);
    if (!existing) {
      throw new NotFoundError(`Junction "${feedback.junction_id}" not found`);
    }

    if (feedback.status === "DELAYED_ACK") {
      await this.controller.simulateFeedback(feedback);
      const view = await this.getJunction(feedback.junction_id);
      this.broadcastUpdate(view, "CONTROLLER_DELAYED_ACK_SCHEDULED");
      return {
        accepted: true,
        delayed: true,
        junction: view,
      };
    }

    await this.controller.simulateFeedback(feedback);
    const view = await this.getJunction(feedback.junction_id);
    return {
      accepted: true,
      delayed: false,
      junction: view,
    };
  }

  async getAuditHistory(
    junctionId: string,
    filter: AuditHistoryFilter
  ): Promise<{ items: AuditEntry[]; total: number }> {
    const existing = await this.repo.getJunction(junctionId);
    if (!existing) {
      throw new NotFoundError(`Junction "${junctionId}" not found`);
    }
    return this.repo.getAuditHistory(junctionId, filter);
  }

  async healthCheck(): Promise<{ ok: boolean; dbConnected: boolean }> {
    const dbConnected = await this.repo.ping();
    return { ok: dbConnected, dbConnected };
  }

  dispose(): void {
    for (const bucket of this.timers.values()) {
      for (const handle of Object.values(bucket)) {
        handle?.cancel();
      }
    }
    this.timers.clear();
    this.controller.dispose();
  }

  private async handleControllerFeedbackInternal(
    feedback: ControllerAckInput
  ): Promise<void> {
    await this.actors.enqueue(feedback.junction_id, async () => {
      const current = await this.repo.getJunction(feedback.junction_id);
      if (!current) return;

      const result = applyControllerFeedback(
        current,
        feedback,
        this.clock.now()
      );
      const saved = await this.repo.saveJunctionTransition(
        current.version,
        result.nextState,
        result.auditEntries
      );

      await this.applySideEffects(saved.id, result);
      this.broadcastUpdate(this.toView(saved), `CONTROLLER_${feedback.status}`);
    });
  }

  private async handleTimerFired(
    junctionId: string,
    intent: ScheduledTimerIntent
  ): Promise<void> {
    await this.actors.enqueue(junctionId, async () => {
      const current = await this.repo.getJunction(junctionId);
      if (!current) return;

      let result: StateTransitionResult;
      const now = this.clock.now();

      switch (intent.kind) {
        case "YELLOW_COMPLETE":
        case "ALL_RED_COMPLETE":
          if (!intent.transitionId) return;
          result = applyClearanceTimer(
            current,
            intent.kind,
            intent.transitionId,
            now
          );
          break;
        case "MANUAL_EXPIRY":
          result = applyManualExpiryTimer(current, now);
          break;
        case "ACK_TIMEOUT":
          if (!intent.commandId) return;
          result = applyAckTimeout(current, intent.commandId, now);
          break;
        case "SCHEDULE_EVAL":
          result = applyScheduleEvaluation(current, now);
          break;
      }

      // Persist only if something actually changed or needs audit logging
      const stateChanged =
        result.auditEntries.length > 0 ||
        result.dispatchCommand !== undefined ||
        result.nextState.desiredPhase !== current.desiredPhase ||
        result.nextState.mode !== current.mode;

      if (!stateChanged) {
        for (const nextTimer of result.timersToSchedule) {
          this.scheduleTimer(junctionId, nextTimer);
        }
        return;
      }

      const saved = await this.repo.saveJunctionTransition(
        current.version,
        result.nextState,
        result.auditEntries
      );

      await this.applySideEffects(saved.id, result);
      this.broadcastUpdate(this.toView(saved), intent.kind);
    });
  }

  private async applySideEffects(
    junctionId: string,
    result: StateTransitionResult
  ): Promise<void> {
    for (const kind of result.timersToCancel) {
      this.cancelTimer(junctionId, kind);
    }
    for (const intent of result.timersToSchedule) {
      this.scheduleTimer(junctionId, intent);
    }
    if (result.dispatchCommand) {
      await this.controller.dispatch(result.dispatchCommand);
    }
  }

  private scheduleTimer(
    junctionId: string,
    intent: ScheduledTimerIntent
  ): void {
    this.cancelTimer(junctionId, intent.kind);
    let bucket = this.timers.get(junctionId);
    if (!bucket) {
      bucket = {};
      this.timers.set(junctionId, bucket);
    }

    const handle = this.clock.setTimeout(() => {
      if (bucket && bucket[intent.kind] === handle) {
        delete bucket[intent.kind];
      }
      void this.handleTimerFired(junctionId, intent).catch((err) => {
        console.error(
          `[InterlockService] Timer ${intent.kind} failed for ${junctionId}:`,
          err
        );
      });
    }, intent.delayMs);

    bucket[intent.kind] = handle;
  }

  private cancelTimer(junctionId: string, kind: ScheduledTimerKind): void {
    const bucket = this.timers.get(junctionId);
    if (!bucket) return;
    const existing = bucket[kind];
    if (existing) {
      existing.cancel();
      delete bucket[kind];
    }
  }

  private toView(state: JunctionState): JunctionView {
    const scores = computePhaseScores(state, this.clock.nowMs());
    const diverged =
      state.desiredPhase !== state.actualPhase ||
      state.desiredSignals.NORTH !== state.actualSignals.NORTH ||
      state.desiredSignals.SOUTH !== state.actualSignals.SOUTH ||
      state.desiredSignals.EAST !== state.actualSignals.EAST ||
      state.desiredSignals.WEST !== state.actualSignals.WEST;

    return {
      ...state,
      scores,
      controllerBehavior: this.controller.getBehavior(state.id),
      diverged,
    };
  }

  private broadcastUpdate(view: JunctionView, reason: string): void {
    this.eventBus.publish("junction_updated", {
      junctionId: view.id,
      reason,
      junction: view,
    });
  }
}
