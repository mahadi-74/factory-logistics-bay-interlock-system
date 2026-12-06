import { useState } from "react";
import {
  AlertOctagon,
  Cpu,
  Hand,
  Loader2,
  Play,
  RotateCcw,
  Send,
  Zap,
} from "lucide-react";
import {
  ControllerBehaviorMode,
  Corridor,
  Direction,
  JunctionView,
  StressTestItemResult,
  VehicleType,
} from "../types/interlock";

interface ControlPanelProps {
  junction: JunctionView;
  disabled: boolean;
  busyAction: string | null;
  onTriggerTelemetry: (params: {
    eventType: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED";
    direction: Direction;
    vehicleType: VehicleType;
    vehicleId?: string;
  }) => Promise<void>;
  onManualGreen: (corridor: Corridor, ttlSeconds: number) => Promise<void>;
  onReturnToAutomatic: () => Promise<void>;
  onRecoverDegraded: () => Promise<void>;
  onControllerSim: (params: {
    status: "ACK" | "NACK" | "OFFLINE" | "DELAYED_ACK";
    delayMs?: number;
    setBehaviorMode?: ControllerBehaviorMode;
    reason?: string;
  }) => Promise<void>;
  onRunStressTest: () => Promise<void>;
  stressResults: StressTestItemResult[];
}

const DIRECTIONS: Direction[] = ["NORTH", "SOUTH", "EAST", "WEST"];
const VEHICLE_TYPES: VehicleType[] = [
  "EMERGENCY",
  "TRUCK",
  "FORKLIFT",
  "EMPLOYEE_VEHICLE",
];

export function ControlPanel({
  junction,
  disabled,
  busyAction,
  onTriggerTelemetry,
  onManualGreen,
  onReturnToAutomatic,
  onRecoverDegraded,
  onControllerSim,
  onRunStressTest,
  stressResults,
}: ControlPanelProps) {
  const [direction, setDirection] = useState<Direction>("NORTH");
  const [vehicleType, setVehicleType] = useState<VehicleType>("TRUCK");
  const [vehicleId, setVehicleId] = useState("");
  const [manualTtl, setManualTtl] = useState(60);

  const isTransitioning = junction.transitionId !== null;
  const manualBlocked =
    disabled ||
    isTransitioning ||
    junction.mode === "EMERGENCY" ||
    junction.mode === "DEGRADED";

  return (
    <section className="space-y-4">
      {/* 1-Click Concurrent Stress Test Card */}
      <div className="rounded-2xl border border-fuchsia-500/35 bg-gradient-to-br from-fuchsia-950/35 to-slate-900/90 p-4 shadow-lg">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-bold text-fuchsia-200">
              <Zap className="h-4 w-4 text-fuchsia-400" />
              Concurrent Race-Condition Stress Test
            </h3>
            <p className="mt-1 text-xs text-slate-300">
              Fires 5 simultaneous requests via{" "}
              <code className="rounded bg-slate-800 px-1 text-fuchsia-300">
                Promise.all
              </code>
              : Truck (N) + Forklift (S) + Emergency (E) + Duplicate Event ID +
              Manual Override (NS).
            </p>
          </div>
          <button
            onClick={() => void onRunStressTest()}
            disabled={disabled || busyAction === "stress"}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-fuchsia-600 px-3.5 py-2 text-xs font-bold text-white shadow hover:bg-fuchsia-500 disabled:opacity-50 transition cursor-pointer"
          >
            {busyAction === "stress" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            Run Stress Test
          </button>
        </div>

        {stressResults.length > 0 && (
          <div className="mt-3 space-y-1.5 rounded-xl border border-slate-800 bg-slate-950/75 p-2.5 text-xs">
            <div className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
              Last Burst Outcomes (Serialized Per-Junction Actor)
            </div>
            {stressResults.map((r, idx) => (
              <div
                key={idx}
                className="flex items-center justify-between gap-2 rounded bg-slate-900/80 px-2 py-1"
              >
                <span className="truncate text-slate-200">{r.label}</span>
                <div className="flex shrink-0 items-center gap-2 font-mono text-[11px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-bold ${
                      r.httpStatus === 409
                        ? "bg-amber-500/20 text-amber-300"
                        : r.ok
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-rose-500/20 text-rose-300"
                    }`}
                  >
                    {r.httpStatus} · {r.outcome}
                  </span>
                  <span className="text-slate-500">{r.durationMs}ms</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Telemetry & Emergency Simulator */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-bold text-white">
          <Send className="h-4 w-4 text-sky-400" />
          Telemetry Event Simulator
        </h3>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-slate-400">
              Direction
            </label>
            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value as Direction)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
            >
              {DIRECTIONS.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-slate-400">
              Vehicle Priority Type
            </label>
            <select
              value={vehicleType}
              onChange={(e) => setVehicleType(e.target.value as VehicleType)}
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
            >
              {VEHICLE_TYPES.map((vt) => (
                <option key={vt} value={vt}>
                  {vt}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="mt-2.5">
          <label className="mb-1 block text-[11px] font-medium text-slate-400">
            Vehicle ID (optional — auto-generated if empty)
          </label>
          <input
            type="text"
            value={vehicleId}
            onChange={(e) => setVehicleId(e.target.value)}
            placeholder="e.g. TRK-204"
            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
          />
        </div>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <button
            disabled={disabled || busyAction === "arrive"}
            onClick={() =>
              void onTriggerTelemetry({
                eventType: "VEHICLE_ARRIVED",
                direction,
                vehicleType,
                vehicleId: vehicleId.trim() || undefined,
              })
            }
            className="rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50 transition cursor-pointer"
          >
            {busyAction === "arrive" ? "Sending..." : "+ Vehicle Arrived"}
          </button>
          <button
            disabled={disabled || busyAction === "clear"}
            onClick={() =>
              void onTriggerTelemetry({
                eventType: "VEHICLE_CLEARED",
                direction,
                vehicleType,
                vehicleId: vehicleId.trim() || undefined,
              })
            }
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50 transition cursor-pointer"
          >
            {busyAction === "clear" ? "Sending..." : "- Vehicle Cleared"}
          </button>
        </div>

        {/* Quick Emergency Preemption Triggers */}
        <div className="mt-3 border-t border-slate-800 pt-3">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-rose-300">
            <AlertOctagon className="h-3.5 w-3.5" />
            Quick Emergency Preemption
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              disabled={disabled || busyAction === "emg-ns"}
              onClick={() =>
                void onTriggerTelemetry({
                  eventType: "VEHICLE_ARRIVED",
                  direction: "NORTH",
                  vehicleType: "EMERGENCY",
                })
              }
              className="rounded-lg border border-rose-500/40 bg-rose-950/60 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-900/70 disabled:opacity-50 transition cursor-pointer"
            >
              Emergency NORTH (NS)
            </button>
            <button
              disabled={disabled || busyAction === "emg-ew"}
              onClick={() =>
                void onTriggerTelemetry({
                  eventType: "VEHICLE_ARRIVED",
                  direction: "EAST",
                  vehicleType: "EMERGENCY",
                })
              }
              className="rounded-lg border border-rose-500/40 bg-rose-950/60 px-2.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-900/70 disabled:opacity-50 transition cursor-pointer"
            >
              Emergency EAST (EW)
            </button>
          </div>
        </div>
      </div>

      {/* Operator Manual Override Arbitration */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-bold text-white">
            <Hand className="h-4 w-4 text-indigo-400" />
            Operator Manual Override
          </h3>
          <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
            <span>TTL (s):</span>
            <input
              type="number"
              min={5}
              max={600}
              value={manualTtl}
              onChange={(e) => setManualTtl(Number(e.target.value) || 60)}
              className="w-16 rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-right font-mono text-xs text-slate-200"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            disabled={manualBlocked || busyAction === "manual-ns"}
            onClick={() => void onManualGreen("NS", manualTtl)}
            className="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45 transition cursor-pointer"
          >
            Request NS Green
          </button>
          <button
            disabled={manualBlocked || busyAction === "manual-ew"}
            onClick={() => void onManualGreen("EW", manualTtl)}
            className="rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-45 transition cursor-pointer"
          >
            Request EW Green
          </button>
        </div>

        <div className="mt-2 grid grid-cols-2 gap-2">
          <button
            disabled={
              disabled ||
              junction.mode === "EMERGENCY" ||
              junction.mode === "DEGRADED" ||
              busyAction === "return-auto"
            }
            onClick={() => void onReturnToAutomatic()}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-45 transition cursor-pointer"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Return Automatic
          </button>
          <button
            disabled={
              disabled ||
              junction.mode !== "DEGRADED" ||
              busyAction === "recover"
            }
            onClick={() => void onRecoverDegraded()}
            className="rounded-lg border border-amber-500/40 bg-amber-500/20 px-3 py-2 text-xs font-bold text-amber-200 hover:bg-amber-500/30 disabled:opacity-40 transition cursor-pointer"
          >
            Recover Fail-Safe
          </button>
        </div>

        {isTransitioning && (
          <p className="mt-2 text-[11px] text-amber-300">
            Manual override buttons locked while safety clearance transition is
            in progress.
          </p>
        )}
      </div>

      {/* PLC Controller Simulator */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-bold text-white">
            <Cpu className="h-4 w-4 text-emerald-400" />
            PLC Controller Simulator
          </h3>
          <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
            {junction.controllerBehavior.mode}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            disabled={disabled || busyAction === "plc-ack"}
            onClick={() =>
              void onControllerSim({
                status: "ACK",
                setBehaviorMode: "AUTO_ACK",
              })
            }
            className="rounded-lg border border-emerald-500/35 bg-emerald-950/40 px-2.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-900/50 disabled:opacity-50 transition cursor-pointer"
          >
            Send ACK (Auto-ACK)
          </button>
          <button
            disabled={disabled || busyAction === "plc-delayed"}
            onClick={() =>
              void onControllerSim({
                status: "DELAYED_ACK",
                delayMs: 1800,
                setBehaviorMode: "DELAYED_ACK",
              })
            }
            className="rounded-lg border border-sky-500/35 bg-sky-950/40 px-2.5 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-900/50 disabled:opacity-50 transition cursor-pointer"
          >
            Delayed ACK (1.8s)
          </button>
          <button
            disabled={disabled || busyAction === "plc-nack"}
            onClick={() =>
              void onControllerSim({
                status: "NACK",
                reason: "Simulated PLC relay verification NACK",
              })
            }
            className="rounded-lg border border-amber-500/35 bg-amber-950/40 px-2.5 py-2 text-xs font-semibold text-amber-300 hover:bg-amber-900/50 disabled:opacity-50 transition cursor-pointer"
          >
            Simulate NACK
          </button>
          <button
            disabled={disabled || busyAction === "plc-offline"}
            onClick={() =>
              void onControllerSim({
                status: "OFFLINE",
                setBehaviorMode: "OFFLINE",
                reason: "Simulated PLC network disconnect",
              })
            }
            className="rounded-lg border border-rose-500/35 bg-rose-950/40 px-2.5 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-900/50 disabled:opacity-50 transition cursor-pointer"
          >
            Simulate OFFLINE
          </button>
        </div>
      </div>
    </section>
  );
}
