// Shared types and wire protocol between the browser client and the backend.
// Everything here must be serializable JSON (binary audio travels separately).

export type SessionState =
  | "idle"
  | "listening"
  | "processing"
  | "generating"
  | "speaking"
  | "paused"
  | "interrupted"
  | "error";

export type SessionActivity = "searching";

export interface SourceCitation {
  url: string;
  title?: string;
}

export type ResponseDepth = "brief" | "standard" | "deep" | "extended";

export type ReasoningEffortSetting = "default" | "none" | "low" | "medium" | "high" | "xhigh";

export const PLAYBACK_SPEEDS = [1, 1.5, 2, 2.5, 3] as const;
export type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

export interface SessionSettings {
  model: string;
  reasoningEffort: ReasoningEffortSetting;
  voiceId: string;
  depth: ResponseDepth;
  playbackSpeed: PlaybackSpeed;
  showTranscript: boolean;
  webSearch: boolean;
}

export type MessageStatus =
  /** Assistant text is still being generated and/or spoken. */
  | "streaming"
  /** Complete: fully generated and (for assistant) fully played. */
  | "complete"
  /** Assistant answer put on hold by a clarification; can be resumed. */
  | "suspended"
  /** Assistant answer abandoned part-way (stop / redirect / replaced). */
  | "interrupted"
  /** Generation failed; partial text is kept. */
  | "failed";

export interface ConversationMessage {
  id: string;
  role: "user" | "assistant";
  /** For assistant messages: all text generated so far by the LLM. */
  text: string;
  /**
   * For assistant messages: the playback cursor as text, i.e. the answer up to
   * where listening stopped. Drives the read cursor and "Resume".
   */
  heardText?: string;
  /**
   * For assistant messages: what the user really heard, when that differs from
   * `heardText` (sentences skipped by tapping ahead, or audio that failed to
   * play), with "…" marking each gap. Used for the model's context.
   */
  heardContent?: string;
  /** Web sources cited or consulted for this assistant message. */
  sources?: SourceCitation[];
  status: MessageStatus;
  responseId?: string;
  kind?: "answer" | "clarification";
  createdAt: number;
}

export interface AudioSegment {
  id: string;
  responseId: string;
  text: string;
  audioDurationMs?: number;
  playedOffsetMs: number;
  status: "queued" | "ready" | "playing" | "played";
}

export interface ResponseState {
  id: string;
  text: string;
  generationComplete: boolean;
  segments: AudioSegment[];
  suspended: boolean;
}

export interface ConversationSession {
  id: string;
  state: SessionState;
  messages: ConversationMessage[];
  activeResponse?: ResponseState;
  suspendedResponse?: ResponseState;
  settings: SessionSettings;
}

export interface ClientConfig {
  models: string[];
  voices: { id: string; name: string }[];
  reasoningEfforts: ReasoningEffortSetting[];
  providers: { stt: string; llm: string; tts: string };
  mock: boolean;
  limits: { maxTextInputChars: number; sessionMaxMinutes: number };
}

export interface ErrorInfo {
  code:
    | "mic_denied"
    | "stt_failed"
    | "llm_failed"
    | "tts_failed"
    | "playback_failed"
    | "network"
    | "rate_limited"
    | "session_expired"
    | "bad_request";
  message: string;
  retryable: boolean;
}

export interface TurnMetrics {
  responseId: string;
  /** End of user turn → first LLM text token. */
  firstTokenMs?: number;
  /** End of user turn → first audio segment synthesized. */
  firstAudioReadyMs?: number;
  /** End of user turn → client reported playback start. */
  firstAudioPlayedMs?: number;
}

// ---------------------------------------------------------------------------
// Client → server (JSON text frames). Binary frames from the client are raw
// 16 kHz mono PCM16 (little-endian) microphone audio.

export type PlaybackReport =
  | { event: "started"; epoch: number; segmentId: string; offsetMs: number; durationMs?: number }
  | { event: "progress"; epoch: number; segmentId: string; offsetMs: number }
  | { event: "ended"; epoch: number; segmentId: string; durationMs?: number }
  | { event: "error"; epoch: number; segmentId: string; message: string };

export type ClientMessage =
  | {
      type: "hello";
      sessionId?: string;
      playbackEpoch?: number;
      /** Segment IDs the client has received in `playbackEpoch` (so the server resends only missing ones). */
      receivedSegmentIds?: string[];
      settings?: Partial<SessionSettings>;
      /** Transcript held by the client, used to restore context if the server lost the session. */
      restore?: { role: "user" | "assistant"; text: string }[];
    }
  | { type: "start_listening" }
  | { type: "end_session" }
  | { type: "text_input"; text: string }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" }
  | { type: "retry" }
  /** Discard the conversation and start a fresh session on this connection (settings are kept). */
  | { type: "reset_session" }
  /**
   * Play an assistant answer from the sentence containing word `wordIndex` (counted over the
   * displayed text). Without `wordIndex`, resume where the user stopped hearing it.
   */
  | { type: "play_from"; messageId: string; wordIndex?: number }
  | { type: "update_settings"; settings: Partial<SessionSettings> }
  | ({ type: "playback" } & PlaybackReport)
  | { type: "client_error"; code: "mic_denied" | "mic_lost" | "playback_blocked"; message: string };

// ---------------------------------------------------------------------------
// Server → client (JSON text frames). Binary frames from the server carry one
// audio segment each: [uint32 BE header length][UTF-8 JSON SegmentHeader][audio bytes].

export interface SegmentHeader {
  epoch: number;
  segmentId: string;
  responseId: string;
  text: string;
  mimeType: string;
  /** Start playback this far into the segment (used when resuming). */
  startOffsetMs: number;
  durationMs?: number;
}

export interface SessionSnapshot {
  id: string;
  state: SessionState;
  activity?: SessionActivity | null;
  messages: ConversationMessage[];
  settings: SessionSettings;
  epoch: number;
  hasSuspended: boolean;
  micActive: boolean;
}

export type ServerMessage =
  | { type: "session"; session: SessionSnapshot; config: ClientConfig; restored: boolean }
  | { type: "state"; state: SessionState; hasSuspended: boolean; activity?: SessionActivity | null }
  | { type: "partial_transcript"; text: string }
  | { type: "message"; message: ConversationMessage }
  | { type: "message_removed"; id: string }
  | { type: "playback_reset"; epoch: number; responseId: string | null; paused: boolean }
  | {
      type: "playback_command";
      epoch: number;
      command: "pause" | "resume" | "duck" | "unduck";
      /** For resume: restart the current segment from its beginning (sentence boundary). */
      fromSegmentStart?: boolean;
    }
  | { type: "settings"; settings: SessionSettings }
  | { type: "error"; error: ErrorInfo }
  | { type: "error_cleared" }
  | { type: "notice"; message: string }
  | { type: "metrics"; metrics: TurnMetrics };

export function encodeSegmentFrame(header: SegmentHeader, audio: Uint8Array): Uint8Array {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + headerBytes.length + audio.length);
  new DataView(out.buffer).setUint32(0, headerBytes.length, false);
  out.set(headerBytes, 4);
  out.set(audio, 4 + headerBytes.length);
  return out;
}

export function decodeSegmentFrame(buf: ArrayBuffer): { header: SegmentHeader; audio: Uint8Array } {
  const view = new DataView(buf);
  const len = view.getUint32(0, false);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len))) as SegmentHeader;
  return { header, audio: new Uint8Array(buf, 4 + len) };
}
