import { PLAYBACK_SPEEDS, type PlaybackSpeed } from "@shared/protocol";
import { useEffect, useRef, useState } from "react";
import { Banners } from "./components/Banners";
import { Composer } from "./components/Composer";
import { Controls } from "./components/Controls";
import { Icon } from "./components/Icon";
import { SettingsSheet } from "./components/SettingsSheet";
import { STATE_LABELS, StatusOrb } from "./components/StatusOrb";
import { Transcript } from "./components/Transcript";
import { controller } from "./controller";
import { useApp } from "./store";

function formatSpeed(speed: PlaybackSpeed): string {
  return Number.isInteger(speed) ? `${speed}.0×` : `${speed}×`;
}

function SpeedControl() {
  const speed = useApp((s) => s.settings?.playbackSpeed ?? 1);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const boosted = speed > 1;
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={`Playback speed ${speed}x`}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((v) => !v)}
        className={`h-9 rounded-full border px-3 text-xs font-semibold tabular-nums transition active:scale-95 ${
          boosted
            ? "border-amber/50 bg-amber/15 text-amber"
            : "border-line bg-ink-2 text-muted hover:text-cream"
        }`}
      >
        {speed}×
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Playback speed"
          className="absolute right-0 top-11 z-20 flex gap-1 rounded-2xl border border-line bg-ink-2 p-1.5 shadow-xl"
        >
          {PLAYBACK_SPEEDS.map((opt) => (
            <button
              key={opt}
              type="button"
              role="menuitemradio"
              aria-checked={opt === speed}
              onClick={() => {
                controller.updateSettings({ playbackSpeed: opt });
                setOpen(false);
              }}
              className={`min-h-9 min-w-[3.1rem] rounded-xl px-2 text-xs font-medium tabular-nums transition active:scale-95 ${
                opt === speed ? "bg-amber text-ink" : "text-muted hover:bg-ink-3 hover:text-cream"
              }`}
            >
              {formatSpeed(opt)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function subtitle(s: ReturnType<typeof useApp.getState>, searching: boolean): string {
  if (s.connection === "connecting") return "Connecting…";
  if (searching) return "Checking current sources.";
  switch (s.state) {
    case "idle":
      if (s.hasSuspended) return "An earlier answer is on hold — tap Continue to resume it.";
      return s.micOn ? "" : "Tap Go live, then speak naturally.";
    case "listening":
      return s.hasSuspended ? "An earlier answer is on hold — say “continue” to resume it." : "Ask a question. Take your time.";
    case "processing":
      return "Working through your question.";
    case "generating":
      return "";
    case "speaking":
      return s.micOn ? "Speak any time to interrupt." : "";
    case "paused":
      return s.micOn ? "Say “continue” or tap Resume." : "Tap Resume to continue.";
    case "interrupted":
      return "";
    case "error":
      return s.error?.message ?? "";
  }
}

export default function App() {
  const s = useApp();
  const showTranscript = s.settings?.showTranscript ?? true;
  const searching = s.activity === "searching" && (s.state === "processing" || s.state === "generating");

  return (
    <div className="mx-auto flex h-[100dvh] w-full max-w-2xl flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center justify-between px-4" style={{ paddingTop: "env(safe-area-inset-top)" }}>
        <div className="flex items-center gap-2">
          <span className="font-serif text-lg tracking-tight">Long Voice</span>
          {s.config?.mock && <span className="rounded-md bg-amber/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber">Mock</span>}
        </div>
        <div className="flex items-center gap-1">
          <SpeedControl />
          <button
            type="button"
            aria-label="Settings"
            onClick={() => useApp.setState({ settingsOpen: true })}
            className="-mr-2 grid h-11 w-11 place-items-center rounded-full text-muted active:bg-ink-3"
          >
            <Icon name="settings" className="h-5 w-5" />
          </button>
        </div>
      </header>

      <section
        className={`flex shrink-0 flex-col items-center px-6 text-center ${showTranscript ? "pb-4 pt-2" : "flex-1 justify-center pb-10"}`}
        aria-live="polite"
      >
        <StatusOrb state={s.state} micOn={s.micOn} size={showTranscript ? 112 : 168} />
        <h1 className="mt-3 text-xl font-medium tracking-tight">{searching ? "Searching the web…" : STATE_LABELS[s.state]}</h1>
        <p className="mt-1 min-h-5 max-w-sm text-sm text-muted">{!showTranscript && s.partial ? `“${s.partial}”` : subtitle(s, searching)}</p>
      </section>

      <Banners />

      {showTranscript ? (
        <>
          <div className="mt-3 min-h-0 flex-1 flex flex-col">
            <Transcript />
          </div>
          <Composer />
        </>
      ) : (
        <Composer />
      )}

      <Controls />
      <SettingsSheet />
    </div>
  );
}
