import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { InterlockService } from "../src/application/interlockService";
import { FakeClock } from "../src/domain/clock";
import { assertSafetyInvariants } from "../src/domain/invariants";
import { SimulatedPlcAdapter } from "../src/infrastructure/controller/simulatedPlcAdapter";
import { NoopEventBus } from "../src/infrastructure/events/sseBroker";
import { InMemoryInterlockRepository } from "../src/infrastructure/persistence/inMemoryRepository";

describe("Concurrency & Race-Condition Prevention (Per-Junction Actor)", () => {
  it("serializes 20 simultaneous mixed events without corrupting state or violating safety invariants", async () => {
    const clock = new FakeClock("2026-12-07T02:00:00.000Z");
    const repo = new InMemoryInterlockRepository();
    const plc = new SimulatedPlcAdapter(clock);
    const service = new InterlockService(repo, plc, clock, new NoopEventBus());

    await service.createJunction({ id: "junction-a", name: "Junction A" });

    const nowIso = clock.now().toISOString();
    const tasks: Promise<unknown>[] = [];

    for (let i = 1; i <= 10; i++) {
      tasks.push(
        service.ingestTelemetry({
          event_id: `burst-${i}`,
          junction_id: "junction-a",
          event_type: "VEHICLE_ARRIVED",
          direction: i % 2 === 0 ? "NORTH" : "EAST",
          vehicle_id: `VEH-${i}`,
          vehicle_type: i % 3 === 0 ? "TRUCK" : "FORKLIFT",
          sequence_no: 1,
          timestamp: nowIso,
        })
      );
    }

    // 5 exact duplicate event_ids fired in parallel
    for (let i = 1; i <= 5; i++) {
      tasks.push(
        service.ingestTelemetry({
          event_id: `burst-${i}`,
          junction_id: "junction-a",
          event_type: "VEHICLE_ARRIVED",
          direction: i % 2 === 0 ? "NORTH" : "EAST",
          vehicle_id: `VEH-${i}`,
          vehicle_type: i % 3 === 0 ? "TRUCK" : "FORKLIFT",
          sequence_no: 1,
          timestamp: nowIso,
        })
      );
    }

    // Emergency arrival on WEST fired in the same millisecond burst
    tasks.push(
      service.ingestTelemetry({
        event_id: "burst-emg",
        junction_id: "junction-a",
        event_type: "VEHICLE_ARRIVED",
        direction: "WEST",
        vehicle_id: "AMB-BURST",
        vehicle_type: "EMERGENCY",
        sequence_no: 1,
        timestamp: nowIso,
      })
    );

    // 4 competing operator manual overrides fired simultaneously
    for (let i = 0; i < 4; i++) {
      tasks.push(
        service
          .submitOperatorCommand("junction-a", {
            command: "MANUAL_GREEN_REQUEST",
            corridor: i % 2 === 0 ? "NS" : "EW",
            operator_id: `ops-${i}`,
          })
          .catch((err) => ({ rejected: true, code: err.code }))
      );
    }

    const results = await Promise.all(tasks);

    // Advance virtual time through full clearance + ACK
    await clock.advanceBy(8000);

    const finalState = await service.getJunction("junction-a");

    // Invariants must hold strictly
    assertSafetyInvariants(finalState);

    const totalQueued =
      finalState.queues.NORTH.vehicleCount +
      finalState.queues.SOUTH.vehicleCount +
      finalState.queues.EAST.vehicleCount +
      finalState.queues.WEST.vehicleCount;
    assert.equal(totalQueued, 11);
    assert.equal(finalState.queues.NORTH.vehicleCount, 5);
    assert.equal(finalState.queues.EAST.vehicleCount, 5);
    assert.equal(finalState.queues.WEST.vehicleCount, 1);

    // Emergency won arbitration -> mode is EMERGENCY and EW is GREEN after clearance
    assert.equal(finalState.mode, "EMERGENCY");
    assert.equal(finalState.desiredPhase, "EW_GREEN");
    assert.equal(finalState.actualPhase, "EW_GREEN");

    const dupCount = results.filter(
      (r) =>
        typeof r === "object" &&
        r !== null &&
        "status" in r &&
        (r as { status: string }).status === "DUPLICATE_IGNORED"
    ).length;
    assert.equal(dupCount, 5);

    service.dispose();
  });
});
