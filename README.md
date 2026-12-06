# Factory Logistics & Bay Interlock System

An event-driven, fault-tolerant **Industrial IoT Traffic & Bay Interlock System** built with **Node.js, TypeScript, PostgreSQL (Supabase), Prisma ORM, Express, and React + Tailwind CSS**.

Designed around strict industrial safety invariants, deterministic phase scheduling, per-junction race-condition prevention, desired-vs-actual PLC state reconciliation, and multi-junction scalability (zero hardcoding of Junction A).

---

## Quick Start

### Prerequisites
- **Node.js** `>= 20.x` (tested on `v24.18.1`)
- **PostgreSQL** (Supabase PostgreSQL via `DATABASE_URL` + `DIRECT_URL`, or local Postgres via `docker-compose.yml`)

### 1. Configure PostgreSQL (Supabase or Docker)
```bash
cd factory-interlock-system/backend
cp .env.example .env.local
```
Edit `backend/.env.local` and fill in your Supabase PostgreSQL password (or start local Postgres with `docker compose up -d` from `factory-interlock-system/` and point both URLs to `postgresql://postgres:postgres_dev_password@localhost:5432/factory_interlock`).

### 2. Install, Migrate & Seed Junction A
```bash
cd factory-interlock-system/backend
npm install
npm run prisma:generate
npm run prisma:push      # or: npm run prisma:migrate
npm run prisma:seed      # idempotently seeds Junction A + 4 DirectionQueue rows
```

### 3. Run Backend & Automated Tests
```bash
# Run full unit, HTTP, concurrency & crash-recovery test suite
npm test

# Start backend dev server on http://localhost:4000
npm run dev
```

*(Optional offline demo without a database: set `USE_IN_MEMORY_DB=true` before `npm run dev`.)*

### 4. Run Operator Console Frontend
```bash
cd factory-interlock-system/frontend
npm install
npm run dev
```
Open **http://localhost:5173** in your browser.

### 5. API Collection
Import [`docs/postman_collection.json`](./docs/postman_collection.json) into Postman to exercise all endpoints (`POST /api/telemetry/events`, `POST /api/junctions/:id/commands`, `POST /api/controller/ack`, `POST /api/junctions`, `GET /api/junctions/:id/history`, `GET /api/health`).

---

## 1. Architecture & Concurrency Strategy

### Layered Separation of Concerns

```mermaid
flowchart LR
    UI["Operator Console\n(React + Tailwind + SSE)"] -->|REST + SSE| Transport["Transport Layer\n(Express + Strict Zod)"]
    Transport --> App["Application Layer\n(Per-Junction Actor + InterlockService)"]
    App --> Domain["Domain Engine\n(Pure TS State Machine, Scheduler, Invariants)"]
    App --> Persistence["Persistence Layer\n(PostgreSQL + Prisma ORM)"]
    App --> PLC["Controller Adapter\n(SimulatedPlcAdapter: ACK/NACK/OFFLINE/Timeout)"]
```

- **Domain Engine (`backend/src/domain/`)**: 100% framework-agnostic pure TypeScript (zero Express, Prisma, or browser imports). Houses the state machine (`stateMachine.ts`), deterministic priority scheduler (`scheduler.ts`), hard safety invariant guards (`invariants.ts`), injectable virtual/real clock (`clock.ts`), and repository/controller ports (`ports.ts`). Fully testable without HTTP or a live database.
- **Application Layer (`backend/src/application/`)**: Coordinates per-junction concurrency (`junctionActor.ts`), non-blocking timers, atomic persistence, PLC command dispatch, and SSE event broadcasting (`interlockService.ts`).
- **Persistence Layer (`backend/src/infrastructure/persistence/` & `backend/prisma/`)**: PostgreSQL via Prisma ORM (`Junction`, `DirectionQueue`, `QueuedVehicle`, `ProcessedTelemetryEvent`, `SequenceTracker`, immutable `AuditLog`), plus `InMemoryInterlockRepository` implementing the exact same `InterlockRepository` port for instant deterministic tests.
- **Controller Adapter (`backend/src/infrastructure/controller/simulatedPlcAdapter.ts`)**: Simulates physical PLC signal controllers per junction (`AUTO_ACK`, `MANUAL_ACK`, `DELAYED_ACK`, `ALWAYS_NACK`, `OFFLINE`) with non-blocking feedback timers.
- **Transport Layer (`backend/src/transport/http/`)**: Express REST API with `.strict()` Zod schemas so clients can only submit valid intents/commands—never raw signal states. Real-time updates stream to the UI via Server-Sent Events (`GET /api/events/stream`).

### Hard Safety Invariants Enforcement
1. **No Conflicting Greens**: Signal outputs are projected from a single mutually exclusive corridor phase (`ALL_RED`, `NS_GREEN`, `NS_YELLOW`, `EW_GREEN`, `EW_YELLOW`), and `assertNoConflictingGreens()` runs on every state transition and PLC feedback payload.
2. **Mandatory Clearance Sequence (`GREEN → YELLOW (5s) → ALL_RED (2s) → GREEN`)**: `assertLegalPhaseTransition()` explicitly forbids direct `NS_GREEN ↔ EW_GREEN` or `YELLOW → opposite GREEN` transitions. Non-blocking timers carry a monotonic `transitionId` token so stale/cancelled timers cannot advance a superseded transition. Zero blocking `sleep()` calls exist in HTTP handlers.
3. **No Direct State Writes**: Zod `.strict()` schemas reject unrecognized keys (such as `desired_signals` or `actual_signals`) with `400 Bad Request`.
4. **Desired vs. Actual State Separation**: `desiredPhase`/`desiredSignals` and `actualPhase`/`actualSignals` are stored and rendered independently alongside `pendingCommand`. Only a matching `ACK` syncs `actual` to `desired`. Any `NACK`, `OFFLINE`, `ACK_TIMEOUT`, or reported signal divergence forces `DEGRADED` / `FAIL_SAFE` (`desired = ALL_RED`).

### Concurrency & Race-Condition Prevention
Two complementary layers prevent state corruption when events arrive milliseconds apart:
1. **Per-Junction FIFO Actor Mailbox (`JunctionActorRegistry`)**: Every mutation (`ingestTelemetry`, `submitOperatorCommand`, PLC feedback, clearance/expiry/timeout timers) targeting the same `junction_id` is enqueued onto a per-junction sequential promise chain. Requests for `junction-a` execute strictly one-at-a-time in arrival order, while requests for `junction-b` execute concurrently without blocking `junction-a`.
2. **PostgreSQL Transactions & Optimistic Locking (`Junction.version`)**: Every persistence write executes inside a Prisma `$transaction` using `updateMany({ where: { id, version: expectedVersion }, data: { ..., version: expectedVersion + 1 } })`. If a stale version is ever detected (e.g., under multi-instance deployment), `OptimisticLockError` (`409`) aborts the transaction atomically. Telemetry deduplication (`ProcessedTelemetryEvent.eventId` primary key) and queue updates commit in the exact same transaction.

---

## 2. Scheduling & State Machine

### Signal Phase State Machine

```mermaid
stateDiagram-v2
    [*] --> ALL_RED
    ALL_RED --> NS_GREEN: Schedule / Manual / Emergency NS
    ALL_RED --> EW_GREEN: Schedule / Manual / Emergency EW

    NS_GREEN --> NS_YELLOW: Switch to EW (Mandatory 5s)
    NS_YELLOW --> ALL_RED: YELLOW_COMPLETE (Mandatory 2s)
    ALL_RED --> EW_GREEN: ALL_RED_COMPLETE

    EW_GREEN --> EW_YELLOW: Switch to NS (Mandatory 5s)
    EW_YELLOW --> ALL_RED: YELLOW_COMPLETE (Mandatory 2s)
    ALL_RED --> NS_GREEN: ALL_RED_COMPLETE

    NS_GREEN --> ALL_RED: PLC NACK / OFFLINE / TIMEOUT (DEGRADED)
    EW_GREEN --> ALL_RED: PLC NACK / OFFLINE / TIMEOUT (DEGRADED)
    NS_YELLOW --> ALL_RED: PLC NACK / OFFLINE / TIMEOUT (DEGRADED)
    EW_YELLOW --> ALL_RED: PLC NACK / OFFLINE / TIMEOUT (DEGRADED)
```

### Deterministic Phase Scoring Formula

For each corridor $P \in \{\text{NS}, \text{EW}\}$ (aggregating `NORTH+SOUTH` and `EAST+WEST`):

$$\text{Score}(P) = \sum_{v \in P} W_{\text{type}}(v) + 2 \cdot Q(P) + 1.5 \cdot T_{\text{wait}}(P) + S_{\text{starve}}(P)$$

| Component | Definition | Value |
| :--- | :--- | :--- |
| $W_{\text{type}}(v)$ | Vehicle priority weight | `EMERGENCY` = immediate preemption (`10000`), `TRUCK` = `10`, `FORKLIFT` = `6`, `EMPLOYEE_VEHICLE` = `2` |
| $Q(P)$ | Total queued vehicles in corridor $P$ | Weight `2.0` per vehicle |
| $T_{\text{wait}}(P)$ | Wait time (seconds) of the oldest waiting vehicle in corridor $P$ | Weight `1.5` per second |
| $S_{\text{starve}}(P)$ | Starvation protection bonus | `+1000` when $Q(P) > 0$ and $T_{\text{wait}}(P) \ge 30\text{s}$ |
| Minimum Green Dwell | Anti-oscillation hold in `AUTOMATIC` mode | `5000ms` (bypassed immediately by `EMERGENCY`) |
| Tie-Breaking | Deterministic hysteresis | Retain active corridor on equal score; from `ALL_RED` prefer `NS` |

### Arbitration Policies (Emergency & Manual Override)
1. **EMERGENCY Arriving During MANUAL Mode**: Life-safety strictly preempts operator overrides. The active `MANUAL` mode and its expiration timer are immediately cancelled, `EMERGENCY_PREEMPTED_MANUAL` is logged, and the safe clearance sequence (`YELLOW 5s → ALL_RED 2s → GREEN`) runs for the emergency corridor.
2. **Conflicting Operator Commands**:
   - Requests while in `EMERGENCY` or `DEGRADED` mode are rejected with `409 Conflict`.
   - Requests while a mandatory clearance transition (`YELLOW` or `ALL_RED` in-flight) is active are rejected with `409 Conflict` to prevent operator thrashing.
   - A new `MANUAL_GREEN_REQUEST` for the opposite corridor while in steady `MANUAL` mode triggers the full mandatory clearance sequence safely.
3. **Manual Override Expiration**: Every `MANUAL_GREEN_REQUEST` carries a TTL (`ttl_seconds`, default `60s`, max `3600s`). A non-blocking `MANUAL_EXPIRY` timer automatically returns the junction to `AUTOMATIC` mode upon expiration, logs `MANUAL_OVERRIDE_EXPIRED`, and re-evaluates queued traffic.
4. **Emergency Completion**: Once all `EMERGENCY` vehicles clear via `VEHICLE_CLEARED`, the junction automatically transitions back to `AUTOMATIC` mode and logs `EMERGENCY_CLEARED`.

---

## 3. Crash Recovery Protocol

### Persistent State Across Restarts
Every state transition atomically commits to PostgreSQL:
- `Junction` (mode, `desiredPhase`, `actualPhase`, `desiredSignals`, `actualSignals`, `targetPhase`, `transitionId`, `manualExpiresAt`, `pendingCommand*`, `controllerStatus`, `version`)
- `DirectionQueue` (4 rows per junction) & `QueuedVehicle` (exact active waiting vehicles + arrival timestamps)
- `ProcessedTelemetryEvent` (idempotency table—replayed `event_id`s remain deduplicated after restarts)
- `SequenceTracker` (per-vehicle `lastSequenceNo`)
- `AuditLog` (append-only immutable trail)

### Mid-Transition Crash Recovery Algorithm (`recoverOnStartup()`)
When the backend process boots after an unexpected crash or kill (`SIGKILL` / power loss):
1. All persisted `Junction` aggregates are loaded from PostgreSQL.
2. For each junction, `applyCrashRecovery()` checks two hazard conditions:
   - **Killed Mid-Transition**: `transitionId !== null`, `desiredPhase` is `NS_YELLOW`/`EW_YELLOW`, or `desiredPhase === ALL_RED` with an unfinished `targetPhase`. Because in-memory clearance timers were lost, the elapsed physical clearance duration cannot be safely trusted.
   - **Un-ACKed / Diverged PLC State**: `pendingCommand !== null` or `desiredSignals !== actualSignals`.
3. **Fail-Safe Enforcement**: If either hazard condition is true, the system **refuses to resume `GREEN`**. It transitions the junction into **`DEGRADED` / `FAIL_SAFE`** with `desiredPhase = ALL_RED`, clears stale transition metadata, and appends `CRASH_RECOVERY_FAIL_SAFE` to the immutable `AuditLog` while preserving all vehicle queues intact.
4. **Operator & PLC Reconciliation**: Once an operator verifies the physical corridor and submits `RECOVER_DEGRADED`, the backend dispatches an `ALL_RED` verification command to the PLC. Only after the PLC responds with a valid `ACK` does the junction return to `AUTOMATIC` mode and resume scheduling the preserved queues.
5. **Steady-State Restoration**: Junctions that were in a verified steady state (`desiredSignals === actualSignals`, no in-flight clearance) restore their queues, mode, and remaining `MANUAL_EXPIRY` or `SCHEDULE_EVAL` timers directly from persisted timestamps (`CRASH_RECOVERY_RESTORED`).

---

## 4. Assumptions / Questions / Requirement Issues

- **`sequence_no` Scoping**: Telemetry events include `sequence_no` and `vehicle_id`. In real factory corridors, multiple independent inductive loops/RFID gates emit events concurrently; a single global monotonic counter across all vehicles would falsely drop legitimate concurrent vehicles. Therefore, `sequence_no` ordering is tracked per `(junction_id, vehicle_id)` stream, while `event_id` deduplication is globally unique.
- **Unmatched `VEHICLE_CLEARED` Events**: If a sensor emits `VEHICLE_CLEARED` for a vehicle not currently in `QueuedVehicle` (e.g., missed arrival packet or duplicate clear with new `event_id`), the engine attempts a safe fallback match on `(direction, vehicle_type)` and clamps queue counts at `>= 0` so queues never go negative.
- **Simultaneous Emergencies on Conflicting Corridors**: If `EMERGENCY` vehicles arrive on both `NS` and `EW` at the same time, safety invariant #1 still holds absolutely—the active green corridor (or earliest emergency arrival) is served first, and as soon as it clears, the second emergency corridor immediately preempts via mandatory `YELLOW → ALL_RED → GREEN`.
- **Desired vs. Actual During Normal Clearance**: When a command is sent to a PLC, there is a brief window (`PENDING_ACK`) where `desired_signals !== actual_signals`. Entering `DEGRADED` immediately on dispatch would break normal transitions; instead, divergence triggers `DEGRADED` upon `NACK`, `OFFLINE`, `ACK_TIMEOUT` (default `3000ms`), or an `ACK` whose `reported_signals` disagree with `desired_signals`.
- **Single-Node Actor vs. Multi-Replica Deployment**: `JunctionActorRegistry` serializes concurrency within a single Node.js instance, backed by PostgreSQL optimistic locking (`version`). For horizontal multi-replica scaling, a distributed lock (e.g., PostgreSQL advisory locks `pg_advisory_xact_lock(hashtext(junction_id))` or Redis Redlock) would replace the in-memory actor queue.

---

## 5. Implementation Status & Next Steps

### Completed
- [x] Framework-agnostic Domain Engine (`domain/`) with hard safety invariants, deterministic scheduler + starvation protection, arbitration, and virtual `FakeClock`.
- [x] PostgreSQL + Prisma schema (`Junction`, `DirectionQueue`, `QueuedVehicle`, `ProcessedTelemetryEvent`, `SequenceTracker`, `AuditLog`) configured for Supabase (`DATABASE_URL` + `DIRECT_URL`) + idempotent `prisma/seed.ts` for Junction A.
- [x] Per-junction FIFO actor concurrency (`JunctionActorRegistry`) + transactional optimistic locking.
- [x] Simulated PLC Controller Adapter (`AUTO_ACK`, `MANUAL_ACK`, `DELAYED_ACK`, `ALWAYS_NACK`, `OFFLINE`, ACK timeout detection).
- [x] Startup crash recovery protocol (`recoverOnStartup()`).
- [x] Express REST API + strict Zod validation + Server-Sent Events (`GET /api/events/stream`) + Postman collection (`docs/postman_collection.json`).
- [x] Automated test suite (`backend/tests/`: 12 tests across 5 suites covering invariants, scheduler, idempotency/out-of-order HTTP API, 20-request concurrency burst, and crash recovery).
- [x] Responsive React + Tailwind Operator Console with visual 4-way intersection (`desired_signals` vs `actual_signals`), live SSE sync, telemetry/PLC/manual override simulator, 1-click Concurrent Stress Test, filterable immutable audit log, dynamic multi-junction switching/creation, and error/offline banners.

### Next Steps (Production Roadmap)
1. **MQTT Transport Adapter**: Subscribe to `factory/junctions/+/telemetry` and publish signal commands over MQTT with QoS 1 alongside REST.
2. **PostgreSQL Advisory Locks**: Add `pg_advisory_xact_lock` inside Prisma transactions for active-active multi-instance backend deployments.
3. **Authentication & RBAC**: Protect operator override and recovery endpoints with JWT/SSO and record authenticated operator identities in `AuditLog`.
4. **OpenAPI / Swagger UI**: Generate interactive `/api/docs` directly from the Zod schemas (`zod-to-openapi`).
5. **Hardware PLC Driver**: Implement a real Modbus TCP / OPC-UA `SignalControllerAdapter` behind the existing domain port.

---

## 6. AI / Tool Usage

- **Google Antigravity (Gemini)**: Used to plan the layered architecture, scaffold the TypeScript backend/frontend monorepo, write domain/infrastructure modules, generate the Postman collection and automated test cases, and debug an unhandled promise rejection surfaced by the concurrency stress test in `JunctionActorRegistry`.
- All domain safety invariants, concurrency guarantees, Prisma schema relations, and test cases were reviewed and verified via TypeScript compilation (`tsc`), automated test execution (`node --test`), and live API smoke testing.
