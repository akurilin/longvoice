import { Banners } from "./components/Banners";
import { Composer } from "./components/Composer";
import { Controls } from "./components/Controls";
import { Icon } from "./components/Icon";
import { SettingsSheet } from "./components/SettingsSheet";
import { STATE_LABELS, StatusOrb } from "./components/StatusOrb";
import { Transcript } from "./components/Transcript";
import { useApp } from "./store";

function subtitle(s: ReturnType<typeof useApp.getState>): string {
  if (s.connection === "connecting") return "Connecting…";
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

  return (
    <div className="mx-auto flex h-[100dvh] w-full max-w-2xl flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center justify-between px-4" style={{ paddingTop: "env(safe-area-inset-top)" }}>
        <div className="flex items-center gap-2">
          <span className="font-serif text-lg tracking-tight">Deep Voice</span>
          {s.config?.mock && <span className="rounded-md bg-amber/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber">Mock</span>}
        </div>
        <button
          type="button"
          aria-label="Settings"
          onClick={() => useApp.setState({ settingsOpen: true })}
          className="-mr-2 grid h-11 w-11 place-items-center rounded-full text-muted active:bg-ink-3"
        >
          <Icon name="settings" className="h-5 w-5" />
        </button>
      </header>

      <section
        className={`flex shrink-0 flex-col items-center px-6 text-center ${showTranscript ? "pb-4 pt-2" : "flex-1 justify-center pb-10"}`}
        aria-live="polite"
      >
        <StatusOrb state={s.state} micOn={s.micOn} size={showTranscript ? 112 : 168} />
        <h1 className="mt-3 text-xl font-medium tracking-tight">{STATE_LABELS[s.state]}</h1>
        <p className="mt-1 min-h-5 max-w-sm text-sm text-muted">{!showTranscript && s.partial ? `“${s.partial}”` : subtitle(s)}</p>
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
