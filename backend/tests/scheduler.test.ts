import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePhaseScores, selectNextCorridor } from "../src/domain/scheduler";
import {
  applyTelemetryEvent,
  createInitialJunctionState,
} from "../src/domain/stateMachine";

describe("Deterministic Phase Scheduler & Starvation Protection", () => {
  it("ranks TRUCK > FORKLIFT > EMPLOYEE_VEHICLE deterministically", () => {
    const t0 = new Date("2026-12-07T00:00:00.000Z");
    let state = createInitialJunctionState(
      { id: "junction-a", name: "Junction A" },
      t0
    );

    // Add 1 EMPLOYEE_VEHICLE on NORTH
    state = applyTelemetryEvent(
      state,
      {
        event_id: "e1",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "NORTH",
        vehicle_id: "EMP-1",
        vehicle_type: "EMPLOYEE_VEHICLE",
        sequence_no: 1,
        timestamp: t0.toISOString(),
      },
      t0
    ).nextState;

    // Add 1 TRUCK on EAST at same instant
    state = applyTelemetryEvent(
      state,
      {
        event_id: "e2",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "EAST",
        vehicle_id: "TRK-1",
        vehicle_type: "TRUCK",
        sequence_no: 1,
        timestamp: t0.toISOString(),
      },
      t0
    ).nextState;

    const scores = computePhaseScores(state, t0.getTime());
    assert.equal(scores.EW.priorityScore, 10);
    assert.equal(scores.NS.priorityScore, 2);
    assert.ok(scores.EW.totalScore > scores.NS.totalScore);

    // After minGreenDurationMs (5s), scheduler recommends switching to EW
    const decision = selectNextCorridor(state, t0.getTime() + 5000);
    assert.equal(decision.recommendedCorridor, "EW");
  });

  it("triggers starvation protection (+1000 bonus) when a low-priority vehicle waits >= 30s", () => {
    const t0 = new Date("2026-12-07T00:00:00.000Z");
    let state = createInitialJunctionState(
      { id: "junction-a", name: "Junction A" },
      t0
    );

    // 3 Trucks on NORTH
    for (let i = 1; i <= 3; i++) {
      state = applyTelemetryEvent(
        state,
        {
          event_id: `trk-${i}`,
          junction_id: "junction-a",
          event_type: "VEHICLE_ARRIVED",
          direction: "NORTH",
          vehicle_id: `TRK-${i}`,
          vehicle_type: "TRUCK",
          sequence_no: 1,
          timestamp: new Date(t0.getTime() + 25000).toISOString(),
        },
        new Date(t0.getTime() + 25000)
      ).nextState;
    }

    // 1 Employee vehicle waiting on WEST since t0 (hits 31s wait)
    state = applyTelemetryEvent(
      state,
      {
        event_id: "emp-wait",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "WEST",
        vehicle_id: "EMP-99",
        vehicle_type: "EMPLOYEE_VEHICLE",
        sequence_no: 1,
        timestamp: t0.toISOString(),
      },
      new Date(t0.getTime() + 25000)
    ).nextState;

    const t31 = t0.getTime() + 31000;
    const decision = selectNextCorridor(state, t31);
    assert.equal(decision.scores.EW.starvationBonus, 1000);
    assert.equal(decision.recommendedCorridor, "EW");
    assert.match(decision.reason, /starvation protection/i);
  });
});
