import { describe, expect, it } from "vitest";
import { CLARIFICATION_NOTE, CONTINUATION_NOTE } from "../server/conversation/prompts";
import type { ConversationMessage } from "../shared/protocol";
import { HeuristicClassifier } from "../server/providers/openai";
import type { ClassifyRequest } from "../server/providers/types";
import { createHarness, tick, waitFor, type Harness } from "./helpers";

const ANSWER = [
  "The Roman Republic did not fall in a single moment. ",
  "Its collapse unfolded over roughly a century of escalating crises. ",
  "Land inequality pushed many small farmers off their holdings. ",
  "Generals built armies loyal to themselves rather than to the state. ",
  "Eventually civil war made one-man rule seem like the only way out. ",
];

function messages(h: Harness): ConversationMessage[] {
  return h.session.messages;
}

async function startMic(h: Harness) {
  await h.session.handleMessage({ type: "start_listening" });
  expect(h.session.state).toBe("listening");
}

/** Ask a question and wait until the first audio segment is playable. */
async function askAndWaitForAudio(h: Harness, q = "Why did the Roman Republic collapse?") {
  h.stt.say(q);
  await waitFor(() => h.client.playable().length > 0, 2000, "first audio");
}

describe("session pipeline (mocked providers)", () => {
  it("runs a full voice turn: STT → LLM → TTS → playback → listening", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);

    expect(h.client.states).toContain("processing");
    expect(h.client.states).toContain("generating");
    await h.playAll();
    await waitFor(() => h.session.state === "listening", 2000, "listening");
    await h.playAll();
    await waitFor(() => messages(h)[1]?.status === "complete", 2000, "complete");

    expect(h.client.states).toContain("speaking");
    const [user, assistant] = messages(h);
    expect(user).toMatchObject({ role: "user", text: "Why did the Roman Republic collapse?" });
    expect(assistant.text).toBe(ANSWER.join(""));
    expect(assistant.heardText).toBe(ANSWER.join(""));
    // All TTS input is complete sentences.
    for (const r of h.tts.requests) expect(r.text).toMatch(/[.!?]$/);
    // Prompt uses the configured depth.
    expect(h.llm.requests[0].instructions).toMatch(/about 5 minutes/);
    expect(h.client.json.some((m) => m.type === "metrics")).toBe(true);
  });

  it("uses the selected depth in the model instructions", async () => {
    const h = await createHarness();
    await h.session.handleMessage({ type: "update_settings", settings: { depth: "brief" } });
    await h.session.handleMessage({ type: "text_input", text: "What is 2 + 2?" });
    await waitFor(() => h.llm.requests.length === 1);
    expect(h.llm.requests[0].instructions).toMatch(/about 30 seconds/);
  });

  it("applies backpressure: TTS does not run far ahead of playback", async () => {
    const h = await createHarness({ config: { audioBufferAheadMs: 4000 } });
    h.llm.queue({ deltas: [...ANSWER, ...ANSWER] });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => !h.session.active?.generating, 2000, "generation done");
    await tick(30);
    const total = h.session.active!.segments.length;
    const synthesizedBeforePlayback = h.tts.requests.length;
    expect(total).toBeGreaterThan(4);
    expect(synthesizedBeforePlayback).toBeLessThan(total);
    expect(h.session.active!.bufferedAheadMs()).toBeLessThan(4000 + 3500);

    await h.playAll();
    await waitFor(() => h.session.state === "listening", 3000, "finish");
    expect(h.tts.requests.length).toBe(total);
  });

  it("pauses by voice, preserves position, and resumes", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    const [first] = h.client.playable();
    await h.play(first);
    await waitFor(() => h.session.state === "speaking");

    h.stt.say("Hold on.");
    await waitFor(() => h.session.state === "paused", 1000, "paused");
    expect(h.client.held).toBe(true);
    expect(messages(h)[1].status).toBe("streaming");
    expect(h.session.active!.segments[0].status).toBe("played");

    h.stt.say("Okay, continue.");
    await waitFor(() => h.session.state === "speaking", 1000, "speaking again");
    expect(h.client.held).toBe(false);
    const resume = h.client.json.filter((m) => m.type === "playback_command").at(-1);
    expect(resume).toMatchObject({ command: "resume", fromSegmentStart: true });
    await h.playAll();
    await waitFor(() => h.session.state === "listening", 2000);
  });

  it("pauses and resumes with the buttons", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    await h.session.handleMessage({ type: "pause" });
    expect(h.session.state).toBe("paused");
    await h.session.handleMessage({ type: "resume" });
    expect(h.session.state).toBe("speaking");
    expect(h.client.json.filter((m) => m.type === "playback_command").at(-1)).toMatchObject({ command: "resume", fromSegmentStart: false });
  });

  it("handles a clarification: suspends the original, answers, waits, then resumes on 'continue'", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    const originalEpoch = h.client.epoch;
    const segs = h.client.playable();
    await h.play(segs[0]);
    // Second sentence is mid-play when the user interrupts.
    await waitFor(() => h.client.playable().length > 1);
    const interruptedSeg = h.client.playable()[1];
    await h.session.handleMessage({ type: "playback", event: "started", epoch: originalEpoch, segmentId: interruptedSeg.segmentId, offsetMs: 0, durationMs: 3000 });
    await h.session.handleMessage({ type: "playback", event: "progress", epoch: originalEpoch, segmentId: interruptedSeg.segmentId, offsetMs: 1500 });

    h.llm.queue({ deltas: ["Land inequality means a few families owned most farmland. ", "That pushed small farmers into the cities. "] });
    h.stt.say("Can you explain that last point in more detail?");
    await waitFor(() => h.llm.requests.length === 2, 1000, "clarification request");

    const original = messages(h)[1];
    expect(original.status).toBe("suspended");
    expect(h.session.suspended).toBeDefined();
    // Clarification context contains only what was heard of the original.
    const ctx = h.llm.requests[1];
    expect(ctx.instructions).toContain(CLARIFICATION_NOTE);
    const assistantTurn = ctx.input.find((t) => t.role === "assistant")!;
    expect(assistantTurn.content).toContain(ANSWER[0].trim());
    expect(assistantTurn.content).not.toContain("civil war");
    expect(ctx.input.at(-1)).toEqual({ role: "user", content: "Can you explain that last point in more detail?" });

    // Original audio is now stale and must not play.
    expect(h.client.epoch).toBeGreaterThan(originalEpoch);
    await waitFor(() => h.client.playable().length > 0);
    expect(h.client.playable().every((s) => s.responseId !== original.responseId)).toBe(true);

    await h.playAll();
    await waitFor(() => h.session.state === "listening", 2000, "clarification finished");
    await h.playAll();
    await waitFor(() => messages(h)[3]?.status === "complete", 2000);
    // Does not auto-resume the original.
    await tick(30);
    expect(h.session.state).toBe("listening");
    expect(h.client.json.filter((m) => m.type === "state").at(-1)).toMatchObject({ hasSuspended: true });

    // Background generation of the original completed meanwhile (kept off-screen until resumed so it
    // doesn't push the clarification down the transcript).
    expect(h.session.suspended?.text).toBe(ANSWER.join(""));

    h.stt.say("Continue.");
    await waitFor(() => h.client.playable().length > 0 && h.client.playable()[0].responseId === original.responseId, 1000, "original resumes");
    expect(original.text).toBe(ANSWER.join(""));
    // Resumes at the sentence that was interrupted, from its start.
    expect(h.client.playable()[0]).toMatchObject({ segmentId: interruptedSeg.segmentId, startOffsetMs: 0 });
    expect(h.session.suspended).toBeUndefined();
    await h.playAll();
    await waitFor(() => original.status === "complete", 2000, "original complete");
    expect(h.session.state).toBe("listening");
  });

  it("a second clarification replaces the first and keeps the original on hold", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.llm.queue({ deltas: ANSWER, delayMs: 5 });
    h.stt.say("What do you mean by land inequality?");
    await waitFor(() => h.client.playable().length > 0 && h.llm.requests.length === 2);
    await h.play(h.client.playable()[0]);

    h.stt.say("And why did that matter for the army?");
    await waitFor(() => h.llm.requests.length === 3, 1000, "second clarification");
    const assistants = messages(h).filter((m) => m.role === "assistant");
    expect(assistants[0].status).toBe("suspended");
    expect(assistants[1].status).toBe("interrupted");
    expect(h.session.suspended?.assistantMessageId).toBe(assistants[0].id);
  });

  it("abandons the answer when the user changes topic", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.llm.queue({ deltas: ["Volcanoes form where magma reaches the surface of the crust. "] });
    h.stt.say("Actually, let's talk about something else. How do volcanoes form?");
    await waitFor(() => h.llm.requests.length === 2);
    expect(messages(h)[1].status).toBe("interrupted");
    expect(h.session.suspended).toBeUndefined();
    expect(h.llm.requests[1].instructions).not.toContain(CLARIFICATION_NOTE);
  });

  it("does not play stale audio when the user interrupts during generation", async () => {
    const h = await createHarness();
    h.tts.delayMs = 30;
    h.llm.queue({ deltas: ANSWER, delayMs: 20 });
    await startMic(h);
    h.stt.say("Tell me about Rome");
    await waitFor(() => h.session.state === "generating", 1000);
    const oldEpoch = h.client.epoch;
    const firstRequest = h.llm.requests[0];

    h.llm.queue({ deltas: ["Here is the combined answer for the complete question. "] });
    h.stt.say("specifically the late republic.");
    await waitFor(() => h.llm.requests.length === 2, 1000);
    expect(firstRequest.signal.aborted).toBe(true);
    // The question was merged rather than treated as a follow-up.
    expect(messages(h).filter((m) => m.role === "user")).toHaveLength(1);
    expect(messages(h)[0].text).toBe("Tell me about Rome specifically the late republic.");

    await tick(150);
    expect(h.client.epoch).toBeGreaterThan(oldEpoch);
    const playable = h.client.playable();
    expect(playable.length).toBeGreaterThan(0);
    expect(playable.every((s) => s.text.startsWith("Here is the combined answer"))).toBe(true);
    // Stale reports from the old epoch are ignored.
    const stale = h.client.segments.find((s) => s.epoch === oldEpoch);
    if (stale) {
      await h.session.handleMessage({ type: "playback", event: "ended", epoch: oldEpoch, segmentId: stale.segmentId });
    }
    expect(h.session.active?.segments.every((s) => s.status !== "played")).toBe(true);
  });

  it("ignores backchannels and speaker echo during playback", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    await waitFor(() => h.session.state === "speaking");

    h.stt.say("mm-hmm");
    await tick(10);
    expect(h.session.state).toBe("speaking");

    // The assistant's own sentence picked up by the mic.
    await waitFor(() => h.client.playable().length > 1);
    const second = h.client.playable()[1];
    await h.session.handleMessage({ type: "playback", event: "started", epoch: second.epoch, segmentId: second.segmentId, offsetMs: 0 });
    h.stt.events!.onPartial(second.text.split(" ").slice(0, 6).join(" "));
    await tick(10);
    expect(h.session.state).toBe("speaking");
    expect(h.client.held).toBe(false);
  });

  it("only treats words already spoken as echo, and never filters commands or paused speech", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "generation");
    await h.play(h.client.playable()[0]);

    // A question reusing the words of a sentence that hasn't played yet is the listener, not echo.
    const upcoming = h.session.active!.segments[2].text.split(" ").slice(0, 6).join(" ");
    h.stt.events!.onPartial(upcoming);
    expect(h.session.state).toBe("interrupted");
    h.stt.events!.onEndOfTurn();
    expect(h.session.state).toBe("speaking");

    // "Hold on" pauses even when the answer itself just said those words.
    const run = h.session.active!;
    run.segments[0].text = "Hold on, the story is longer than it seems.";
    h.stt.say("Hold on.");
    await waitFor(() => h.session.state === "paused", 1000, "paused by command");

    // While paused nothing is playing, so repeating the answer's words is a real follow-up.
    h.llm.queue({ deltas: ["That means the change was gradual. "] });
    h.stt.say(ANSWER[0]);
    await waitFor(() => h.llm.requests.length === 2, 1000, "follow-up request");
  });

  it("resumes playback when a suspected interruption turns out to be nothing", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.stt.events!.onPartial("so I was thinking");
    expect(h.session.state).toBe("interrupted");
    expect(h.client.held).toBe(true);
    h.stt.events!.onEndOfTurn(); // no final transcript
    expect(h.session.state).toBe("speaking");
    expect(h.client.held).toBe(false);
  });

  it("freezes visible assistant text during an interruption and flushes it if ignored", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER, delayMs: 40 });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    // Begin interrupting while the LLM is still streaming later sentences.
    h.stt.events!.onPartial("Wait, what does that mean");
    expect(h.session.state).toBe("interrupted");
    const frozenText = messages(h)[1].text;

    // Wait long enough for the remaining LLM deltas to finish in the background.
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "background generation");
    await tick(160);
    // Visible transcript stays frozen while the user is dictating.
    expect(messages(h)[1].text).toBe(frozenText);

    // If the interruption turns out to be nothing, the buffered text flushes cleanly.
    h.stt.events!.onEndOfTurn();
    expect(h.session.state).toBe("speaking");
    expect(messages(h)[1].text).toBe(ANSWER.join(""));
  });

  it("keeps stopped answer text frozen when an interruption redirects to a new topic", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER, delayMs: 40 });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.stt.events!.onPartial("Actually let's change the topic");
    expect(h.session.state).toBe("interrupted");
    const frozenText = messages(h)[1].text;

    await waitFor(() => h.session.active?.generationComplete === true, 2000, "background generation");
    h.llm.queue({ deltas: ["Volcanoes form where magma reaches the surface. "] });
    h.stt.events!.onFinal("Actually let's change the topic to volcanoes.");
    h.stt.events!.onEndOfTurn();
    await waitFor(() => h.llm.requests.length === 2, 1000, "redirect request");

    expect(messages(h)[1].status).toBe("interrupted");
    expect(messages(h)[1].text).toBe(frozenText);
  });

  it("keeps completed content and retries by continuing after an LLM failure", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER, failAfter: 2 });
    await startMic(h);
    h.stt.say("Why did the Roman Republic collapse?");
    await waitFor(() => h.session.state === "error", 1000, "error");

    const err = h.client.errors().at(-1);
    expect(err).toMatchObject({ error: { code: "llm_failed", retryable: true } });
    expect(messages(h)[1].text).toBe(ANSWER[0] + ANSWER[1]);
    expect(messages(h)[1].status).toBe("failed");
    expect(h.client.held).toBe(true);

    h.llm.queue({ deltas: ["Generals built armies loyal to themselves. "] });
    await h.session.handleMessage({ type: "retry" });
    await waitFor(() => h.llm.requests.length === 2);
    const retryReq = h.llm.requests[1];
    expect(retryReq.instructions).toContain(CONTINUATION_NOTE);
    expect(retryReq.input.at(-1)).toEqual({ role: "assistant", content: ANSWER[0] + ANSWER[1] });
    await h.playAll();
    await waitFor(() => h.session.state === "listening", 2000);
    await h.playAll();
    await waitFor(() => messages(h)[1].status === "complete", 2000);
    expect(messages(h)[1].text).toContain("Generals built armies loyal to themselves.");
  });

  it("recovers from a TTS failure with retry", async () => {
    const h = await createHarness();
    h.tts.failNext = 1;
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    h.stt.say("Question?");
    await waitFor(() => h.session.state === "error", 1000);
    expect(h.client.errors().at(-1)).toMatchObject({ error: { code: "tts_failed" } });
    await h.session.handleMessage({ type: "retry" });
    await waitFor(() => h.client.playable().length > 0, 1000);
    await h.playAll();
    await waitFor(() => h.session.state === "listening", 2000);
  });

  it("reports STT connection failures with a retry action", async () => {
    const h = await createHarness();
    h.stt.failOpen = true;
    await h.session.handleMessage({ type: "start_listening" });
    expect(h.session.state).toBe("error");
    expect(h.client.errors().at(-1)).toMatchObject({ error: { code: "stt_failed", retryable: true } });
    h.stt.failOpen = false;
    await h.session.handleMessage({ type: "retry" });
    expect(h.session.state).toBe("listening");
  });

  it("never speaks on its own while idle", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ["Short answer here, complete and done. "] });
    await startMic(h);
    h.stt.say("Quick question?");
    await waitFor(() => h.client.playable().length > 0);
    await h.playAll();
    await waitFor(() => h.session.state === "listening");
    const requests = h.llm.requests.length;
    const segments = h.client.segments.length;
    // Silence and background noise while listening.
    h.stt.events!.onEndOfTurn();
    h.stt.say("uh");
    await tick(100);
    expect(h.llm.requests.length).toBe(requests);
    expect(h.client.segments.length).toBe(segments);
    expect(h.session.state).toBe("listening");
  });

  it("stop abandons the answer and any answer on hold", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    await h.session.handleMessage({ type: "stop" });
    expect(h.session.state).toBe("listening");
    expect(h.session.active).toBeUndefined();
    expect(messages(h)[1].status).toBe("interrupted");
    expect(messages(h)[1].heardText).toBe(h.client.playable()[0]?.text ?? h.client.segments[0].text);
    expect(messages(h)[1].text.length).toBeGreaterThan(messages(h)[1].heardText!.length);
  });

  it("turning the mic off ('End live') keeps the answer playing", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    await h.session.handleMessage({ type: "end_session" });
    expect(h.session.active).toBeDefined();
    expect(messages(h)[1].status).toBe("streaming");
    expect(h.session.state).toBe("speaking");
    await h.playAll();
    expect(messages(h)[1].status).toBe("complete");
    expect(h.session.state).toBe("idle"); // rests in idle, not listening
  });

  it("Resume on a stopped answer continues from the sentence where listening stopped", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "generation");
    const sentences = h.session.active!.segments.map((s) => s.text);
    await h.play(h.client.playable()[0]);
    await h.session.handleMessage({ type: "stop" });
    expect(messages(h)[1].status).toBe("interrupted");

    await h.session.handleMessage({ type: "play_from", messageId: messages(h)[1].id });
    await waitFor(() => h.client.playable().length > 0, 2000, "resumed audio");
    expect(h.client.playable()[0].text).toBe(sentences[1]);
    expect(messages(h)[1].status).toBe("streaming");
    await h.playAll();
    expect(messages(h)[1].status).toBe("complete");
    expect(h.session.state).toBe("listening");
  });

  it("tapping a sentence plays from there, in the current answer or an older one", async () => {
    const h = await createHarness();
    const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "generation");
    const sentences = h.session.active!.segments.map((s) => s.text);
    const startOf = (i: number) => sentences.slice(0, i).reduce((n, s) => n + words(s), 0);

    // Jump ahead within the answer that's playing.
    await h.play(h.client.playable()[0]);
    const first = messages(h)[1];
    await h.session.handleMessage({ type: "play_from", messageId: first.id, wordIndex: startOf(3) + 1 });
    await waitFor(() => h.client.playable().length > 0, 2000, "audio after jump");
    expect(h.client.playable()[0].text).toBe(sentences[3]);
    await h.playAll();
    expect(first.status).toBe("complete");

    // Ask something else, then go back and replay the first answer from its second sentence.
    h.llm.queue({ deltas: ["Tides come from the Moon. ", "They rise twice a day. "] });
    h.stt.say("How do tides work?");
    await waitFor(() => h.client.playable().length > 0, 2000, "second answer audio");
    await h.playAll();
    const ttsBefore = h.tts.requests.length;
    await h.session.handleMessage({ type: "play_from", messageId: first.id, wordIndex: startOf(1) });
    await waitFor(() => h.client.playable().length > 0, 2000, "replayed audio");
    expect(h.client.playable()[0].text).toBe(sentences[1]);
    expect(first.status).toBe("streaming");
    await h.playAll();
    expect(first.status).toBe("complete");
    // Only the replayed sentences were synthesized again, not the skipped first one.
    expect(h.tts.requests.slice(ttsBefore).map((r) => r.text)).toEqual(sentences.slice(1));
  });

  it("switching the voice mid-answer re-speaks the current sentence in the new voice", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "generation");
    const sentences = h.session.active!.segments.map((s) => s.text);
    await h.play(h.client.playable()[0]);
    const epochBefore = h.client.epoch;

    await h.session.handleMessage({ type: "update_settings", settings: { voiceId: "new-voice" } });
    expect(h.client.epoch).toBeGreaterThan(epochBefore); // queued old-voice audio is dropped
    await waitFor(() => h.client.playable().length > 0, 2000, "new-voice audio");
    expect(h.client.playable()[0].text).toBe(sentences[1]);
    expect(h.tts.requests.find((r) => r.text === sentences[1] && r.voiceId === "new-voice")).toBeDefined();
  });

  it("on reconnect with the same epoch, resends only segments the client never received", async () => {
    const h = await createHarness({ config: { audioBufferAheadMs: 30000 } });
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.client.playable().length >= 3, 1000);
    const got = h.client.playable();
    h.session.detach(h.client);

    const { FakeClient } = await import("./helpers");
    const client2 = new FakeClient();
    client2.epoch = h.client.epoch;
    h.session.attach(client2, {
      type: "hello",
      sessionId: h.session.id,
      playbackEpoch: h.client.epoch,
      receivedSegmentIds: [got[0].segmentId],
    });
    const resent = client2.segments.map((s) => s.segmentId);
    expect(resent).not.toContain(got[0].segmentId);
    expect(resent).toContain(got[1].segmentId);
  });

  it("after a page reload (unknown epoch) it holds playback at the confirmed position", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    h.session.detach(h.client);
    const { FakeClient } = await import("./helpers");
    const client2 = new FakeClient();
    h.session.attach(client2, { type: "hello", sessionId: h.session.id });
    expect(h.session.state).toBe("paused");
    expect(client2.held).toBe(true);
    const snapshot = client2.json.find((m) => m.type === "session");
    expect(snapshot && "session" in snapshot && snapshot.session.messages).toHaveLength(2);
    await waitFor(() => client2.playable().length > 0);
    expect(client2.playable()[0].segmentId).toBe(h.session.active!.segments[1].id);
  });

  it("enables web search by default, reports searching activity, attaches sources, and strips citations from TTS", async () => {
    const h = await createHarness();
    h.llm.queue({
      search: true,
      sources: [{ url: "https://www.nature.com/articles/example?utm_source=openai", title: "Nature News" }],
      deltas: [
        "Mathematicians announced a major breakthrough recently ([nature.com](https://www.nature.com/articles/example?utm_source=openai)). ",
        "The proof is currently undergoing peer review. ",
      ],
    });
    await h.session.handleMessage({ type: "text_input", text: "Was it recently solved?" });
    await waitFor(() => h.client.playable().length > 0, 2000, "audio ready");
    await h.playAll();
    await waitFor(() => messages(h)[1]?.status === "complete", 2000, "complete");

    expect(h.llm.requests[0].webSearch).toBe(true);
    expect(h.llm.requests[0].instructions).toContain("web search available");
    const stateEvents = h.client.json.filter((m) => m.type === "state");
    expect(stateEvents.some((m) => "activity" in m && m.activity === "searching")).toBe(true);
    expect(stateEvents.at(-1)).toMatchObject({ activity: null });
    expect(messages(h)[1].sources).toEqual([{ url: "https://www.nature.com/articles/example", title: "Nature News" }]);
    // Spoken TTS text must not include markdown URLs or domain citations.
    for (const r of h.tts.requests) expect(r.text).not.toMatch(/nature\.com|https?:\/\//);

    // Turning web search off in settings disables it on the next turn.
    await h.session.handleMessage({ type: "update_settings", settings: { webSearch: false } });
    await h.session.handleMessage({ type: "text_input", text: "Follow-up without search" });
    await waitFor(() => h.llm.requests.length === 2, 1000);
    expect(h.llm.requests[1].webSearch).toBe(false);
    expect(h.llm.requests[1].instructions).not.toContain("web search available");
  });

  it("accepts playback speeds up to 3x and scales TTS lookahead buffer accordingly", async () => {
    const h = await createHarness({ config: { audioBufferAheadMs: 4000 } });
    await h.session.handleMessage({ type: "update_settings", settings: { playbackSpeed: 2.5 } });
    expect(h.session.settings.playbackSpeed).toBe(2.5);
    await h.session.handleMessage({ type: "update_settings", settings: { playbackSpeed: 3 } });
    expect(h.session.settings.playbackSpeed).toBe(3);

    h.llm.queue({ deltas: [...ANSWER, ...ANSWER] });
    await h.session.handleMessage({ type: "text_input", text: "Explain fast" });
    await waitFor(() => !h.session.active?.generating, 2000, "generation done");
    await tick(30);
    // At 3x speed, target buffer is 12,000 ms (3 * 4,000 ms) so TTS stays ahead of faster playback.
    expect(h.session.active!.bufferedAheadMs()).toBeGreaterThanOrEqual(12000);
  });

  it("never merges speech into an old question while replaying its answer from the first sentence", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.playAll();
    await waitFor(() => messages(h)[1].status === "complete", 2000, "first answer");
    const [question, answer] = messages(h);

    // Tap sentence 1 and speak during the TTS lead-in, before any audio has started.
    await h.session.handleMessage({ type: "play_from", messageId: answer.id, wordIndex: 0 });
    h.llm.queue({ deltas: ["Greece fell for different reasons. "] });
    await h.session.handleMessage({ type: "text_input", text: "And what about ancient Greece?" });
    await waitFor(() => h.llm.requests.length === 2, 1000, "follow-up request");

    expect(question.text).toBe("Why did the Roman Republic collapse?");
    expect(messages(h).some((m) => m.id === answer.id)).toBe(true);
  });

  it("a late classifier result can't undo Stop", async () => {
    const slow = { classify: async (req: ClassifyRequest) => (await tick(60), new HeuristicClassifier().classify(req)) };
    const h = await createHarness({ classifier: slow });
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.stt.say("Let's talk about volcanoes instead.");
    await h.session.handleMessage({ type: "stop" });
    await tick(120);
    expect(h.llm.requests.length).toBe(1);
    expect(h.session.active).toBeUndefined();
    expect(h.session.state).toBe("listening");
  });

  it("tapping an on-hold answer whose generation failed restarts generation", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER, delayMs: 40, failAfter: 3 });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);
    h.llm.queue({ deltas: ["Land inequality means a few families owned most farmland. "] });
    h.stt.say("Can you explain that in more detail?");
    await waitFor(() => h.llm.requests.length === 2, 1000, "clarification request");
    const original = messages(h)[1];
    await waitFor(() => !!h.session.suspended?.generationError, 2000, "original fails on hold");

    h.llm.queue({ deltas: ["Eventually civil war made one-man rule seem like the only way out. "] });
    await h.session.handleMessage({ type: "play_from", messageId: original.id });
    await waitFor(() => h.llm.requests.length === 3, 1000, "continuation request");
    expect(h.llm.requests[2].instructions).toContain(CONTINUATION_NOTE);
    await h.playAll();
    await waitFor(() => original.status === "complete", 2000, "original completes");
    expect(original.text).toContain("one-man rule");
  });

  it("End live after a speech-recognition failure leaves the answer paused, not stranded", async () => {
    const h = await createHarness();
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    h.stt.failOpen = true;
    h.stt.events!.onError(new Error("socket closed"));
    await waitFor(() => h.session.state === "error", 1000, "stt error");
    await h.session.handleMessage({ type: "end_session" });
    expect(h.session.state).toBe("paused");
    expect(h.session.active).toBeDefined();

    await h.session.handleMessage({ type: "resume" });
    expect(h.session.state).toBe("speaking");
    await h.playAll();
    expect(messages(h)[1].status).toBe("complete");
  });

  it("classifies follow-ups against the finished clarification, not the on-hold answer's question", async () => {
    const seen: ClassifyRequest[] = [];
    const recording = { classify: async (req: ClassifyRequest) => (seen.push(req), new HeuristicClassifier().classify(req)) };
    const h = await createHarness({ classifier: recording });
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await h.play(h.client.playable()[0]);

    const clarification = "Land inequality means a few families owned most farmland. ";
    h.llm.queue({ deltas: [clarification] });
    h.stt.say("Can you explain that in more detail?");
    await waitFor(() => h.llm.requests.length === 2, 1000, "clarification request");
    await waitFor(() => h.client.playable().length > 0, 1000, "clarification audio");
    await h.playAll();
    await waitFor(() => h.session.state === "listening" && !!h.session.suspended, 1000, "clarification done");

    h.stt.say("Why did they own so much of it?");
    await waitFor(() => seen.length === 2, 1000, "second classification");
    expect(seen[1]).toMatchObject({
      originalQuestion: "Can you explain that in more detail?",
      recentlyHeard: clarification,
      hasSuspended: true,
    });
  });

  it("tells the model only what was really heard after skipping ahead or failed audio", async () => {
    const h = await createHarness();
    const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
    h.llm.queue({ deltas: ANSWER });
    await startMic(h);
    await askAndWaitForAudio(h);
    await waitFor(() => h.session.active?.generationComplete === true, 2000, "generation");
    const s = h.session.active!.segments.map((x) => x.text);
    const answer = messages(h)[1];

    // Hear the first segment, jump to the third, hear it, then the last fails to decode.
    expect(s).toHaveLength(4);
    await h.play(h.client.playable()[0]);
    const startOfThird = s.slice(0, 2).reduce((n, t) => n + words(t), 0);
    await h.session.handleMessage({ type: "play_from", messageId: answer.id, wordIndex: startOfThird });
    await waitFor(() => h.client.playable().length > 0, 2000, "audio after jump");
    await h.play(h.client.playable()[0]);
    await waitFor(() => h.client.playable().length > 1, 2000, "last segment audio");
    const last = h.client.playable()[1];
    await h.session.handleMessage({ type: "playback", event: "error", epoch: last.epoch, segmentId: last.segmentId, message: "decode" });
    await waitFor(() => answer.status === "complete", 1000, "complete");

    expect(answer.heardContent).toBe(`${s[0]} … ${s[2]}`);
    h.llm.queue({ deltas: ["Sure. "] });
    await h.session.handleMessage({ type: "text_input", text: "What happened next?" });
    await waitFor(() => h.llm.requests.length === 2, 1000, "next request");
    expect(h.llm.requests[1].input[1]).toEqual({ role: "assistant", content: `${s[0]} … ${s[2]}` });
  });
});
