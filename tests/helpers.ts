import type { ServerMessage } from "../shared/protocol";
import { decodeSegmentFrame, type SegmentHeader } from "../shared/protocol";
import type { AppConfig } from "../server/config";
import { loadConfig } from "../server/config";
import { Session, type Transport } from "../server/conversation/session";
import { GlobalUsage } from "../server/limits";
import { HeuristicClassifier } from "../server/providers/openai";
import type {
  IntentClassifier,
  LlmProvider,
  LlmRequest,
  Providers,
  SttEvents,
  SttProvider,
  SttStream,
  TtsProvider,
  TtsRequest,
  TtsResult,
} from "../server/providers/types";

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await tick(2);
  }
}

// ---------------------------------------------------------------------------
// Mock providers driven by tests

export class FakeStt implements SttProvider {
  readonly name = "fake";
  events?: SttEvents;
  opened = 0;
  audioBytes = 0;
  failOpen = false;
  async open(events: SttEvents): Promise<SttStream> {
    if (this.failOpen) throw new Error("stt down");
    this.events = events;
    this.opened++;
    return {
      sendAudio: (b) => (this.audioBytes += b.length),
      close: () => {},
    };
  }
  /** Simulate a complete spoken user turn. */
  say(text: string) {
    this.events!.onPartial(text.split(" ").slice(0, 2).join(" "));
    this.events!.onFinal(text);
    this.events!.onEndOfTurn();
  }
}

type Script = {
  deltas: string[];
  delayMs?: number;
  failAfter?: number;
  hang?: boolean;
  search?: boolean;
  sources?: { url: string; title?: string }[];
};

export class ScriptedLlm implements LlmProvider {
  readonly name = "scripted";
  requests: LlmRequest[] = [];
  private scripts: Script[] = [];
  fallback: Script = { deltas: ["Default answer sentence one is here. ", "And sentence two follows it. "] };

  queue(script: Script) {
    this.scripts.push(script);
  }

  async *stream(req: LlmRequest): AsyncIterable<string> {
    this.requests.push(req);
    const script = this.scripts.shift() ?? this.fallback;
    if (script.search) {
      req.onActivity?.("searching");
      await sleepAbortable(script.delayMs ?? 5, req.signal);
      req.onActivity?.(null);
    }
    if (script.sources) {
      for (const s of script.sources) req.onSource?.(s);
    }
    let i = 0;
    for (const d of script.deltas) {
      if (script.failAfter !== undefined && i >= script.failAfter) throw new Error("model exploded");
      await sleepAbortable(script.delayMs ?? 1, req.signal);
      yield d;
      i++;
    }
    if (script.failAfter !== undefined && i >= script.failAfter) throw new Error("model exploded");
    if (script.hang) await sleepAbortable(1e9, req.signal);
  }
}

export class FakeTts implements TtsProvider {
  readonly name = "fake";
  requests: TtsRequest[] = [];
  delayMs = 1;
  failNext = 0;
  async synthesize(req: TtsRequest): Promise<TtsResult> {
    this.requests.push(req);
    await sleepAbortable(this.delayMs, req.signal);
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("tts down");
    }
    const durationMs = req.text.length * 50;
    return { audio: Buffer.from(`audio:${req.text}`), mimeType: "audio/mpeg", durationMs };
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    });
  });
}

// ---------------------------------------------------------------------------
// Fake client: records messages and simulates an audio player.

export interface ReceivedSegment extends SegmentHeader {
  audio: string;
}

export class FakeClient implements Transport {
  json: ServerMessage[] = [];
  segments: ReceivedSegment[] = [];
  epoch = 0;
  held = false;
  closed = false;

  sendJson(msg: ServerMessage) {
    this.json.push(msg);
    if (msg.type === "playback_reset") {
      this.epoch = msg.epoch;
      this.held = msg.paused;
    } else if (msg.type === "playback_command" && msg.epoch === this.epoch) {
      if (msg.command === "pause") this.held = true;
      if (msg.command === "resume") this.held = false;
    }
  }
  sendBinary(data: Uint8Array) {
    const copy = data.slice().buffer;
    const { header, audio } = decodeSegmentFrame(copy);
    this.segments.push({ ...header, audio: Buffer.from(audio).toString() });
  }
  close() {
    this.closed = true;
  }

  get states() {
    return this.json.filter((m) => m.type === "state").map((m) => (m as { state: string }).state);
  }
  get lastState() {
    return this.states[this.states.length - 1];
  }
  /** Segments for the current epoch the client would play. */
  playable() {
    return this.segments.filter((s) => s.epoch === this.epoch);
  }
  errors() {
    return this.json.filter((m) => m.type === "error");
  }
}

export interface Harness {
  session: Session;
  client: FakeClient;
  stt: FakeStt;
  llm: ScriptedLlm;
  tts: FakeTts;
  config: AppConfig;
  /** Play the given segment to completion (reports started + ended). */
  play(seg: ReceivedSegment): Promise<void>;
  /** Play every currently playable, unplayed segment. */
  playAll(): Promise<void>;
  played: Set<string>;
}

export async function createHarness(opts: { classifier?: IntentClassifier; config?: Partial<AppConfig> } = {}): Promise<Harness> {
  const config = { ...loadConfig(), mock: false, sessionMaxMinutes: 0, interruptionTimeoutMs: 300, ...opts.config };
  const stt = new FakeStt();
  const llm = new ScriptedLlm();
  const tts = new FakeTts();
  const providers: Providers = { stt, llm, tts, classifier: opts.classifier ?? new HeuristicClassifier() };
  const session = new Session({
    providers,
    config,
    globalUsage: new GlobalUsage(config),
    clientConfig: () => ({
      models: config.llmModels,
      voices: [],
      reasoningEfforts: ["default", "none", "low", "medium", "high", "xhigh"],
      providers: { stt: "fake", llm: "scripted", tts: "fake" },
      mock: false,
      limits: { maxTextInputChars: 2000, sessionMaxMinutes: 0 },
    }),
  });
  const client = new FakeClient();
  session.attach(client, { type: "hello" });
  const played = new Set<string>();

  const play = async (seg: ReceivedSegment) => {
    await session.handleMessage({ type: "playback", event: "started", epoch: seg.epoch, segmentId: seg.segmentId, offsetMs: seg.startOffsetMs, durationMs: seg.durationMs });
    await session.handleMessage({ type: "playback", event: "ended", epoch: seg.epoch, segmentId: seg.segmentId, durationMs: seg.durationMs });
    played.add(`${seg.epoch}:${seg.segmentId}`);
  };
  /** Keep playing segments as they arrive until the active response finishes (or playback is held). */
  const playAll = async () => {
    const start = Date.now();
    while (Date.now() - start < 3000) {
      if (client.held) return;
      const next = client.playable().find((s) => !played.has(`${s.epoch}:${s.segmentId}`));
      if (next) {
        await play(next);
      } else if (!session.active) {
        return;
      }
      await tick(3);
    }
  };
  return { session, client, stt, llm, tts, config, play, playAll, played };
}
