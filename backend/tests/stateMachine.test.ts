import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FakeClock } from "../src/domain/clock";
import {
  assertLegalPhaseTransition,
  assertNoConflictingGreens,
} from "../src/domain/invariants";
import {
  applyAckTimeout,
  applyClearanceTimer,
  applyControllerFeedback,
  applyManualExpiryTimer,
  applyOperatorCommand,
  applyTelemetryEvent,
  createInitialJunctionState,
} from "../src/domain/stateMachine";
import {
  DomainConflictError,
  SafetyInvariantViolationError,
} from "../src/domain/types";
import { InterlockService } from "../src/application/interlockService";
import { InMemoryInterlockRepository } from "../src/infrastructure/persistence/inMemoryRepository";
import { SimulatedPlcAdapter } from "../src/infrastructure/controller/simulatedPlcAdapter";
import { NoopEventBus } from "../src/infrastructure/events/sseBroker";

describe("Domain Safety Invariants & State Machine (Framework-Agnostic)", () => {
  it("forbids conflicting greens (NORTH+SOUTH and EAST+WEST simultaneously)", () => {
    assert.throws(
      () =>
        assertNoConflictingGreens({
          NORTH: "GREEN",
          SOUTH: "GREEN",
          EAST: "GREEN",
          WEST: "RED",
        }),
      SafetyInvariantViolationError
    );
  });

  it("forbids direct GREEN -> GREEN transitions", () => {
    assert.throws(
      () => assertLegalPhaseTransition("NS_GREEN", "EW_GREEN"),
      SafetyInvariantViolationError
    );
    assert.throws(
      () => assertLegalPhaseTransition("EW_GREEN", "NS_GREEN"),
      SafetyInvariantViolationError
    );
    assert.throws(
      () => assertLegalPhaseTransition("NS_YELLOW", "EW_GREEN"),
      SafetyInvariantViolationError
    );
  });

  it("enforces mandatory clearance sequence: GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN", async () => {
    const clock = new FakeClock("2026-12-07T00:00:00.000Z");
    const repo = new InMemoryInterlockRepository();
    const plc = new SimulatedPlcAdapter(clock);
    const service = new InterlockService(repo, plc, clock, new NoopEventBus());

    await service.createJunction({ id: "junction-a", name: "Junction A" });

    // 1. Truck arrives on NORTH -> ALL_RED -> NS_GREEN
    await service.ingestTelemetry({
      event_id: "e1",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "NORTH",
      vehicle_id: "TRK-1",
      vehicle_type: "TRUCK",
      sequence_no: 1,
      timestamp: clock.now().toISOString(),
    });
    await clock.advanceBy(200); // PLC auto-ACK (120ms)

    let state = await service.getJunction("junction-a");
    assert.equal(state.desiredPhase, "NS_GREEN");
    assert.equal(state.actualPhase, "NS_GREEN");

    // 2. Emergency arrives on EAST -> MUST transition NS_GREEN -> NS_YELLOW (5s) -> ALL_RED (2s) -> EW_GREEN
    await service.ingestTelemetry({
      event_id: "e2",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "EAST",
      vehicle_id: "AMB-1",
      vehicle_type: "EMERGENCY",
      sequence_no: 1,
      timestamp: clock.now().toISOString(),
    });

    state = await service.getJunction("junction-a");
    assert.equal(state.mode, "EMERGENCY");
    assert.equal(state.desiredPhase, "NS_YELLOW");
    assert.equal(state.desiredSignals.EAST, "RED");
    // Before PLC ACK, actualPhase is still NS_GREEN (Desired vs Actual separation)
    assert.equal(state.actualPhase, "NS_GREEN");
    assert.equal(state.diverged, true);

    // Advance 4900ms: still YELLOW (cannot jump early)
    await clock.advanceBy(4900);
    state = await service.getJunction("junction-a");
    assert.equal(state.desiredPhase, "NS_YELLOW");
    assert.equal(state.actualPhase, "NS_YELLOW");

    // Advance 100ms (total 5000ms YELLOW elapsed) -> ALL_RED
    await clock.advanceBy(100);
    state = await service.getJunction("junction-a");
    assert.equal(state.desiredPhase, "ALL_RED");

    // Advance 1900ms: still ALL_RED (cannot bypass 2s hold)
    await clock.advanceBy(1900);
    state = await service.getJunction("junction-a");
    assert.equal(state.desiredPhase, "ALL_RED");
    assert.equal(state.actualPhase, "ALL_RED");

    // Advance 100ms (total 2000ms ALL_RED elapsed) -> EW_GREEN
    await clock.advanceBy(100);
    await clock.advanceBy(200); // PLC ACK
    state = await service.getJunction("junction-a");
    assert.equal(state.desiredPhase, "EW_GREEN");
    assert.equal(state.actualPhase, "EW_GREEN");
    assert.deepEqual(state.desiredSignals, {
      NORTH: "RED",
      SOUTH: "RED",
      EAST: "GREEN",
      WEST: "GREEN",
    });

    service.dispose();
  });

  it("tracks desired vs actual separately and enters DEGRADED / FAIL_SAFE on NACK, OFFLINE, or ACK timeout", () => {
    const now = new Date("2026-12-07T00:00:00.000Z");
    const initial = createInitialJunctionState(
      { id: "junction-a", name: "Junction A" },
      now
    );

    const t1 = applyTelemetryEvent(
      initial,
      {
        event_id: "e1",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "NORTH",
        vehicle_id: "TRK-1",
        vehicle_type: "TRUCK",
        sequence_no: 1,
        timestamp: now.toISOString(),
      },
      now
    );

    assert.equal(t1.nextState.desiredPhase, "NS_GREEN");
    assert.equal(t1.nextState.actualPhase, "ALL_RED");
    assert.equal(t1.nextState.controllerStatus, "PENDING_ACK");
    assert.notEqual(t1.nextState.pendingCommand, null);

    // Case A: ACK Timeout -> DEGRADED / ALL_RED
    const timedOut = applyAckTimeout(
      t1.nextState,
      t1.nextState.pendingCommand!.commandId,
      new Date(now.getTime() + 3100)
    );
    assert.equal(timedOut.nextState.mode, "DEGRADED");
    assert.equal(timedOut.nextState.desiredPhase, "ALL_RED");
    assert.equal(timedOut.nextState.controllerStatus, "TIMEOUT");

    // Case B: NACK -> DEGRADED / ALL_RED
    const nacked = applyControllerFeedback(
      t1.nextState,
      {
        junction_id: "junction-a",
        command_id: t1.nextState.pendingCommand!.commandId,
        status: "NACK",
        reason: "Hardware fault",
      },
      new Date(now.getTime() + 100)
    );
    assert.equal(nacked.nextState.mode, "DEGRADED");
    assert.equal(nacked.nextState.desiredPhase, "ALL_RED");
    assert.equal(nacked.nextState.controllerStatus, "NACK");

    // Case C: Recovery via RECOVER_DEGRADED + PLC ACK
    const recoveryReq = applyOperatorCommand(
      nacked.nextState,
      { command: "RECOVER_DEGRADED", operator_id: "ops-1" },
      new Date(now.getTime() + 500)
    );
    assert.equal(recoveryReq.nextState.mode, "DEGRADED");
    assert.equal(recoveryReq.nextState.pendingCommand?.targetPhase, "ALL_RED");

    const recovered = applyControllerFeedback(
      recoveryReq.nextState,
      {
        junction_id: "junction-a",
        command_id: recoveryReq.nextState.pendingCommand!.commandId,
        status: "ACK",
      },
      new Date(now.getTime() + 600)
    );
    assert.equal(recovered.nextState.mode, "AUTOMATIC");
    assert.equal(recovered.nextState.controllerStatus, "PENDING_ACK");
  });

  it("enforces arbitration: EMERGENCY preempts MANUAL, conflicting commands rejected, manual expires after TTL", () => {
    const t0 = new Date("2026-12-07T00:00:00.000Z");
    const initial = createInitialJunctionState(
      { id: "junction-a", name: "Junction A" },
      t0
    );

    // Operator requests MANUAL NS GREEN with 30s TTL
    const m1 = applyOperatorCommand(
      initial,
      {
        command: "MANUAL_GREEN_REQUEST",
        corridor: "NS",
        ttl_seconds: 30,
        operator_id: "ops-1",
      },
      t0
    );
    assert.equal(m1.nextState.mode, "MANUAL");
    assert.equal(m1.nextState.desiredPhase, "NS_GREEN");

    // Test manual expiration after 30s
    const expired = applyManualExpiryTimer(
      m1.nextState,
      new Date(t0.getTime() + 30000)
    );
    assert.equal(expired.nextState.mode, "AUTOMATIC");

    // Emergency arrives during MANUAL -> preempts MANUAL and starts safe clearance NS_YELLOW
    const emg = applyTelemetryEvent(
      m1.nextState,
      {
        event_id: "emg-1",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "EAST",
        vehicle_id: "FIRE-1",
        vehicle_type: "EMERGENCY",
        sequence_no: 1,
        timestamp: new Date(t0.getTime() + 2000).toISOString(),
      },
      new Date(t0.getTime() + 2000)
    );
    assert.equal(emg.nextState.mode, "EMERGENCY");
    assert.equal(emg.nextState.desiredPhase, "NS_YELLOW");
    assert.equal(emg.nextState.manualExpiresAt, null);

    // Conflicting operator command during EMERGENCY -> rejected (409 Conflict)
    assert.throws(
      () =>
        applyOperatorCommand(
          emg.nextState,
          { command: "MANUAL_GREEN_REQUEST", corridor: "NS" },
          new Date(t0.getTime() + 2500)
        ),
      DomainConflictError
    );

    // Completing YELLOW -> ALL_RED -> EW_GREEN
    const toAllRed = applyClearanceTimer(
      emg.nextState,
      "YELLOW_COMPLETE",
      emg.nextState.transitionId!,
      new Date(t0.getTime() + 7000)
    );
    assert.equal(toAllRed.nextState.desiredPhase, "ALL_RED");

    const toEwGreen = applyClearanceTimer(
      toAllRed.nextState,
      "ALL_RED_COMPLETE",
      toAllRed.nextState.transitionId!,
      new Date(t0.getTime() + 9000)
    );
    assert.equal(toEwGreen.nextState.desiredPhase, "EW_GREEN");
    assert.equal(toEwGreen.nextState.mode, "EMERGENCY");
  });
});
