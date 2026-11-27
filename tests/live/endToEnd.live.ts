/**
 * Live end-to-end smoke test against the REAL providers (AssemblyAI, OpenAI,
 * ElevenLabs). Happy paths only; it spends a few cents per run.
 *
 *   npm run test:live
 *
 * It boots the real server and plays the part of the browser:
 *
 *   fixture WAV ──50 ms PCM frames──▶ server ──▶ AssemblyAI ──▶ OpenAI ──▶ ElevenLabs
 *        ▲                                                                   │
 *        └── fake player: reports started/ended for each mp3 segment ◀───────┘
 *
 * Each answer's audio and the transcript are saved under test-results/live/
 * so you can listen to what the app actually produced.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp, type App } from "../../server/app";
import { loadConfig } from "../../server/config";
import { createProviders } from "../../server/providers";
import {
  decodeSegmentFrame,
  type ConversationMessage,
  type SegmentHeader,
  type ServerMessage,
  type SessionState,
} from "../../shared/protocol";

const FRAME_BYTES = 1600; // 50 ms of 16 kHz mono PCM16, same as the browser's AudioWorklet
const FRAME_MS = 50;
const ANSWER_TIMEOUT_MS = 180_000; // reasoning models can think for a while before speaking
const FAKE_PLAY_MS = 30; // "play" each segment this long instead of its real duration
const SPOKEN_QUESTION = "How do ocean tides work?"; // what tests/live/fixtures/question.wav says
const TYPED_FOLLOW_UP = "Give me one concrete example of that, in two sentences.";
const OUT_DIR = join("test-results", "live", new Date().toISOString().replace(/[:.]/g, "-"));

process.loadEnvFile?.(".env");

/** Plays the browser: holds a socket, streams mic audio, and fake-plays received segments. */
class FakeBrowser {
  readonly states: SessionState[] = [];
  readonly messages = new Map<string, ConversationMessage>();
  readonly segments: { header: SegmentHeader; audio: Uint8Array }[] = [];
  readonly errors: string[] = [];
  hasSession = false;
  private queue: SegmentHeader[] = [];
  private playing = false;
  private mic?: NodeJS.Timeout;
  private ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (data, isBinary) => {
      if (isBinary) return this.onSegment(data as Buffer);
      const msg = JSON.parse(data.toString()) as ServerMessage;
      if (msg.type === "session") this.hasSession = true;
      if (msg.type === "state") this.states.push(msg.state);
      if (msg.type === "message") this.messages.set(msg.message.id, msg.message);
      if (msg.type === "error") this.errors.push(`${msg.error.code}: ${msg.error.message}`);
    });
  }

  opened() {
    return new Promise<void>((r) => this.ws.once("open", () => r()));
  }

  send(msg: object) {
    this.ws.send(JSON.stringify(msg));
  }

  /** Like a real mic: a continuous stream of silence frames, with speech spliced in on demand. */
  startMic() {
    this.mic = setInterval(() => this.ws.send(Buffer.alloc(FRAME_BYTES)), FRAME_MS);
  }

  async speak(pcm: Buffer) {
    clearInterval(this.mic);
    for (let i = 0; i < pcm.length; i += FRAME_BYTES) {
      this.ws.send(pcm.subarray(i, i + FRAME_BYTES));
      await sleep(FRAME_MS);
    }
    this.startMic();
  }

  assistantMessages() {
    return [...this.messages.values()].filter((m) => m.role === "assistant");
  }
  userMessages() {
    return [...this.messages.values()].filter((m) => m.role === "user");
  }

  close() {
    clearInterval(this.mic);
    this.ws.close();
  }

  private onSegment(buf: Buffer) {
    const seg = decodeSegmentFrame(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
    this.segments.push(seg);
    this.queue.push(seg.header);
    void this.playNext();
  }

  /** Report each segment as started then ended, one at a time, so server backpressure releases the next. */
  private async playNext() {
    if (this.playing) return;
    const h = this.queue.shift();
    if (!h) return;
    this.playing = true;
    const durationMs = h.durationMs ?? 1000;
    const base = { type: "playback", epoch: h.epoch, segmentId: h.segmentId };
    this.send({ ...base, event: "started", offsetMs: 0, durationMs });
    await sleep(FAKE_PLAY_MS);
    this.send({ ...base, event: "ended", durationMs });
    this.playing = false;
    void this.playNext();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, label: string, browser: FakeBrowser, timeoutMs = ANSWER_TIMEOUT_MS) {
  const start = Date.now();
  while (!cond()) {
    // Any error from the server ends the happy path; fail with its message instead of timing out.
    if (browser.errors.length) throw new Error(`Server error while waiting for ${label}: ${browser.errors.join("; ")}`);
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label} (states: ${browser.states.join(" → ")})`);
    await sleep(50);
  }
}

/** Strip the WAV header: PCM samples start after the "data" chunk id and its 4-byte length. */
function wavToPcm(path: string): Buffer {
  const wav = readFileSync(path);
  return wav.subarray(wav.indexOf("data") + 8);
}

describe("live end-to-end (real providers)", () => {
  let app: App;
  let browser: FakeBrowser;

  beforeAll(async () => {
    const config = { ...loadConfig(), mock: false, requireHttps: false, port: 0 };
    app = createApp({ config, providers: createProviders(config) });
    await new Promise<void>((r) => app.server.listen(0, r));
    const port = (app.server.address() as { port: number }).port;
    browser = new FakeBrowser(`ws://localhost:${port}/ws`);
    await browser.opened();
    mkdirSync(OUT_DIR, { recursive: true });
  });

  afterAll(async () => {
    browser?.close();
    await app?.close();
    if (!browser) return;
    // Save what the app produced so a human can listen to it.
    const transcript = [...browser.messages.values()].map((m) => `**${m.role}** (${m.status}): ${m.text}`).join("\n\n");
    writeFileSync(join(OUT_DIR, "transcript.md"), transcript + "\n");
    const byResponse = new Map<string, Uint8Array[]>();
    for (const s of browser.segments) byResponse.set(s.header.responseId, [...(byResponse.get(s.header.responseId) ?? []), s.audio]);
    [...byResponse.values()].forEach((parts, i) => writeFileSync(join(OUT_DIR, `answer-${i + 1}.mp3`), Buffer.concat(parts)));
    console.log(`\nLive test output (transcript + audio): ${OUT_DIR}`);
  });

  it("answers a spoken question with spoken audio", { timeout: ANSWER_TIMEOUT_MS + 30_000 }, async () => {
    browser.send({ type: "hello", settings: { depth: "brief" } });
    await waitFor(() => browser.hasSession, "session", browser, 10_000);

    browser.send({ type: "start_listening" });
    await waitFor(() => browser.states.includes("listening"), "listening", browser, 15_000);
    browser.startMic();
    await sleep(500); // a little leading silence, like a person taking a breath
    await browser.speak(wavToPcm("tests/live/fixtures/question.wav"));

    // STT → user message with the recognised question.
    await waitFor(() => browser.userMessages().length === 1, "transcribed question", browser, 20_000);
    const question = browser.userMessages()[0].text;
    console.log(`Heard: "${question}" (said: "${SPOKEN_QUESTION}")`);
    expect(question.toLowerCase()).toContain("tide");

    // LLM → TTS → fake playback until the answer is fully heard.
    await waitFor(() => browser.assistantMessages()[0]?.status === "complete", "complete spoken answer", browser);
    const answer = browser.assistantMessages()[0];
    console.log(`Answer (${answer.text.length} chars, ${browser.segments.length} audio segments): ${answer.text.slice(0, 200)}…`);
    expect(answer.text.length).toBeGreaterThan(100);
    expect(browser.segments.length).toBeGreaterThan(0);
    expect(browser.segments.every((s) => s.header.mimeType === "audio/mpeg" && s.audio.length > 1000)).toBe(true);
    expect(browser.states).toEqual(expect.arrayContaining(["processing", "speaking"]));
    await waitFor(() => browser.states.at(-1) === "listening", "back to listening", browser, 10_000);
  });

  it("answers a typed follow-up using the conversation so far", { timeout: ANSWER_TIMEOUT_MS + 30_000 }, async () => {
    const segmentsBefore = browser.segments.length;
    browser.send({ type: "text_input", text: TYPED_FOLLOW_UP });

    await waitFor(() => browser.assistantMessages()[1]?.status === "complete", "complete follow-up answer", browser);
    const followUp = browser.assistantMessages()[1];
    console.log(`Follow-up: ${followUp.text}`);
    expect(browser.segments.length).toBeGreaterThan(segmentsBefore);
    // "That" only makes sense with context; a contextual answer stays on tides.
    expect(followUp.text.toLowerCase()).toMatch(/tide|moon|ocean|sea|water/);
  });
});
