import { useEffect, useState } from "react";
import {
  Activity,
  AlertOctagon,
  Clock,
  Cpu,
  Radio,
  ShieldCheck,
  Truck,
} from "lucide-react";
import {
  Direction,
  JunctionMode,
  JunctionView,
  SignalColor,
  VehicleType,
} from "../types/interlock";

interface IntersectionViewProps {
  junction: JunctionView;
  onClearVehicle: (
    direction: Direction,
    vehicleId: string,
    vehicleType: VehicleType
  ) => void;
  busy: boolean;
}

const MODE_BADGE: Record<JunctionMode, string> = {
  AUTOMATIC: "bg-emerald-500/20 text-emerald-300 border-emerald-500/40",
  MANUAL: "bg-indigo-500/20 text-indigo-300 border-indigo-500/40",
  EMERGENCY: "bg-rose-500/25 text-rose-200 border-rose-500/60 animate-pulse",
  DEGRADED: "bg-amber-500/25 text-amber-200 border-amber-500/60",
};

const SIGNAL_LAMP: Record<SignalColor, string> = {
  RED: "bg-rose-500 shadow-[0_0_12px_rgba(244,63,94,0.85)]",
  YELLOW: "bg-amber-400 shadow-[0_0_12px_rgba(251,191,36,0.85)]",
  GREEN: "bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.85)]",
};

function SignalHousing({
  label,
  color,
}: {
  label: string;
  color: SignalColor;
}) {
  return (
    <div className="flex flex-col items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-900/90 px-2 py-1.5">
      <span className="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
        {label}
      </span>
      <div className="flex items-center gap-1.5">
        {(["RED", "YELLOW", "GREEN"] as SignalColor[]).map((lamp) => (
          <span
            key={lamp}
            className={`h-3 w-3 rounded-full transition-all ${
              color === lamp ? SIGNAL_LAMP[lamp] : "bg-slate-800 opacity-40"
            }`}
          />
        ))}
      </div>
      <span
        className={`text-[10px] font-bold ${
          color === "GREEN"
            ? "text-emerald-400"
            : color === "YELLOW"
              ? "text-amber-300"
              : "text-rose-400"
        }`}
      >
        {color}
      </span>
    </div>
  );
}

function DirectionCard({
  direction,
  junction,
  onClearVehicle,
  busy,
}: {
  direction: Direction;
  junction: JunctionView;
  onClearVehicle: (
    direction: Direction,
    vehicleId: string,
    vehicleType: VehicleType
  ) => void;
  busy: boolean;
}) {
  const queue = junction.queues[direction];
  const desired = junction.desiredSignals[direction];
  const actual = junction.actualSignals[direction];
  const armDiverged = desired !== actual;
  const vehicles = junction.queuedVehicles.filter(
    (v) => v.direction === direction
  );

  return (
    <div
      className={`rounded-xl border p-3 transition ${
        armDiverged
          ? "border-amber-500/70 bg-amber-950/20"
          : "border-slate-800 bg-slate-900/75"
      }`}
    >
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold tracking-wider text-slate-200 uppercase">
            {direction} Bay
          </span>
          {armDiverged && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
              DIVERGED
            </span>
          )}
        </div>
        <span className="rounded-md bg-slate-800 px-2 py-0.5 text-xs font-bold text-slate-200">
          Q: {queue.vehicleCount}
        </span>
      </div>

      {/* Desired vs Actual Signal Comparison */}
      <div className="grid grid-cols-2 gap-2">
        <SignalHousing label="Desired" color={desired} />
        <SignalHousing label="Actual PLC" color={actual} />
      </div>

      {/* Priority Breakdown */}
      <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px]">
        {queue.emergencyCount > 0 && (
          <span className="rounded bg-rose-500/25 px-1.5 py-0.5 font-semibold text-rose-200">
            EMG: {queue.emergencyCount}
          </span>
        )}
        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
          TRK: {queue.truckCount}
        </span>
        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
          FLK: {queue.forkliftCount}
        </span>
        <span className="rounded bg-slate-700/60 px-1.5 py-0.5 text-slate-300">
          EMP: {queue.employeeCount}
        </span>
      </div>

      {/* Queued Vehicle Chips with 1-click Clear */}
      {vehicles.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {vehicles.slice(0, 4).map((v) => (
            <button
              key={v.vehicleId}
              disabled={busy}
              onClick={() =>
                onClearVehicle(v.direction, v.vehicleId, v.vehicleType)
              }
              title={`Click to send VEHICLE_CLEARED for ${v.vehicleId}`}
              className={`rounded px-1.5 py-0.5 text-[10px] font-mono transition cursor-pointer disabled:opacity-50 ${
                v.vehicleType === "EMERGENCY"
                  ? "bg-rose-600/80 text-white hover:bg-rose-500"
                  : "bg-slate-800 text-slate-300 hover:bg-slate-700"
              }`}
            >
              {v.vehicleId} ×
            </button>
          ))}
          {vehicles.length > 4 && (
            <span className="text-[10px] text-slate-400">
              +{vehicles.length - 4} more
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function IntersectionView({
  junction,
  onClearVehicle,
  busy,
}: IntersectionViewProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 200);
    return () => clearInterval(interval);
  }, []);

  const isTransitioning = junction.transitionId !== null;
  const stageDurationMs =
    junction.desiredPhase === "NS_YELLOW" ||
    junction.desiredPhase === "EW_YELLOW"
      ? junction.timing.yellowDurationMs
      : junction.desiredPhase === "ALL_RED" && isTransitioning
        ? junction.timing.allRedDurationMs
        : 0;

  const elapsedMs = Math.max(
    0,
    nowMs - new Date(junction.phaseEnteredAt).getTime()
  );
  const progressPct =
    stageDurationMs > 0
      ? Math.min(100, Math.round((elapsedMs / stageDurationMs) * 100))
      : 0;
  const remainingSec =
    stageDurationMs > 0
      ? Math.max(0, (stageDurationMs - elapsedMs) / 1000).toFixed(1)
      : null;

  const manualRemainingSec =
    junction.mode === "MANUAL" && junction.manualExpiresAt
      ? Math.max(
          0,
          Math.ceil(
            (new Date(junction.manualExpiresAt).getTime() - nowMs) / 1000
          )
        )
      : null;

  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5 shadow-xl">
      {/* Header Row */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-lg font-bold text-white">{junction.name}</h2>
            <span className="rounded-md bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-400">
              {junction.id} · v{junction.version}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            Mandatory Interlock Sequence: GREEN → YELLOW (
            {junction.timing.yellowDurationMs / 1000}s) → ALL_RED (
            {junction.timing.allRedDurationMs / 1000}s) → GREEN
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold ${MODE_BADGE[junction.mode]}`}
          >
            {junction.mode === "EMERGENCY" ? (
              <AlertOctagon className="h-3.5 w-3.5" />
            ) : (
              <Activity className="h-3.5 w-3.5" />
            )}
            MODE: {junction.mode}
            {manualRemainingSec !== null && ` (${manualRemainingSec}s)`}
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold ${
              junction.controllerStatus === "ONLINE"
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : junction.controllerStatus === "PENDING_ACK"
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                  : "border-rose-500/40 bg-rose-500/15 text-rose-300"
            }`}
          >
            <Cpu className="h-3.5 w-3.5" />
            PLC: {junction.controllerStatus} ({junction.controllerBehavior.mode})
          </span>
        </div>
      </div>

      {/* Clearance Transition Progress Bar */}
      {isTransitioning && (
        <div className="mb-4 rounded-xl border border-amber-500/30 bg-amber-950/30 p-3">
          <div className="mb-1.5 flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-amber-300">
              <Clock className="h-3.5 w-3.5" />
              Safety Clearance In Progress: {junction.desiredPhase} →{" "}
              {junction.targetPhase}
            </span>
            <span className="font-mono text-amber-200">{remainingSec}s left</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full bg-amber-400 transition-all duration-150"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Visual 4-Way Intersection Grid */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3 md:items-center">
        {/* Top Row: Empty - NORTH - Empty */}
        <div className="hidden md:block" />
        <DirectionCard
          direction="NORTH"
          junction={junction}
          onClearVehicle={onClearVehicle}
          busy={busy}
        />
        <div className="hidden md:block" />

        {/* Middle Row: WEST - INTERSECTION CORE - EAST */}
        <DirectionCard
          direction="WEST"
          junction={junction}
          onClearVehicle={onClearVehicle}
          busy={busy}
        />

        {/* Center Interlock Box */}
        <div
          className={`flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-4 text-center ${
            junction.diverged
              ? "border-amber-500/70 bg-amber-950/25"
              : junction.mode === "EMERGENCY"
                ? "border-rose-500/70 bg-rose-950/25"
                : "border-slate-700 bg-slate-950/80"
          }`}
        >
          <span className="text-[10px] font-bold tracking-widest text-slate-400 uppercase">
            Interlock Box
          </span>
          <div className="mt-2 w-full space-y-1.5 text-xs">
            <div className="flex items-center justify-between rounded-lg bg-slate-900 px-2.5 py-1.5">
              <span className="text-slate-400">Desired</span>
              <span className="font-mono font-bold text-white">
                {junction.desiredPhase}
              </span>
            </div>
            <div className="flex items-center justify-between rounded-lg bg-slate-900 px-2.5 py-1.5">
              <span className="text-slate-400">Actual</span>
              <span
                className={`font-mono font-bold ${
                  junction.diverged ? "text-amber-300" : "text-emerald-300"
                }`}
              >
                {junction.actualPhase}
              </span>
            </div>
          </div>

          <div className="mt-2.5 flex items-center gap-1.5 text-[11px]">
            {junction.diverged ? (
              <span className="inline-flex items-center gap-1 font-semibold text-amber-300">
                <Radio className="h-3.5 w-3.5 animate-ping" />
                Awaiting PLC Sync
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-emerald-400">
                <ShieldCheck className="h-3.5 w-3.5" />
                Interlock Verified
              </span>
            )}
          </div>
        </div>

        <DirectionCard
          direction="EAST"
          junction={junction}
          onClearVehicle={onClearVehicle}
          busy={busy}
        />

        {/* Bottom Row: Empty - SOUTH - Empty */}
        <div className="hidden md:block" />
        <DirectionCard
          direction="SOUTH"
          junction={junction}
          onClearVehicle={onClearVehicle}
          busy={busy}
        />
        <div className="hidden md:block" />
      </div>

      {/* Deterministic Scheduler Scores */}
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(["NS", "EW"] as const).map((corridor) => {
          const s = junction.scores[corridor];
          const isActive =
            (corridor === "NS" && junction.desiredPhase === "NS_GREEN") ||
            (corridor === "EW" && junction.desiredPhase === "EW_GREEN");
          return (
            <div
              key={corridor}
              className={`rounded-xl border p-3 ${
                isActive
                  ? "border-emerald-500/40 bg-emerald-950/20"
                  : "border-slate-800 bg-slate-950/60"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-bold text-slate-200">
                  <Truck className="h-3.5 w-3.5 text-sky-400" />
                  {corridor === "NS"
                    ? "NORTH + SOUTH Corridor"
                    : "EAST + WEST Corridor"}
                </span>
                <span className="font-mono text-sm font-bold text-white">
                  Score: {s.totalScore}
                </span>
              </div>
              <div className="mt-2 grid grid-cols-4 gap-1.5 text-center text-[11px]">
                <div className="rounded bg-slate-900 px-1.5 py-1">
                  <div className="text-slate-400">Priority</div>
                  <div className="font-mono font-semibold text-slate-200">
                    {s.priorityScore}
                  </div>
                </div>
                <div className="rounded bg-slate-900 px-1.5 py-1">
                  <div className="text-slate-400">Queue</div>
                  <div className="font-mono font-semibold text-slate-200">
                    {s.queueScore}
                  </div>
                </div>
                <div className="rounded bg-slate-900 px-1.5 py-1">
                  <div className="text-slate-400">Wait ({s.oldestWaitSec}s)</div>
                  <div className="font-mono font-semibold text-slate-200">
                    {s.waitScore}
                  </div>
                </div>
                <div className="rounded bg-slate-900 px-1.5 py-1">
                  <div className="text-slate-400">Starve</div>
                  <div
                    className={`font-mono font-semibold ${
                      s.starvationBonus > 0
                        ? "text-amber-300"
                        : "text-slate-400"
                    }`}
                  >
                    +{s.starvationBonus}
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
