import { Filter, History, RefreshCw } from "lucide-react";
import { AuditEntry, Direction, JunctionMode } from "../types/interlock";

interface AuditLogTableProps {
  entries: AuditEntry[];
  total: number;
  loading: boolean;
  eventTypeFilter: string;
  directionFilter: Direction | "";
  modeFilter: JunctionMode | "";
  onChangeEventType: (val: string) => void;
  onChangeDirection: (val: Direction | "") => void;
  onChangeMode: (val: JunctionMode | "") => void;
  onRefresh: () => void;
}

const EVENT_TYPE_OPTIONS = [
  "",
  "VEHICLE_ARRIVED",
  "VEHICLE_CLEARED",
  "STALE_EVENT_IGNORED",
  "CLEARANCE_STARTED",
  "CLEARANCE_ALL_RED",
  "CLEARANCE_COMPLETE",
  "PHASE_CHANGED",
  "EMERGENCY_PREEMPTION",
  "EMERGENCY_PREEMPTED_MANUAL",
  "EMERGENCY_CLEARED",
  "MANUAL_GREEN_REQUEST",
  "RETURN_TO_AUTOMATIC",
  "MANUAL_OVERRIDE_EXPIRED",
  "CONTROLLER_ACK",
  "CONTROLLER_NACK",
  "CONTROLLER_OFFLINE",
  "CONTROLLER_ACK_TIMEOUT",
  "FAIL_SAFE_TRIGGERED",
  "DEGRADED_RECOVERED",
  "CRASH_RECOVERY_FAIL_SAFE",
  "CRASH_RECOVERY_RESTORED",
  "JUNCTION_CREATED",
];

function badgeStyle(eventType: string): string {
  if (
    eventType.includes("FAIL_SAFE") ||
    eventType.includes("NACK") ||
    eventType.includes("OFFLINE") ||
    eventType.includes("TIMEOUT")
  ) {
    return "bg-rose-500/20 text-rose-300 border-rose-500/30";
  }
  if (eventType.includes("EMERGENCY")) {
    return "bg-red-500/25 text-red-200 border-red-500/40";
  }
  if (eventType.includes("CLEARANCE") || eventType.includes("PHASE")) {
    return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  }
  if (eventType.includes("MANUAL")) {
    return "bg-indigo-500/20 text-indigo-300 border-indigo-500/30";
  }
  if (eventType.includes("ACK") || eventType.includes("RECOVERED")) {
    return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
  }
  return "bg-slate-800 text-slate-300 border-slate-700";
}

export function AuditLogTable({
  entries,
  total,
  loading,
  eventTypeFilter,
  directionFilter,
  modeFilter,
  onChangeEventType,
  onChangeDirection,
  onChangeMode,
  onRefresh,
}: AuditLogTableProps) {
  return (
    <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5 shadow-xl">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <History className="h-5 w-5 text-sky-400" />
          <h2 className="text-base font-bold text-white">
            Immutable Audit & Event History
          </h2>
          <span className="rounded-full bg-slate-800 px-2.5 py-0.5 text-xs font-semibold text-slate-300">
            {total} total
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Filter className="h-4 w-4 text-slate-500" />
          <select
            value={eventTypeFilter}
            onChange={(e) => onChangeEventType(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="">All Event Types</option>
            {EVENT_TYPE_OPTIONS.filter(Boolean).map((et) => (
              <option key={et} value={et}>
                {et}
              </option>
            ))}
          </select>

          <select
            value={directionFilter}
            onChange={(e) => onChangeDirection(e.target.value as Direction | "")}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="">All Directions</option>
            <option value="NORTH">NORTH</option>
            <option value="SOUTH">SOUTH</option>
            <option value="EAST">EAST</option>
            <option value="WEST">WEST</option>
          </select>

          <select
            value={modeFilter}
            onChange={(e) => onChangeMode(e.target.value as JunctionMode | "")}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="">All Modes</option>
            <option value="AUTOMATIC">AUTOMATIC</option>
            <option value="MANUAL">MANUAL</option>
            <option value="EMERGENCY">EMERGENCY</option>
            <option value="DEGRADED">DEGRADED</option>
          </select>

          <button
            onClick={onRefresh}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="max-h-96 overflow-auto rounded-xl border border-slate-800 bg-slate-950/70">
        <table className="w-full text-left text-xs">
          <thead className="sticky top-0 bg-slate-900 text-[11px] font-semibold tracking-wider text-slate-400 uppercase">
            <tr>
              <th className="px-3 py-2.5">Timestamp</th>
              <th className="px-3 py-2.5">Event Type</th>
              <th className="px-3 py-2.5">Mode</th>
              <th className="px-3 py-2.5">Dir</th>
              <th className="px-3 py-2.5">Actor</th>
              <th className="px-3 py-2.5">Summary</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {entries.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-4 py-8 text-center text-slate-500"
                >
                  {loading
                    ? "Loading audit records..."
                    : "No audit entries match the selected filters."}
                </td>
              </tr>
            ) : (
              entries.map((entry) => (
                <tr key={entry.id} className="hover:bg-slate-900/50">
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-400">
                    {new Date(entry.createdAt).toLocaleTimeString()}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <span
                      className={`inline-block rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${badgeStyle(entry.eventType)}`}
                    >
                      {entry.eventType}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-300">
                    {entry.mode}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-slate-400">
                    {entry.direction ?? "—"}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-[11px] text-slate-400">
                    {entry.actor}
                  </td>
                  <td className="px-3 py-2 text-slate-200">{entry.summary}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
