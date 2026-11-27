import { controller } from "../controller";
import { resumableStoppedAnswer, useApp } from "../store";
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
      className={`group flex w-20 flex-col items-center gap-1.5 rounded-2xl py-2 text-xs font-medium transition duration-200 ease-out disabled:opacity-30 enabled:active:scale-90 ${
        highlight ? "text-amber" : "text-muted enabled:hover:text-cream"
      }`}
    >
      {/* Hover: the circle lifts, brightens and casts a soft glow; press: the whole button squishes. */}
      <span
        className={`grid h-14 w-14 place-items-center rounded-full border transition duration-200 ease-out group-enabled:group-hover:-translate-y-0.5 ${
          highlight
            ? "border-amber/60 bg-amber/10 group-enabled:group-hover:border-amber group-enabled:group-hover:bg-amber/20 group-enabled:group-hover:shadow-[0_6px_22px_-6px_rgba(232,180,106,0.6)]"
            : "border-line bg-ink-2 group-enabled:group-hover:border-cream/30 group-enabled:group-hover:bg-ink-3 group-enabled:group-hover:shadow-[0_6px_20px_-8px_rgba(0,0,0,0.8)]"
        }`}
      >
        <Icon name={icon} filled={icon !== "pause"} className="h-5 w-5 transition-transform duration-200 group-enabled:group-hover:scale-110" />
      </span>
      {label}
    </button>
  );
}

export function Controls() {
  const state = useApp((s) => s.state);
  const micOn = useApp((s) => s.micOn);
  const hasSuspended = useApp((s) => s.hasSuspended);

  const stoppedAnswer = useApp(resumableStoppedAnswer);

  const busy = state === "processing" || state === "generating" || state === "speaking" || state === "interrupted";
  const resting = state === "listening" || state === "idle";
  const canResumeOriginal = hasSuspended && resting;

  let pauseButton;
  if (state === "paused") {
    pauseButton = <SideButton label="Resume" icon="play" onClick={() => controller.resume()} highlight />;
  } else if (canResumeOriginal) {
    pauseButton = <SideButton label="Continue" icon="play" onClick={() => controller.resume()} highlight />;
  } else if (resting && stoppedAnswer) {
    // A stopped answer can be picked up again at the sentence where listening stopped.
    pauseButton = <SideButton label="Resume" icon="play" onClick={() => controller.playFrom(stoppedAnswer)} highlight />;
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
            className={`peer group grid h-[76px] w-[76px] place-items-center rounded-full transition duration-200 ease-out hover:scale-105 active:scale-90 active:duration-75 ${
              micOn
                ? "border border-sage/50 bg-sage/15 text-sage hover:border-sage hover:bg-sage/25 hover:shadow-[0_8px_30px_-8px_rgba(156,195,165,0.6)]"
                : "bg-amber text-ink shadow-[0_8px_30px_-6px_rgba(232,180,106,0.55)] hover:brightness-110 hover:shadow-[0_10px_40px_-4px_rgba(232,180,106,0.8)]"
            }`}
          >
            <Icon
              name={micOn ? "close" : "liveVoice"}
              className={`transition-transform duration-300 ease-out ${micOn ? "h-7 w-7 group-hover:rotate-90" : "h-9 w-9 group-hover:scale-110"}`}
            />
          </button>
          <span className="text-xs font-medium text-muted transition-colors duration-200 peer-hover:text-cream">{micOn ? "End live" : "Go live"}</span>
        </div>
        {pauseButton}
      </div>
    </div>
  );
}
