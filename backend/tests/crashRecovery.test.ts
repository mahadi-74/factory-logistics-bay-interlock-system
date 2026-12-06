import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InterlockService } from "../src/application/interlockService";
import { FakeClock } from "../src/domain/clock";
import { SimulatedPlcAdapter } from "../src/infrastructure/controller/simulatedPlcAdapter";
import { NoopEventBus } from "../src/infrastructure/events/sseBroker";
import { InMemoryInterlockRepository } from "../src/infrastructure/persistence/inMemoryRepository";

describe("Crash Recovery Protocol (Mid-Transition Persistence & Fail-Safe Boot)", () => {
  it("detects mid-transition crash on restart, enforces DEGRADED / ALL_RED fail-safe, and preserves queues & audit logs", async () => {
    const repo = new InMemoryInterlockRepository();

    // --- Boot 1: System running normally, then crashes mid-YELLOW transition ---
    const clock1 = new FakeClock("2026-12-07T03:00:00.000Z");
    const plc1 = new SimulatedPlcAdapter(clock1);
    const service1 = new InterlockService(
      repo,
      plc1,
      clock1,
      new NoopEventBus()
    );

    await service1.createJunction({ id: "junction-a", name: "Junction A" });

    await service1.ingestTelemetry({
      event_id: "c-1",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "NORTH",
      vehicle_id: "TRK-1",
      vehicle_type: "TRUCK",
      sequence_no: 1,
      timestamp: clock1.now().toISOString(),
    });
    await clock1.advanceBy(200);

    // Emergency arrives on EAST -> enters NS_YELLOW (mid-clearance)
    await service1.ingestTelemetry({
      event_id: "c-2",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "EAST",
      vehicle_id: "AMB-1",
      vehicle_type: "EMERGENCY",
      sequence_no: 1,
      timestamp: clock1.now().toISOString(),
    });

    const preCrash = await service1.getJunction("junction-a");
    assert.equal(preCrash.desiredPhase, "NS_YELLOW");
    assert.notEqual(preCrash.transitionId, null);

    // Simulate hard process crash
    service1.dispose();

    // --- Boot 2: Fresh process boots against the SAME persistent repository ---
    const clock2 = new FakeClock("2026-12-07T03:00:04.000Z");
    const plc2 = new SimulatedPlcAdapter(clock2);
    const service2 = new InterlockService(
      repo,
      plc2,
      clock2,
      new NoopEventBus()
    );

    await service2.recoverOnStartup();

    const postBoot = await service2.getJunction("junction-a");
    assert.equal(postBoot.mode, "DEGRADED");
    assert.equal(postBoot.desiredPhase, "ALL_RED");
    assert.equal(postBoot.transitionId, null);
    assert.equal(postBoot.queues.NORTH.vehicleCount, 1);
    assert.equal(postBoot.queues.EAST.vehicleCount, 1);

    const history = await service2.getAuditHistory("junction-a", {
      eventType: "CRASH_RECOVERY_FAIL_SAFE",
    });
    assert.equal(history.items.length, 1);

    // Operator triggers RECOVER_DEGRADED -> PLC ACKs ALL_RED -> returns to AUTOMATIC safely
    await service2.submitOperatorCommand("junction-a", {
      command: "RECOVER_DEGRADED",
      operator_id: "ops-recovery",
    });
    await clock2.advanceBy(300);

    const recovered = await service2.getJunction("junction-a");
    assert.equal(recovered.mode, "AUTOMATIC");
    assert.equal(recovered.desiredPhase, "EW_GREEN");

    service2.dispose();
  });
});
