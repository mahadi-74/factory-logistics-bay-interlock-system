import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { ApiError, apiClient } from "./api/client";
import { AuditLogTable } from "./components/AuditLogTable";
import { ControlPanel } from "./components/ControlPanel";
import { IntersectionView } from "./components/IntersectionView";
import { JunctionManager } from "./components/JunctionManager";
import { StatusBanner } from "./components/StatusBanner";
import {
  AuditEntry,
  ControllerBehaviorMode,
  Corridor,
  Direction,
  JunctionMode,
  JunctionView,
  StressTestItemResult,
  VehicleType,
} from "./types/interlock";

export function App() {
  const [junctions, setJunctions] = useState<JunctionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [backendOffline, setBackendOffline] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Audit Log state
  const [history, setHistory] = useState<AuditEntry[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [eventTypeFilter, setEventTypeFilter] = useState("");
  const [directionFilter, setDirectionFilter] = useState<Direction | "">("");
  const [modeFilter, setModeFilter] = useState<JunctionMode | "">("");

  // Stress test results
  const [stressResults, setStressResults] = useState<StressTestItemResult[]>(
    []
  );

  // Local sequence tracker per vehicle for simulated telemetry
  const seqRef = useRef<Record<string, number>>({});
  const nextSeq = (vehicleId: string) => {
    const next = (seqRef.current[vehicleId] ?? 0) + 1;
    seqRef.current[vehicleId] = next;
    return next;
  };

  const selectedJunction =
    junctions.find((j) => j.id === selectedId) ?? junctions[0] ?? null;

  const upsertJunction = useCallback((updated: JunctionView) => {
    setJunctions((prev) => {
      const exists = prev.some((j) => j.id === updated.id);
      if (!exists) return [...prev, updated];
      return prev.map((j) => (j.id === updated.id ? updated : j));
    });
  }, []);

  const loadJunctions = useCallback(async () => {
    try {
      const list = await apiClient.listJunctions();
      setJunctions(list);
      setBackendOffline(false);
      setSelectedId((prev) => {
        if (prev && list.some((j) => j.id === prev)) return prev;
        return list[0]?.id ?? null;
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setBackendOffline(true);
      } else {
        setErrorBanner(
          err instanceof Error ? err.message : "Failed to load junctions"
        );
      }
    } finally {
      setLoadingInitial(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    if (!selectedId) return;
    setHistoryLoading(true);
    try {
      const res = await apiClient.getHistory(selectedId, {
        eventType: eventTypeFilter || undefined,
        direction: directionFilter,
        mode: modeFilter,
        limit: 80,
      });
      setHistory(res.items);
      setHistoryTotal(res.total);
      setBackendOffline(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) {
        setBackendOffline(true);
      }
    } finally {
      setHistoryLoading(false);
    }
  }, [selectedId, eventTypeFilter, directionFilter, modeFilter]);

  useEffect(() => {
    void loadJunctions();
  }, [loadJunctions]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Keep latest selectedId and loadHistory in refs so SSE doesn't reconnect on filter/junction changes
  const selectedIdRef = useRef<string | null>(selectedId);
  selectedIdRef.current = selectedId;

  const loadHistoryRef = useRef(loadHistory);
  loadHistoryRef.current = loadHistory;

  // Real-time Server-Sent Events (SSE) subscription
  useEffect(() => {
    const es = new EventSource(apiClient.streamUrl());

    es.addEventListener("connected", () => {
      setSseConnected(true);
      setBackendOffline(false);
    });

    es.addEventListener("junction_updated", (evt) => {
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          junction: JunctionView;
        };
        upsertJunction(parsed.junction);
        if (parsed.junction.id === selectedIdRef.current) {
          void loadHistoryRef.current();
        }
      } catch {
        // ignore malformed frame
      }
    });

    es.addEventListener("junction_created", (evt) => {
      try {
        const parsed = JSON.parse((evt as MessageEvent).data) as {
          junction: JunctionView;
        };
        upsertJunction(parsed.junction);
      } catch {
        // ignore
      }
    });

    es.onerror = () => {
      setSseConnected(false);
    };

    return () => {
      es.close();
    };
  }, [upsertJunction]);

  const handleError = (err: unknown) => {
    if (err instanceof ApiError && err.status === 0) {
      setBackendOffline(true);
      return;
    }
    setErrorBanner(
      err instanceof Error ? err.message : "Operation failed unexpectedly"
    );
  };

  async function handleTriggerTelemetry(params: {
    eventType: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
    direction: Direction;
    vehicleType: VehicleType;
    vehicleId?: string;
  }) {
    if (!selectedJunction) return;
    setErrorBanner(null);
    const key =
      params.vehicleType === "EMERGENCY"
        ? params.direction === "NORTH" || params.direction === "SOUTH"
          ? "emg-ns"
          : "emg-ew"
        : params.eventType === "VEHICLE_ARRIVED"
          ? "arrive"
          : "clear";
    setBusyAction(key);
    try {
      const prefix =
        params.vehicleType === "EMERGENCY"
          ? "EMG"
          : params.vehicleType === "TRUCK"
            ? "TRK"
            : params.vehicleType === "FORKLIFT"
              ? "FLK"
              : "EMP";
      const vid =
        params.vehicleId ??
        `${prefix}-${Math.floor(100 + Math.random() * 900)}`;

      const res = await apiClient.sendTelemetry({
        event_id: `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        junction_id: selectedJunction.id,
        event_type: params.eventType,
        direction: params.direction,
        vehicle_id: vid,
        vehicle_type: params.vehicleType,
        sequence_no: nextSeq(vid),
        timestamp: new Date().toISOString(),
      });
      upsertJunction(res.junction);
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClearVehicle(
    direction: Direction,
    vehicleId: string,
    vehicleType: VehicleType
  ) {
    await handleTriggerTelemetry({
      eventType: "VEHICLE_CLEARED",
      direction,
      vehicleType,
      vehicleId,
    });
  }

  async function handleManualGreen(corridor: Corridor, ttlSeconds: number) {
    if (!selectedJunction) return;
    setErrorBanner(null);
    setBusyAction(corridor === "NS" ? "manual-ns" : "manual-ew");
    try {
      const res = await apiClient.sendCommand(selectedJunction.id, {
        command: "MANUAL_GREEN_REQUEST",
        corridor,
        ttl_seconds: ttlSeconds,
        operator_id: "console-operator",
      });
      upsertJunction(res.junction);
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReturnToAutomatic() {
    if (!selectedJunction) return;
    setErrorBanner(null);
    setBusyAction("return-auto");
    try {
      const res = await apiClient.sendCommand(selectedJunction.id, {
        command: "RETURN_TO_AUTOMATIC",
        operator_id: "console-operator",
      });
      upsertJunction(res.junction);
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRecoverDegraded() {
    if (!selectedJunction) return;
    setErrorBanner(null);
    setBusyAction("recover");
    try {
      // First restore PLC simulator to AUTO_ACK so ALL_RED check succeeds
      await apiClient.sendControllerAck({
        junction_id: selectedJunction.id,
        status: "ACK",
        set_behavior_mode: "AUTO_ACK",
      });
      const latest = await apiClient.getJunction(selectedJunction.id);
      if (latest.mode === "DEGRADED") {
        const res = await apiClient.sendCommand(selectedJunction.id, {
          command: "RECOVER_DEGRADED",
          operator_id: "console-operator",
          reason: "Operator verified physical corridor clear",
        });
        upsertJunction(res.junction);
      } else {
        upsertJunction(latest);
      }
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleControllerSim(params: {
    status: "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK";
    delayMs?: number;
    setBehaviorMode?: ControllerBehaviorMode;
    reason?: string;
  }) {
    if (!selectedJunction) return;
    setErrorBanner(null);
    setBusyAction(`plc-${params.status.toLowerCase()}`);
    try {
      const res = await apiClient.sendControllerAck({
        junction_id: selectedJunction.id,
        status: params.status,
        delay_ms: params.delayMs,
        set_behavior_mode: params.setBehaviorMode,
        reason: params.reason,
      });
      upsertJunction(res.junction);
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCreateJunction(payload: {
    id: string;
    name: string;
    timing?: { yellowDurationMs?: number; allRedDurationMs?: number };
  }) {
    const created = await apiClient.createJunction(payload);
    upsertJunction(created);
    setSelectedId(created.id);
  }

  /**
   * 1-Click Concurrent Stress Test:
   * Fires 5 simultaneous requests via Promise.all to verify per-junction actor serialization,
   * idempotency (duplicate event_id), emergency preemption, and conflict arbitration.
   */
  async function handleRunStressTest() {
    if (!selectedJunction) return;
    setErrorBanner(null);
    setBusyAction("stress");

    const jid = selectedJunction.id;
    const burstId = Date.now().toString(36);
    const nowIso = new Date().toISOString();
    const dupEventId = `stress-trk-${burstId}`;

    const timed = async (
      label: string,
      fn: () => Promise<{ httpStatus: number; outcome: string }>
    ): Promise<StressTestItemResult> => {
      const start = performance.now();
      try {
        const res = await fn();
        return {
          label,
          httpStatus: res.httpStatus,
          outcome: res.outcome,
          durationMs: Math.round(performance.now() - start),
          ok: true,
        };
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 500;
        const outcome =
          err instanceof ApiError ? err.code : "UNEXPECTED_ERROR";
        return {
          label,
          httpStatus: status,
          outcome,
          durationMs: Math.round(performance.now() - start),
          ok: false,
        };
      }
    };

    try {
      const results = await Promise.all([
        timed("1. TRUCK Arrived (NORTH)", async () => {
          const r = await apiClient.sendTelemetry({
            event_id: dupEventId,
            junction_id: jid,
            event_type: "VEHICLE_ARRIVED",
            direction: "NORTH",
            vehicle_id: `TRK-S-${burstId}`,
            vehicle_type: "TRUCK",
            sequence_no: 1,
            timestamp: nowIso,
          });
          return { httpStatus: r.httpStatus, outcome: r.status };
        }),
        timed("2. Duplicate Event Replay (same event_id)", async () => {
          const r = await apiClient.sendTelemetry({
            event_id: dupEventId,
            junction_id: jid,
            event_type: "VEHICLE_ARRIVED",
            direction: "NORTH",
            vehicle_id: `TRK-S-${burstId}`,
            vehicle_type: "TRUCK",
            sequence_no: 1,
            timestamp: nowIso,
          });
          return { httpStatus: r.httpStatus, outcome: r.status };
        }),
        timed("3. FORKLIFT Arrived (SOUTH)", async () => {
          const r = await apiClient.sendTelemetry({
            event_id: `stress-flk-${burstId}`,
            junction_id: jid,
            event_type: "VEHICLE_ARRIVED",
            direction: "SOUTH",
            vehicle_id: `FLK-S-${burstId}`,
            vehicle_type: "FORKLIFT",
            sequence_no: 1,
            timestamp: nowIso,
          });
          return { httpStatus: r.httpStatus, outcome: r.status };
        }),
        timed("4. EMERGENCY Arrived (EAST)", async () => {
          const r = await apiClient.sendTelemetry({
            event_id: `stress-emg-${burstId}`,
            junction_id: jid,
            event_type: "VEHICLE_ARRIVED",
            direction: "EAST",
            vehicle_id: `AMB-S-${burstId}`,
            vehicle_type: "EMERGENCY",
            sequence_no: 1,
            timestamp: nowIso,
          });
          return { httpStatus: r.httpStatus, outcome: r.status };
        }),
        timed("5. Competing MANUAL_GREEN_REQUEST (NS)", async () => {
          const r = await apiClient.sendCommand(jid, {
            command: "MANUAL_GREEN_REQUEST",
            corridor: "NS",
            ttl_seconds: 30,
            operator_id: "stress-tester",
          });
          return { httpStatus: r.httpStatus, outcome: "MANUAL_ACCEPTED" };
        }),
      ]);

      setStressResults(results);
      const latest = await apiClient.getJunction(jid);
      upsertJunction(latest);
      await loadHistory();
    } catch (err) {
      handleError(err);
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <JunctionManager
        junctions={junctions}
        selectedId={selectedJunction?.id ?? null}
        onSelect={(id) => {
          setSelectedId(id);
          setStressResults([]);
        }}
        onCreate={handleCreateJunction}
        sseConnected={sseConnected}
        disabled={backendOffline}
      />

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6">
        <StatusBanner
          backendOffline={backendOffline}
          errorBanner={errorBanner}
          onDismissError={() => setErrorBanner(null)}
          onRetryConnection={() => void loadJunctions()}
          junction={selectedJunction}
          onRecoverDegraded={() => void handleRecoverDegraded()}
          recovering={busyAction === "recover"}
        />

        {loadingInitial ? (
          <div className="flex items-center justify-center gap-2 py-24 text-sm text-slate-400">
            <Loader2 className="h-5 w-5 animate-spin text-sky-400" />
            Connecting to Factory Interlock System...
          </div>
        ) : !selectedJunction ? (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-10 text-center">
            <p className="text-sm text-slate-300">
              No junctions found in PostgreSQL yet. Run{" "}
              <code className="rounded bg-slate-800 px-1.5 py-0.5 text-sky-300">
                npm run prisma:seed
              </code>{" "}
              or click <strong>+ New Junction</strong> above to create one.
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <IntersectionView
                  junction={selectedJunction}
                  onClearVehicle={(dir, vid, vt) =>
                    void handleClearVehicle(dir, vid, vt)
                  }
                  busy={busyAction !== null || backendOffline}
                />
              </div>
              <div className="lg:col-span-5">
                <ControlPanel
                  junction={selectedJunction}
                  disabled={backendOffline}
                  busyAction={busyAction}
                  onTriggerTelemetry={handleTriggerTelemetry}
                  onManualGreen={handleManualGreen}
                  onReturnToAutomatic={handleReturnToAutomatic}
                  onRecoverDegraded={handleRecoverDegraded}
                  onControllerSim={handleControllerSim}
                  onRunStressTest={handleRunStressTest}
                  stressResults={stressResults}
                />
              </div>
            </div>

            <AuditLogTable
              entries={history}
              total={historyTotal}
              loading={historyLoading}
              eventTypeFilter={eventTypeFilter}
              directionFilter={directionFilter}
              modeFilter={modeFilter}
              onChangeEventType={setEventTypeFilter}
              onChangeDirection={setDirectionFilter}
              onChangeMode={setModeFilter}
              onRefresh={() => void loadHistory()}
            />
          </>
        )}
      </main>
    </div>
  );
}

export default App;
