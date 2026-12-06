import { AlertTriangle, RefreshCw, ShieldAlert, WifiOff, X } from "lucide-react";
import { JunctionView } from "../types/interlock";

interface StatusBannerProps {
  backendOffline: boolean;
  errorBanner: string | null;
  onDismissError: () => void;
  onRetryConnection: () => void;
  junction: JunctionView | null;
  onRecoverDegraded: () => void;
  recovering: boolean;
}

export function StatusBanner({
  backendOffline,
  errorBanner,
  onDismissError,
  onRetryConnection,
  junction,
  onRecoverDegraded,
  recovering,
}: StatusBannerProps) {
  return (
    <div className="space-y-2.5">
      {backendOffline && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/70 px-4 py-3 text-sm text-rose-100">
          <div className="flex items-center gap-2.5">
            <WifiOff className="h-5 w-5 shrink-0 text-rose-400" />
            <div>
              <span className="font-semibold">Backend Offline:</span> Unable to
              reach the Interlock API server. Live telemetry and commands are
              paused.
            </div>
          </div>
          <button
            onClick={onRetryConnection}
            className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 transition cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry Connection
          </button>
        </div>
      )}

      {junction?.mode === "DEGRADED" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/50 bg-amber-950/60 px-4 py-3 text-sm text-amber-100">
          <div className="flex items-center gap-2.5">
            <ShieldAlert className="h-5 w-5 shrink-0 text-amber-400" />
            <div>
              <span className="font-bold uppercase tracking-wide text-amber-300">
                FAIL-SAFE / DEGRADED MODE ACTIVE:
              </span>{" "}
              {junction.degradedReason ??
                "Desired vs. Actual state diverged or PLC failed to ACK. All desired signals forced to ALL_RED."}
            </div>
          </div>
          <button
            onClick={onRecoverDegraded}
            disabled={recovering || backendOffline}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-1.5 text-xs font-bold text-slate-950 hover:bg-amber-400 disabled:opacity-50 transition cursor-pointer"
          >
            {recovering ? "Sending ALL_RED Check..." : "Verify PLC & Recover"}
          </button>
        </div>
      )}

      {errorBanner && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-950/60 px-4 py-2.5 text-sm text-red-100">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
            <span>{errorBanner}</span>
          </div>
          <button
            onClick={onDismissError}
            className="rounded p-1 text-red-300 hover:bg-red-900/60 hover:text-white cursor-pointer"
            aria-label="Dismiss error"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
}
