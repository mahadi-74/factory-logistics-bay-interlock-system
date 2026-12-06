import assert from "node:assert/strict";
import { describe, it } from "node:test";
import request from "supertest";
import { InterlockService } from "../src/application/interlockService";
import { FakeClock } from "../src/domain/clock";
import { SimulatedPlcAdapter } from "../src/infrastructure/controller/simulatedPlcAdapter";
import { NoopEventBus } from "../src/infrastructure/events/sseBroker";
import { InMemoryInterlockRepository } from "../src/infrastructure/persistence/inMemoryRepository";
import { createApp } from "../src/transport/http/app";

function buildTestServer() {
  const clock = new FakeClock("2026-12-07T01:00:00.000Z");
  const repo = new InMemoryInterlockRepository();
  const plc = new SimulatedPlcAdapter(clock);
  const service = new InterlockService(repo, plc, clock, new NoopEventBus());
  const app = createApp({ service });
  return { clock, repo, plc, service, app };
}

describe("HTTP API, Idempotent Telemetry, Dynamic Junctions & Audit Filtering", () => {
  it("rejects malformed payloads and raw signal state writes with 400", async () => {
    const { app, service } = buildTestServer();
    await service.createJunction({ id: "junction-a", name: "Junction A" });

    // Malformed telemetry
    const badTel = await request(app).post("/api/telemetry/events").send({
      event_id: "",
      junction_id: "junction-a",
      event_type: "UNKNOWN",
      sequence_no: -1,
    });
    assert.equal(badTel.status, 400);
    assert.equal(badTel.body.error, "VALIDATION_ERROR");

    // Attempt direct signal write on commands endpoint (strict schema rejects unknown keys)
    const directWrite = await request(app)
      .post("/api/junctions/junction-a/commands")
      .send({
        command: "MANUAL_GREEN_REQUEST",
        corridor: "NS",
        desired_signals: { NORTH: "GREEN", EAST: "GREEN" },
      });
    assert.equal(directWrite.status, 400);

    service.dispose();
  });

  it("deduplicates by event_id, ignores out-of-order sequence_no, and never drops queues below 0", async () => {
    const { app, service, clock } = buildTestServer();
    await service.createJunction({ id: "junction-a", name: "Junction A" });

    // First arrival (seq 2)
    const r1 = await request(app).post("/api/telemetry/events").send({
      event_id: "evt-100",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "NORTH",
      vehicle_id: "FLK-7",
      vehicle_type: "FORKLIFT",
      sequence_no: 2,
      timestamp: clock.now().toISOString(),
    });
    assert.equal(r1.status, 202);
    assert.equal(r1.body.status, "APPLIED");
    assert.equal(r1.body.junction.queues.NORTH.vehicleCount, 1);

    // Duplicate event_id -> idempotent ignore
    const rDup = await request(app).post("/api/telemetry/events").send({
      event_id: "evt-100",
      junction_id: "junction-a",
      event_type: "VEHICLE_ARRIVED",
      direction: "NORTH",
      vehicle_id: "FLK-7",
      vehicle_type: "FORKLIFT",
      sequence_no: 2,
      timestamp: clock.now().toISOString(),
    });
    assert.equal(rDup.status, 200);
    assert.equal(rDup.body.status, "DUPLICATE_IGNORED");
    assert.equal(rDup.body.junction.queues.NORTH.vehicleCount, 1);

    // Out-of-order sequence_no (seq 1 < last 2) -> ignored safely
    const rStale = await request(app).post("/api/telemetry/events").send({
      event_id: "evt-101",
      junction_id: "junction-a",
      event_type: "VEHICLE_CLEARED",
      direction: "NORTH",
      vehicle_id: "FLK-7",
      vehicle_type: "FORKLIFT",
      sequence_no: 1,
      timestamp: clock.now().toISOString(),
    });
    assert.equal(rStale.status, 200);
    assert.equal(rStale.body.status, "OUT_OF_ORDER_IGNORED");
    assert.equal(rStale.body.junction.queues.NORTH.vehicleCount, 1);

    // Clear with seq 3 -> drops from 1 to 0
    const rClear1 = await request(app).post("/api/telemetry/events").send({
      event_id: "evt-102",
      junction_id: "junction-a",
      event_type: "VEHICLE_CLEARED",
      direction: "NORTH",
      vehicle_id: "FLK-7",
      vehicle_type: "FORKLIFT",
      sequence_no: 3,
      timestamp: clock.now().toISOString(),
    });
    assert.equal(rClear1.status, 202);
    assert.equal(rClear1.body.junction.queues.NORTH.vehicleCount, 0);

    // Extra clear on empty queue -> clamped at 0 (never negative)
    const rClear2 = await request(app).post("/api/telemetry/events").send({
      event_id: "evt-103",
      junction_id: "junction-a",
      event_type: "VEHICLE_CLEARED",
      direction: "NORTH",
      vehicle_id: "FLK-7",
      vehicle_type: "FORKLIFT",
      sequence_no: 4,
      timestamp: clock.now().toISOString(),
    });
    assert.equal(rClear2.status, 202);
    assert.equal(rClear2.body.junction.queues.NORTH.vehicleCount, 0);

    service.dispose();
  });

  it("supports dynamic junction creation (Junction B) and filterable immutable audit history", async () => {
    const { app, service, clock } = buildTestServer();
    await service.createJunction({ id: "junction-a", name: "Junction A" });

    // Create Junction B via REST
    const createRes = await request(app).post("/api/junctions").send({
      id: "junction-b",
      name: "Junction B - Loading Dock",
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.junction.id, "junction-b");

    // Send event to Junction B only
    await request(app).post("/api/telemetry/events").send({
      event_id: "jb-evt-1",
      junction_id: "junction-b",
      event_type: "VEHICLE_ARRIVED",
      direction: "WEST",
      vehicle_id: "TRK-B1",
      vehicle_type: "TRUCK",
      sequence_no: 1,
      timestamp: clock.now().toISOString(),
    });

    // Junction A must remain completely unaffected
    const ja = await request(app).get("/api/junctions/junction-a");
    assert.equal(ja.body.junction.queues.WEST.vehicleCount, 0);

    // Filter Junction B history by direction=WEST & event_type=VEHICLE_ARRIVED
    const hist = await request(app).get(
      "/api/junctions/junction-b/history?event_type=VEHICLE_ARRIVED&direction=WEST"
    );
    assert.equal(hist.status, 200);
    assert.equal(hist.body.items.length, 1);
    assert.equal(hist.body.items[0].eventType, "VEHICLE_ARRIVED");
    assert.equal(hist.body.items[0].direction, "WEST");

    service.dispose();
  });
});
