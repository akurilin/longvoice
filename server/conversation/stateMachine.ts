import type { SessionState } from "../../shared/protocol";

/**
 * Explicit, pure state machine for a conversation session.
 *
 * The orchestrator (Session) performs side effects; this module only decides
 * which state transitions are legal. Illegal events leave the state unchanged
 * (`changed: false`), which the orchestrator treats as "ignore".
 */

export interface MachineContext {
  state: SessionState;
  /** Whether the microphone is live. Decides the resting state (listening vs idle). */
  micActive: boolean;
  /** State to return to if an interruption turns out to be noise. */
  beforeInterrupt?: SessionState;
}

export type MachineEvent =
  /** Microphone session started. */
  | { type: "MIC_ON" }
  /** Microphone turned off ("End live"). Only stops listening; an answer in progress keeps going. */
  | { type: "MIC_OFF" }
  /** A user turn was submitted to the LLM. */
  | { type: "TURN_SUBMITTED" }
  /** The LLM emitted its first text for the active response. */
  | { type: "TEXT_STARTED" }
  /** The client started playing audio for the active response. */
  | { type: "AUDIO_STARTED" }
  /** Active response fully generated and fully played (or empty). */
  | { type: "RESPONSE_FINISHED" }
  /** Possible user speech detected while the assistant is busy. */
  | { type: "SPEECH_DETECTED" }
  /** The suspected interruption was noise/echo/backchannel. */
  | { type: "INTERRUPTION_IGNORED" }
  | { type: "PAUSE" }
  /** Resume the active (or previously suspended) response; `target` reflects its progress. */
  | { type: "RESUME"; target: WorkState }
  /** Abandon the active response. */
  | { type: "STOP" }
  | { type: "FAIL" }
  /** Retry the failed operation; `target` is the state the retried work starts in. */
  | { type: "RETRY"; target: SessionState }
  /** Clear an error without retrying. */
  | { type: "DISMISS_ERROR" };

/** States in which a response is being produced or played. */
export type WorkState = "processing" | "generating" | "speaking";

export interface TransitionResult {
  ctx: MachineContext;
  changed: boolean;
}

const BUSY: SessionState[] = ["processing", "generating", "speaking", "paused", "interrupted"];

export function restingState(ctx: Pick<MachineContext, "micActive">): SessionState {
  return ctx.micActive ? "listening" : "idle";
}

export function transition(ctx: MachineContext, event: MachineEvent): TransitionResult {
  const next = nextState(ctx, event);
  if (next === null) return { ctx, changed: false };

  const out: MachineContext = { ...next, micActive: next.micActive };
  if (out.state !== "interrupted") delete out.beforeInterrupt;
  const changed = out.state !== ctx.state || out.micActive !== ctx.micActive;
  return { ctx: out, changed: changed || event.type === "TURN_SUBMITTED" };
}

function to(ctx: MachineContext, state: SessionState, extra: Partial<MachineContext> = {}): MachineContext {
  return { ...ctx, ...extra, state };
}

function nextState(ctx: MachineContext, event: MachineEvent): MachineContext | null {
  const s = ctx.state;

  switch (event.type) {
    case "MIC_ON":
      if (ctx.micActive) return null;
      return to(ctx, s === "idle" ? "listening" : s, { micActive: true });

    case "MIC_OFF":
      // Busy and error states carry on (their resting state becomes idle); only listening goes idle.
      if (BUSY.includes(s) || s === "error") return to(ctx, s, { micActive: false });
      return to(ctx, "idle", { micActive: false });

    case "TURN_SUBMITTED":
      // A new turn may start from any non-terminal state; busy states mean the
      // orchestrator has already resolved what happens to the previous response.
      return to(ctx, "processing");

    case "TEXT_STARTED":
      return s === "processing" ? to(ctx, "generating") : null;

    case "AUDIO_STARTED":
      return s === "generating" ? to(ctx, "speaking") : null;

    case "RESPONSE_FINISHED":
      return BUSY.includes(s) ? to(ctx, restingState(ctx)) : null;

    case "SPEECH_DETECTED":
      if (s === "interrupted") return null;
      if (BUSY.includes(s)) return to(ctx, "interrupted", { beforeInterrupt: s });
      return null;

    case "INTERRUPTION_IGNORED":
      if (s !== "interrupted") return null;
      return to(ctx, ctx.beforeInterrupt ?? restingState(ctx));

    case "PAUSE":
      return BUSY.includes(s) ? to(ctx, "paused") : null;

    case "RESUME":
      return s === "error" ? null : to(ctx, event.target);

    case "STOP":
      return BUSY.includes(s) || s === "error" ? to(ctx, restingState(ctx)) : null;

    case "FAIL":
      return to(ctx, "error");

    case "RETRY":
      return s === "error" && event.target !== "error" ? to(ctx, event.target) : null;

    case "DISMISS_ERROR":
      return s === "error" ? to(ctx, restingState(ctx)) : null;
  }
}

/** Human-readable labels shown in the UI (kept here so tests can assert them). */
export const STATE_LABELS: Record<SessionState, string> = {
  idle: "Ready",
  listening: "Listening…",
  processing: "Thinking…",
  generating: "Preparing response…",
  speaking: "Speaking…",
  paused: "Paused",
  interrupted: "Listening to follow-up…",
  error: "Error",
};
