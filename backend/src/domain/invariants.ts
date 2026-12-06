import {
  Corridor,
  DIRECTIONS,
  Direction,
  JunctionState,
  SafetyInvariantViolationError,
  SignalMap,
  SignalPhase,
} from "./types";

export function phaseToSignals(phase: SignalPhase): SignalMap {
  switch (phase) {
    case "ALL_RED":
      return { NORTH: "RED", SOUTH: "RED", EAST: "RED", WEST: "RED" };
    case "NS_GREEN":
      return { NORTH: "GREEN", SOUTH: "GREEN", EAST: "RED", WEST: "RED" };
    case "NS_YELLOW":
      return { NORTH: "YELLOW", SOUTH: "YELLOW", EAST: "RED", WEST: "RED" };
    case "EW_GREEN":
      return { NORTH: "RED", SOUTH: "RED", EAST: "GREEN", WEST: "GREEN" };
    case "EW_YELLOW":
      return { NORTH: "RED", SOUTH: "RED", EAST: "YELLOW", WEST: "YELLOW" };
  }
}

export function directionToCorridor(direction: Direction): Corridor {
  return direction === "NORTH" || direction === "SOUTH" ? "NS" : "EW";
}

export function corridorToGreenPhase(corridor: Corridor): SignalPhase {
  return corridor === "NS" ? "NS_GREEN" : "EW_GREEN";
}

export function corridorToYellowPhase(corridor: Corridor): SignalPhase {
  return corridor === "NS" ? "NS_YELLOW" : "EW_YELLOW";
}

export function phaseToCorridor(phase: SignalPhase): Corridor | null {
  if (phase === "NS_GREEN" || phase === "NS_YELLOW") return "NS";
  if (phase === "EW_GREEN" || phase === "EW_YELLOW") return "EW";
  return null;
}

export function isGreenPhase(phase: SignalPhase): boolean {
  return phase === "NS_GREEN" || phase === "EW_GREEN";
}

export function isYellowPhase(phase: SignalPhase): boolean {
  return phase === "NS_YELLOW" || phase === "EW_YELLOW";
}

export function isClearancePhase(phase: SignalPhase): boolean {
  return phase === "NS_YELLOW" || phase === "EW_YELLOW" || phase === "ALL_RED";
}

export function signalsEqual(a: SignalMap, b: SignalMap): boolean {
  return DIRECTIONS.every((dir) => a[dir] === b[dir]);
}

/**
 * Hard Safety Invariant #1:
 * NORTH+SOUTH and EAST+WEST must NEVER be GREEN simultaneously.
 */
export function assertNoConflictingGreens(
  signals: SignalMap,
  label = "signals"
): void {
  const nsGreen = signals.NORTH === "GREEN" || signals.SOUTH === "GREEN";
  const ewGreen = signals.EAST === "GREEN" || signals.WEST === "GREEN";

  if (nsGreen && ewGreen) {
    throw new SafetyInvariantViolationError(
      `Conflicting greens detected in ${label}: NORTH+SOUTH and EAST+WEST cannot be GREEN simultaneously`,
      { label, signals }
    );
  }
}

/**
 * Hard Safety Invariant #2:
 * Mandatory clearance sequence: GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN.
 * Direct GREEN -> GREEN transitions (and skipping YELLOW or ALL_RED) are strictly forbidden.
 * Only an explicit fail-safe hardware abort may drop directly to ALL_RED.
 */
const ALLOWED_NORMAL_TRANSITIONS: Record<SignalPhase, SignalPhase[]> = {
  ALL_RED: ["ALL_RED", "NS_GREEN", "EW_GREEN"],
  NS_GREEN: ["NS_GREEN", "NS_YELLOW"],
  NS_YELLOW: ["NS_YELLOW", "ALL_RED"],
  EW_GREEN: ["EW_GREEN", "EW_YELLOW"],
  EW_YELLOW: ["EW_YELLOW", "ALL_RED"],
};

export function assertLegalPhaseTransition(
  from: SignalPhase,
  to: SignalPhase,
  options?: { allowFailSafeAllRed?: boolean }
): void {
  if (options?.allowFailSafeAllRed && to === "ALL_RED") {
    return;
  }

  const allowed = ALLOWED_NORMAL_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new SafetyInvariantViolationError(
      `Illegal signal phase transition: ${from} -> ${to}. Mandatory clearance sequence (GREEN -> YELLOW -> ALL_RED -> GREEN) cannot be bypassed.`,
      { from, to }
    );
  }
}

/**
 * Validates all structural invariants on a JunctionState snapshot before persistence.
 */
export function assertSafetyInvariants(state: JunctionState): void {
  assertNoConflictingGreens(state.desiredSignals, "desired_signals");
  assertNoConflictingGreens(state.actualSignals, "actual_signals");

  const expectedDesired = phaseToSignals(state.desiredPhase);
  if (!signalsEqual(state.desiredSignals, expectedDesired)) {
    throw new SafetyInvariantViolationError(
      `desired_signals diverges from desiredPhase (${state.desiredPhase})`,
      { desiredPhase: state.desiredPhase, desiredSignals: state.desiredSignals }
    );
  }

  for (const dir of DIRECTIONS) {
    const q = state.queues[dir];
    if (
      q.vehicleCount < 0 ||
      q.emergencyCount < 0 ||
      q.truckCount < 0 ||
      q.forkliftCount < 0 ||
      q.employeeCount < 0
    ) {
      throw new SafetyInvariantViolationError(
        `Queue count below 0 detected on ${dir} at junction ${state.id}`,
        { direction: dir, queue: q }
      );
    }
  }
}
