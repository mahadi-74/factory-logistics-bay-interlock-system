import { FormEvent, useState } from "react";
import { Factory, Plus, Radio, X } from "lucide-react";
import { JunctionView } from "../types/interlock";

interface JunctionManagerProps {
  junctions: JunctionView[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onCreate: (payload: {
    id: string;
    name: string;
    timing?: {
      yellowDurationMs?: number;
      allRedDurationMs?: number;
    };
  }) => Promise<void>;
  sseConnected: boolean;
  disabled: boolean;
}

export function JunctionManager({
  junctions,
  selectedId,
  onSelect,
  onCreate,
  sseConnected,
  disabled,
}: JunctionManagerProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [newId, setNewId] = useState("junction-b");
  const [newName, setNewName] = useState("Junction B - Cold Storage Bay");
  const [yellowMs, setYellowMs] = useState(5000);
  const [allRedMs, setAllRedMs] = useState(2000);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      await onCreate({
        id: newId.trim().toLowerCase(),
        name: newName.trim(),
        timing: {
          yellowDurationMs: yellowMs,
          allRedDurationMs: allRedMs,
        },
      });
      setModalOpen(false);
      // Suggest next letter cleanly
      const nextIdx = junctions.length + 2;
      const letter = String.fromCharCode(96 + Math.min(nextIdx, 26));
      setNewId(`junction-${letter}`);
      setNewName(`Junction ${letter.toUpperCase()} - Logistics Bay`);
    } catch (err) {
      setFormError(
        err instanceof Error ? err.message : "Failed to create junction"
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <header className="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/30">
              <Factory className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold tracking-tight text-white">
                Factory Logistics & Bay Interlock Console
              </h1>
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <span>Industrial Corridor Safety System</span>
                <span>·</span>
                <span
                  className={`inline-flex items-center gap-1 font-medium ${
                    sseConnected ? "text-emerald-400" : "text-amber-400"
                  }`}
                >
                  <Radio
                    className={`h-3 w-3 ${sseConnected ? "" : "animate-pulse"}`}
                  />
                  {sseConnected ? "Live SSE Connected" : "Reconnecting SSE..."}
                </span>
              </div>
            </div>
          </div>

          {/* Dynamic Junction Switcher */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-900 p-1">
              {junctions.map((j) => {
                const active = j.id === selectedId;
                return (
                  <button
                    key={j.id}
                    onClick={() => onSelect(j.id)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                      active
                        ? "bg-sky-600 text-white shadow"
                        : "text-slate-300 hover:bg-slate-800 hover:text-white"
                    }`}
                  >
                    <span
                      className={`h-2 w-2 rounded-full ${
                        j.mode === "EMERGENCY"
                          ? "bg-rose-400 animate-pulse"
                          : j.mode === "DEGRADED"
                            ? "bg-amber-400"
                            : j.mode === "MANUAL"
                              ? "bg-indigo-400"
                              : "bg-emerald-400"
                      }`}
                    />
                    {j.id}
                  </button>
                );
              })}
            </div>

            <button
              disabled={disabled}
              onClick={() => setModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-50 transition cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              New Junction
            </button>
          </div>
        </div>
      </header>

      {/* Create Junction Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-base font-bold text-white">
                Configure New Junction
              </h2>
              <button
                onClick={() => setModalOpen(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Junction ID (lowercase slug)
                </label>
                <input
                  required
                  value={newId}
                  onChange={(e) => setNewId(e.target.value)}
                  placeholder="junction-b"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">
                  Display Name
                </label>
                <input
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Junction B - Cold Storage Bay"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    YELLOW Duration (ms)
                  </label>
                  <input
                    type="number"
                    min={1000}
                    max={30000}
                    value={yellowMs}
                    onChange={(e) => setYellowMs(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">
                    ALL_RED Duration (ms)
                  </label>
                  <input
                    type="number"
                    min={500}
                    max={15000}
                    value={allRedMs}
                    onChange={(e) => setAllRedMs(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-xs text-white"
                  />
                </div>
              </div>

              {formError && (
                <p className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
                  {formError}
                </p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? "Creating..." : "Create Junction"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
