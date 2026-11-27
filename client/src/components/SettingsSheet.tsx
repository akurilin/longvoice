import { PLAYBACK_SPEEDS, type ResponseDepth, type SessionSettings } from "@shared/protocol";
import { useEffect, type ReactNode } from "react";
import { controller } from "../controller";
import { useApp } from "../store";
import { Icon } from "./Icon";

const DEPTHS: { id: ResponseDepth; label: string; hint: string }[] = [
  { id: "brief", label: "Brief", hint: "~30 s" },
  { id: "standard", label: "Standard", hint: "~2 min" },
  { id: "deep", label: "Deep", hint: "~5 min" },
  { id: "extended", label: "Extended", hint: "no limit" },
];

const EFFORT_LABELS: Record<string, string> = {
  default: "Model default",
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
};

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <div className="space-y-2">
      <div className="text-xs font-medium uppercase tracking-wider text-muted">{label}</div>
      {children}
      {hint && <p className="text-xs leading-relaxed text-faint">{hint}</p>}
    </div>
  );
}

function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { id: T; label: string; hint?: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="grid gap-1 rounded-xl bg-ink-3 p-1" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map((o) => (
        <button
          key={String(o.id)}
          type="button"
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
          className={`min-h-11 rounded-lg px-1 text-sm transition duration-200 ease-out active:scale-95 ${
            o.id === value ? "bg-cream text-ink shadow-sm" : "text-muted hover:bg-ink-2 hover:text-cream"
          }`}
        >
          <span className="block font-medium">{o.label}</span>
          {o.hint && <span className={`block text-[10px] ${o.id === value ? "text-ink/60" : "text-faint"}`}>{o.hint}</span>}
        </button>
      ))}
    </div>
  );
}

const selectClass =
  "min-h-12 w-full appearance-none rounded-xl border border-line bg-ink-3 px-3.5 text-base text-cream transition-colors duration-200 hover:border-cream/30 hover:bg-[#2d2a23] focus:border-amber/60 focus:outline-none";
// Toggle rows: the whole row highlights on hover since the whole row is clickable.
const toggleRowClass =
  "-mx-2 flex min-h-12 items-center justify-between gap-4 rounded-xl px-2 transition-colors duration-200 hover:bg-ink-3/70";

export function SettingsSheet() {
  const open = useApp((s) => s.settingsOpen);
  const settings = useApp((s) => s.settings);
  const config = useApp((s) => s.config);
  const metrics = useApp((s) => s.metrics);
  const close = () => useApp.setState({ settingsOpen: false });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open || !settings || !config) return null;
  const set = (patch: Partial<SessionSettings>) => controller.updateSettings(patch);
  const last = metrics[metrics.length - 1];

  return (
    <div className="fade-in fixed inset-0 z-20 flex items-end justify-center bg-black/60 sm:items-center" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(e) => e.stopPropagation()}
        className="sheet-in scroll-soft max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-line bg-ink-2 px-5 pt-4 sm:rounded-3xl"
        style={{ paddingBottom: "max(20px, env(safe-area-inset-bottom))" }}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">Settings</h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close settings"
            className="group -mr-2 grid h-11 w-11 place-items-center rounded-full text-muted transition duration-200 ease-out hover:bg-ink-3 hover:text-cream active:scale-90"
          >
            <Icon name="close" className="h-5 w-5 transition-transform duration-300 ease-out group-hover:rotate-90" />
          </button>
        </div>

        <div className="space-y-6">
          <Field label="Response depth" hint="Approximate spoken length for questions that warrant it. Simple questions still get short answers.">
            <Segmented options={DEPTHS} value={settings.depth} onChange={(depth) => set({ depth })} />
          </Field>

          <Field label="Playback speed">
            <Segmented
              options={PLAYBACK_SPEEDS.map((s) => ({ id: s, label: `${s}×` }))}
              value={settings.playbackSpeed}
              onChange={(playbackSpeed) => set({ playbackSpeed })}
            />
          </Field>

          <Field label="Reasoning model">
            <select className={selectClass} value={settings.model} onChange={(e) => set({ model: e.target.value })}>
              {config.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Reasoning effort" hint="Higher effort can improve answers to hard questions but takes longer to start. Not every model supports every level.">
            <select
              className={selectClass}
              value={settings.reasoningEffort}
              onChange={(e) => set({ reasoningEffort: e.target.value as SessionSettings["reasoningEffort"] })}
            >
              {config.reasoningEfforts.map((r) => (
                <option key={r} value={r}>
                  {EFFORT_LABELS[r] ?? r}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Voice">
            <select className={selectClass} value={settings.voiceId} onChange={(e) => set({ voiceId: e.target.value })}>
              {!config.voices.some((v) => v.id === settings.voiceId) && <option value={settings.voiceId}>Current voice</option>}
              {config.voices.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </Field>

          <label className={toggleRowClass}>
            <span>
              <span className="block text-sm font-medium">Web search</span>
              <span className="block text-xs text-faint">Let the model search the web for recent developments and current facts.</span>
            </span>
            <input
              type="checkbox"
              checked={settings.webSearch}
              onChange={(e) => set({ webSearch: e.target.checked })}
              className="h-6 w-6 accent-[var(--color-amber)]"
            />
          </label>

          <label className={toggleRowClass}>
            <span>
              <span className="block text-sm font-medium">Show transcript</span>
              <span className="block text-xs text-faint">Hide it to keep the screen calm while listening.</span>
            </span>
            <input
              type="checkbox"
              checked={settings.showTranscript}
              onChange={(e) => set({ showTranscript: e.target.checked })}
              className="h-6 w-6 accent-[var(--color-amber)]"
            />
          </label>

          <div className="space-y-1.5 border-t border-line pt-4 text-xs leading-relaxed text-faint">
            <p>
              Speech and text are processed by third-party AI providers (speech recognition: {config.providers.stt}; reasoning:{" "}
              {config.providers.llm}; voice: {config.providers.tts}). Audio is not recorded or stored by this app, and the transcript lives
              only in memory for this session.
            </p>
            {last && (
              <p>
                Last response latency — first text {fmt(last.firstTokenMs)}, first audio ready {fmt(last.firstAudioReadyMs)}, playback
                started {fmt(last.firstAudioPlayedMs)} after you finished speaking.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function fmt(ms?: number) {
  return ms === undefined ? "—" : `${(ms / 1000).toFixed(1)} s`;
}
