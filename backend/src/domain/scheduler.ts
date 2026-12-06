import {
  Corridor,
  Direction,
  JunctionState,
  PhaseScoreBreakdown,
  VehicleType,
} from "./types";
import { phaseToCorridor } from "./invariants";

export const VEHICLE_PRIORITY_WEIGHTS: Record<VehicleType, number> = {
  EMERGENCY: 10000,
  TRUCK: 10,
  FORKLIFT: 6,
  EMPLOYEE_VEHICLE: 2,
};

export const SCHEDULER_WEIGHTS = {
  QUEUE_SIZE_MULTIPLIER: 2,
  WAIT_SECOND_MULTIPLIER: 1.5,
  STARVATION_BONUS: 1000,
} as const;

const CORRIDOR_DIRECTIONS: Record<Corridor, [Direction, Direction]> = {
  NS: ["NORTH", "SOUTH"],
  EW: ["EAST", "WEST"],
};

/**
 * Deterministic scoring formula:
 * Score(P) = Sum(W_type(v)) + 2 * Q(P) + 1.5 * T_wait(P) + StarvationBonus(P)
 *
 * Where:
 *  - W_type: EMERGENCY=10000 (also handled via immediate preemption), TRUCK=10, FORKLIFT=6, EMPLOYEE_VEHICLE=2
 *  - Q(P): total queued vehicles on corridor P
 *  - T_wait(P): wait duration in seconds of the oldest waiting vehicle on corridor P
 *  - StarvationBonus(P): +1000 if Q(P) > 0 and T_wait(P) >= starvationThresholdSec (default 30s)
 */
export function computeCorridorScore(
  state: JunctionState,
  corridor: Corridor,
  nowMs: number
): PhaseScoreBreakdown {
  const dirs = CORRIDOR_DIRECTIONS[corridor];

  let vehicleCount = 0;
  let emergencyCount = 0;
  let priorityScore = 0;
  let oldestArrivedMs: number | null = null;

  for (const dir of dirs) {
    const q = state.queues[dir];
    vehicleCount += q.vehicleCount;
    emergencyCount += q.emergencyCount;
    priorityScore +=
      q.emergencyCount * VEHICLE_PRIORITY_WEIGHTS.EMERGENCY +
      q.truckCount * VEHICLE_PRIORITY_WEIGHTS.TRUCK +
      q.forkliftCount * VEHICLE_PRIORITY_WEIGHTS.FORKLIFT +
      q.employeeCount * VEHICLE_PRIORITY_WEIGHTS.EMPLOYEE_VEHICLE;

    if (q.oldestArrivedAt) {
      const ts = new Date(q.oldestArrivedAt).getTime();
      if (!Number.isNaN(ts)) {
        if (oldestArrivedMs === null || ts < oldestArrivedMs) {
          oldestArrivedMs = ts;
        }
      }
    }
  }

  const oldestWaitSec =
    vehicleCount > 0 && oldestArrivedMs !== null
      ? Math.max(0, (nowMs - oldestArrivedMs) / 1000)
      : 0;

  const queueScore = vehicleCount * SCHEDULER_WEIGHTS.QUEUE_SIZE_MULTIPLIER;
  const waitScore = Number(
    (oldestWaitSec * SCHEDULER_WEIGHTS.WAIT_SECOND_MULTIPLIER).toFixed(2)
  );
  const starvationBonus =
    vehicleCount > 0 && oldestWaitSec >= state.timing.starvationThresholdSec
      ? SCHEDULER_WEIGHTS.STARVATION_BONUS
      : 0;

  const totalScore = Number(
    (priorityScore + queueScore + waitScore + starvationBonus).toFixed(2)
  );

  return {
    corridor,
    totalScore,
    priorityScore,
    queueScore,
    waitScore,
    starvationBonus,
    vehicleCount,
    emergencyCount,
    oldestWaitSec: Number(oldestWaitSec.toFixed(1)),
  };
}

export function computePhaseScores(
  state: JunctionState,
  nowMs: number
): Record<Corridor, PhaseScoreBreakdown> {
  return {
    NS: computeCorridorScore(state, "NS", nowMs),
    EW: computeCorridorScore(state, "EW", nowMs),
  };
}

export interface ScheduleDecision {
  recommendedCorridor: Corridor | null;
  reason: string;
  scores: Record<Corridor, PhaseScoreBreakdown>;
  minGreenSatisfied: boolean;
  msUntilMinGreen: number;
}

export function selectNextCorridor(
  state: JunctionState,
  nowMs: number
): ScheduleDecision {
  const scores = computePhaseScores(state, nowMs);
  const activeCorridor = phaseToCorridor(state.desiredPhase);
  const elapsedInPhaseMs = Math.max(
    0,
    nowMs - new Date(state.phaseEnteredAt).getTime()
  );
  const minGreenSatisfied =
    state.desiredPhase === "ALL_RED" ||
    elapsedInPhaseMs >= state.timing.minGreenDurationMs;
  const msUntilMinGreen = minGreenSatisfied
    ? 0
    : Math.max(0, state.timing.minGreenDurationMs - elapsedInPhaseMs);

  // Emergency preemption check
  if (scores.NS.emergencyCount > 0 || scores.EW.emergencyCount > 0) {
    if (scores.NS.emergencyCount > 0 && scores.EW.emergencyCount === 0) {
      return {
        recommendedCorridor: "NS",
        reason: "Emergency vehicle waiting on NS corridor",
        scores,
        minGreenSatisfied: true,
        msUntilMinGreen: 0,
      };
    }
    if (scores.EW.emergencyCount > 0 && scores.NS.emergencyCount === 0) {
      return {
        recommendedCorridor: "EW",
        reason: "Emergency vehicle waiting on EW corridor",
        scores,
        minGreenSatisfied: true,
        msUntilMinGreen: 0,
      };
    }
    // Both corridors have emergencies: retain active green corridor if any, else oldest emergency
    const emergencyChoice: Corridor =
      activeCorridor ??
      (scores.NS.oldestWaitSec >= scores.EW.oldestWaitSec ? "NS" : "EW");
    return {
      recommendedCorridor: emergencyChoice,
      reason: `Simultaneous emergencies; prioritizing ${emergencyChoice}`,
      scores,
      minGreenSatisfied: true,
      msUntilMinGreen: 0,
    };
  }

  // No vehicles waiting anywhere
  if (scores.NS.vehicleCount === 0 && scores.EW.vehicleCount === 0) {
    return {
      recommendedCorridor: activeCorridor,
      reason: "No queued vehicles; holding current phase",
      scores,
      minGreenSatisfied,
      msUntilMinGreen,
    };
  }

  // Respect minimum green dwell time before switching in AUTOMATIC mode
  if (activeCorridor && !minGreenSatisfied) {
    return {
      recommendedCorridor: activeCorridor,
      reason: `Minimum green dwell time not yet elapsed (${msUntilMinGreen}ms remaining)`,
      scores,
      minGreenSatisfied,
      msUntilMinGreen,
    };
  }

  // Compare deterministic scores with hysteresis on ties
  if (scores.NS.totalScore > scores.EW.totalScore) {
    return {
      recommendedCorridor: "NS",
      reason:
        scores.NS.starvationBonus > 0
          ? "NS selected via starvation protection"
          : `NS outscores EW (${scores.NS.totalScore} vs ${scores.EW.totalScore})`,
      scores,
      minGreenSatisfied,
      msUntilMinGreen,
    };
  }

  if (scores.EW.totalScore > scores.NS.totalScore) {
    return {
      recommendedCorridor: "EW",
      reason:
        scores.EW.starvationBonus > 0
          ? "EW selected via starvation protection"
          : `EW outscores NS (${scores.EW.totalScore} vs ${scores.NS.totalScore})`,
      scores,
      minGreenSatisfied,
      msUntilMinGreen,
    };
  }

  // Tie-breaker: keep active corridor (prevents oscillation); from ALL_RED prefer NS
  const tieWinner: Corridor = activeCorridor ?? "NS";
  return {
    recommendedCorridor: tieWinner,
    reason: `Score tie (${scores.NS.totalScore}); deterministic hysteresis keeps ${tieWinner}`,
    scores,
    minGreenSatisfied,
    msUntilMinGreen,
  };
}
