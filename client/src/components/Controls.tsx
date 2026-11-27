import { controller } from "../controller";
import { useApp } from "../store";
import { Icon } from "./Icon";

function SideButton({
  label,
  icon,
  onClick,
  disabled,
  highlight,
}: {
  label: string;
  icon: "pause" | "play" | "stop";
  onClick: () => void;
  disabled?: boolean;
  highlight?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex w-20 flex-col items-center gap-1.5 rounded-2xl py-2 text-xs font-medium transition disabled:opacity-30 ${
        highlight ? "text-amber" : "text-muted"
      } enabled:active:scale-95`}
    >
      <span className={`grid h-14 w-14 place-items-center rounded-full border ${highlight ? "border-amber/60 bg-amber/10" : "border-line bg-ink-2"}`}>
        <Icon name={icon} filled={icon !== "pause"} className="h-5 w-5" />
      </span>
      {label}
    </button>
  );
}

export function Controls() {
  const state = useApp((s) => s.state);
  const micOn = useApp((s) => s.micOn);
  const hasSuspended = useApp((s) => s.hasSuspended);

  const busy = state === "processing" || state === "generating" || state === "speaking" || state === "interrupted";
  const canResumeOriginal = hasSuspended && (state === "listening" || state === "idle");

  let pauseButton;
  if (state === "paused") {
    pauseButton = <SideButton label="Resume" icon="play" onClick={() => controller.resume()} highlight />;
  } else if (canResumeOriginal) {
    pauseButton = <SideButton label="Continue" icon="play" onClick={() => controller.resume()} highlight />;
  } else {
    pauseButton = <SideButton label="Pause" icon="pause" onClick={() => controller.pause()} disabled={!busy} />;
  }

  return (
    <div className="border-t border-line/60 bg-ink/95 px-4 pt-3 backdrop-blur" style={{ paddingBottom: "max(14px, env(safe-area-inset-bottom))" }}>
      <div className="mx-auto flex max-w-md items-start justify-between">
        <SideButton label="Stop" icon="stop" onClick={() => controller.stop()} disabled={!(busy || state === "paused" || hasSuspended)} />
        <div className="flex flex-col items-center gap-1.5">
          <button
            type="button"
            onClick={() => (micOn ? controller.endSession() : void controller.startSession())}
            aria-label={micOn ? "End live voice session" : "Start live voice session"}
            className={`grid h-[76px] w-[76px] place-items-center rounded-full transition active:scale-95 ${
              micOn ? "border border-sage/50 bg-sage/15 text-sage" : "bg-amber text-ink shadow-[0_8px_30px_-6px_rgba(232,180,106,0.55)]"
            }`}
          >
            <Icon name={micOn ? "close" : "liveVoice"} className={micOn ? "h-7 w-7" : "h-9 w-9"} />
          </button>
          <span className="text-xs font-medium text-muted">{micOn ? "End live" : "Go live"}</span>
        </div>
        {pauseButton}
      </div>
    </div>
  );
}
