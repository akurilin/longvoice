import type { SessionState } from "@shared/protocol";
import { useEffect, useRef } from "react";
import { controller } from "../controller";

export const STATE_LABELS: Record<SessionState, string> = {
  idle: "Ready",
  listening: "Listening…",
  processing: "Thinking…",
  generating: "Preparing response…",
  speaking: "Speaking…",
  paused: "Paused",
  interrupted: "Listening to follow-up…",
  error: "Something went wrong",
};

const COLOR: Record<SessionState, string> = {
  idle: "var(--color-faint)",
  listening: "var(--color-sage)",
  processing: "var(--color-amber)",
  generating: "var(--color-amber)",
  speaking: "var(--color-amber)",
  paused: "var(--color-muted)",
  interrupted: "var(--color-sage)",
  error: "var(--color-rose)",
};

/** Large central status indicator. Reacts to live mic level while listening. */
export function StatusOrb({ state, micOn, size = 132 }: { state: SessionState; micOn: boolean; size?: number }) {
  const coreRef = useRef<HTMLDivElement>(null);
  const listeningish = (state === "listening" || state === "interrupted") && micOn;

  useEffect(() => {
    if (!listeningish) {
      if (coreRef.current) coreRef.current.style.transform = "scale(1)";
      return;
    }
    let raf = 0;
    let smooth = 0;
    const loop = () => {
      smooth = smooth * 0.8 + Math.min(1, controller.level * 9) * 0.2;
      if (coreRef.current) coreRef.current.style.transform = `scale(${1 + smooth * 0.35})`;
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [listeningish]);

  const color = COLOR[state];
  return (
    <div className="relative grid place-items-center" style={{ width: size, height: size }} aria-hidden="true">
      {state === "speaking" && (
        <>
          <span className="orb-ripple absolute inset-0 rounded-full border" style={{ borderColor: color }} />
          <span className="orb-ripple absolute inset-0 rounded-full border" style={{ borderColor: color, animationDelay: "1.1s" }} />
        </>
      )}
      {(state === "processing" || state === "generating") && (
        <span
          className={`absolute inset-1 rounded-full border-2 border-transparent ${state === "processing" ? "orb-spin" : "orb-spin-fast"}`}
          style={{ borderTopColor: color, borderRightColor: state === "generating" ? color : "transparent" }}
        />
      )}
      {listeningish && <span className="orb-breathe absolute inset-3 rounded-full" style={{ boxShadow: `0 0 0 1px ${color}` }} />}
      <div
        ref={coreRef}
        className="rounded-full transition-[background-color,opacity] duration-500"
        style={{
          width: size * 0.42,
          height: size * 0.42,
          background: color,
          opacity: state === "idle" ? 0.35 : state === "paused" ? 0.5 : 0.9,
          boxShadow: state === "idle" ? "none" : `0 0 ${size * 0.35}px ${color}55`,
          transition: "transform 80ms linear, background-color 500ms, opacity 500ms",
        }}
      />
      {state === "paused" && (
        <div className="absolute flex gap-1.5">
          <span className="h-5 w-1.5 rounded-sm bg-ink" />
          <span className="h-5 w-1.5 rounded-sm bg-ink" />
        </div>
      )}
    </div>
  );
}
