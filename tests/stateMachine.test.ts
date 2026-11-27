import { describe, expect, it } from "vitest";
import { transition, type MachineContext, type MachineEvent } from "../server/conversation/stateMachine";

function run(start: MachineContext, ...events: MachineEvent[]): MachineContext {
  return events.reduce((ctx, e) => transition(ctx, e).ctx, start);
}

const idle: MachineContext = { state: "idle", micActive: false };
const listening: MachineContext = { state: "listening", micActive: true };

describe("conversation state machine", () => {
  it("starts listening when the mic turns on", () => {
    expect(run(idle, { type: "MIC_ON" })).toMatchObject({ state: "listening", micActive: true });
  });

  it("follows the happy path of a full turn", () => {
    const ctx = run(
      listening,
      { type: "TURN_SUBMITTED" },
      { type: "TEXT_STARTED" },
      { type: "AUDIO_STARTED" },
      { type: "RESPONSE_FINISHED" },
    );
    expect(ctx.state).toBe("listening");
  });

  it("records intermediate states in order", () => {
    const states: string[] = [];
    let ctx = listening;
    for (const e of [{ type: "TURN_SUBMITTED" }, { type: "TEXT_STARTED" }, { type: "AUDIO_STARTED" }] as MachineEvent[]) {
      ctx = transition(ctx, e).ctx;
      states.push(ctx.state);
    }
    expect(states).toEqual(["processing", "generating", "speaking"]);
  });

  it("rests in idle (not listening) when the mic is off", () => {
    const ctx = run(idle, { type: "TURN_SUBMITTED" }, { type: "TEXT_STARTED" }, { type: "RESPONSE_FINISHED" });
    expect(ctx.state).toBe("idle");
  });

  it("ignores out-of-order events", () => {
    const r = transition(listening, { type: "AUDIO_STARTED" });
    expect(r.changed).toBe(false);
    expect(r.ctx.state).toBe("listening");
    expect(transition(listening, { type: "TEXT_STARTED" }).changed).toBe(false);
    expect(transition({ state: "speaking", micActive: true }, { type: "TEXT_STARTED" }).changed).toBe(false);
  });

  it("enters interrupted on speech and returns to the previous state if ignored", () => {
    const speaking: MachineContext = { state: "speaking", micActive: true };
    const interrupted = run(speaking, { type: "SPEECH_DETECTED" });
    expect(interrupted).toMatchObject({ state: "interrupted", beforeInterrupt: "speaking" });
    expect(run(interrupted, { type: "INTERRUPTION_IGNORED" }).state).toBe("speaking");
  });

  it("does not treat speech while listening as an interruption", () => {
    expect(transition(listening, { type: "SPEECH_DETECTED" }).changed).toBe(false);
  });

  it("can interrupt during processing and generation", () => {
    for (const state of ["processing", "generating", "paused"] as const) {
      expect(run({ state, micActive: true }, { type: "SPEECH_DETECTED" }).state).toBe("interrupted");
    }
  });

  it("pauses and resumes", () => {
    const paused = run({ state: "speaking", micActive: true }, { type: "PAUSE" });
    expect(paused.state).toBe("paused");
    expect(run(paused, { type: "RESUME", target: "speaking" }).state).toBe("speaking");
    expect(run(paused, { type: "RESUME", target: "generating" }).state).toBe("generating");
  });

  it("does not pause when nothing is in progress", () => {
    expect(transition(listening, { type: "PAUSE" }).changed).toBe(false);
  });

  it("stops back to the resting state", () => {
    for (const state of ["processing", "generating", "speaking", "paused", "interrupted"] as const) {
      expect(run({ state, micActive: true }, { type: "STOP" }).state).toBe("listening");
      expect(run({ state, micActive: false }, { type: "STOP" }).state).toBe("idle");
    }
  });

  it("handles failure and retry", () => {
    const failed = run({ state: "generating", micActive: true }, { type: "FAIL" });
    expect(failed.state).toBe("error");
    expect(transition(failed, { type: "TEXT_STARTED" }).changed).toBe(false);
    expect(transition(failed, { type: "RESUME", target: "speaking" }).changed).toBe(false);
    expect(run(failed, { type: "RETRY", target: "generating" }).state).toBe("generating");
    expect(run(failed, { type: "DISMISS_ERROR" }).state).toBe("listening");
  });

  it("MIC_OFF stops listening but lets an answer in progress carry on", () => {
    expect(run({ state: "listening", micActive: true }, { type: "MIC_OFF" })).toMatchObject({ state: "idle", micActive: false });
    for (const state of ["processing", "generating", "speaking", "paused", "error"] as const) {
      expect(run({ state, micActive: true }, { type: "MIC_OFF" })).toMatchObject({ state, micActive: false });
    }
    // When the answer then finishes, it rests in idle rather than listening.
    expect(run({ state: "speaking", micActive: false }, { type: "RESPONSE_FINISHED" }).state).toBe("idle");
  });

  it("allows a new turn from a busy state (redirect / clarification)", () => {
    expect(run({ state: "interrupted", micActive: true, beforeInterrupt: "speaking" }, { type: "TURN_SUBMITTED" })).toEqual({
      state: "processing",
      micActive: true,
    });
  });
});
