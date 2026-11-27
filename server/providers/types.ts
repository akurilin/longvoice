import type { ReasoningEffortSetting, SessionActivity, SourceCitation } from "../../shared/protocol";
import type { InterruptionIntent } from "../conversation/intents";
import type { LlmTurn } from "../conversation/prompts";

// ---------------------------------------------------------------------------
// Speech-to-text

export interface SttEvents {
  /** VAD detected the start of speech (may be noise). */
  onSpeechStarted?(): void;
  /** Interim hypothesis for the words spoken since the last final. */
  onPartial(text: string): void;
  /** A stable chunk of transcript. Several may arrive per user turn. */
  onFinal(text: string): void;
  /** The speaker finished their turn (silence / utterance end). */
  onEndOfTurn(): void;
  /** The connection failed or closed unexpectedly. */
  onError(err: Error): void;
}

export interface SttStream {
  /** 16 kHz mono PCM16 little-endian. */
  sendAudio(pcm: Buffer): void;
  close(): void;
}

export interface SttProvider {
  readonly name: string;
  open(events: SttEvents): Promise<SttStream>;
}

// ---------------------------------------------------------------------------
// Reasoning model

export interface LlmRequest {
  model: string;
  instructions: string;
  input: LlmTurn[];
  reasoningEffort: ReasoningEffortSetting;
  maxOutputTokens: number;
  /** Enable hosted web search tool when supported by the provider. */
  webSearch?: boolean;
  /** Optional live status update (e.g. "searching" while a web search tool call runs). */
  onActivity?: (activity: SessionActivity | null) => void;
  /** Optional web source cited or consulted during generation. */
  onSource?: (source: SourceCitation) => void;
  signal: AbortSignal;
}

export interface LlmProvider {
  readonly name: string;
  /** Yields text deltas. Throws on failure; must stop promptly when aborted. */
  stream(req: LlmRequest): AsyncIterable<string>;
}

export interface ClassifyRequest {
  utterance: string;
  originalQuestion: string;
  recentlyHeard: string;
  assistantStatus: string;
  hasSuspended: boolean;
  signal: AbortSignal;
}

export interface IntentClassifier {
  classify(req: ClassifyRequest): Promise<InterruptionIntent>;
}

// ---------------------------------------------------------------------------
// Text-to-speech

export interface TtsRequest {
  text: string;
  voiceId: string;
  previousText?: string;
  nextText?: string;
  signal: AbortSignal;
}

export interface TtsResult {
  audio: Buffer;
  mimeType: string;
  /** Best-effort estimate; the client reports the exact duration when it plays. */
  durationMs: number;
}

export interface TtsProvider {
  readonly name: string;
  synthesize(req: TtsRequest): Promise<TtsResult>;
  listVoices?(): Promise<{ id: string; name: string }[]>;
}

export interface Providers {
  stt: SttProvider;
  llm: LlmProvider;
  tts: TtsProvider;
  classifier: IntentClassifier;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "APIUserAbortError" || /aborted/i.test(err.message))
  );
}
