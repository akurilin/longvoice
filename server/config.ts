import type { ResponseDepth, ReasoningEffortSetting, SessionSettings } from "../shared/protocol";
import type { AssemblyAiTurnMode } from "./providers/assemblyai";

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v.trim() === "" ? fallback : v.trim();
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name]?.trim() !== "" && process.env[name] !== undefined ? v : fallback;
}
const DEFAULT_MIN_TURN_SILENCE_MS = 1500;
const DEFAULT_MAX_TURN_SILENCE_MS = 3000;
const TURN_MODES: readonly AssemblyAiTurnMode[] = ["min_latency", "balanced", "max_accuracy"];
function turnMode(v: string): AssemblyAiTurnMode {
  if ((TURN_MODES as readonly string[]).includes(v)) return v as AssemblyAiTurnMode;
  throw new Error(`STT_TURN_MODE must be one of ${TURN_MODES.join(", ")} (got "${v}")`);
}
export type WebSearchContextSize = "low" | "medium" | "high";
const SEARCH_CONTEXT_SIZES: readonly WebSearchContextSize[] = ["low", "medium", "high"];
function searchContextSize(v: string): WebSearchContextSize {
  if ((SEARCH_CONTEXT_SIZES as readonly string[]).includes(v)) return v as WebSearchContextSize;
  throw new Error(`LLM_WEB_SEARCH_CONTEXT_SIZE must be one of ${SEARCH_CONTEXT_SIZES.join(", ")} (got "${v}")`);
}
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return fallback;
  return v === "1" || v === "true" || v === "yes";
}
function list(name: string, fallback: string[]): string[] {
  const v = process.env[name];
  if (!v) return fallback;
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}

export interface AppConfig {
  port: number;
  production: boolean;
  requireHttps: boolean;
  mock: boolean;
  logContent: boolean;

  openaiApiKey?: string;
  openaiBaseUrl?: string;
  llmModels: string[];
  classifierModel: string;
  llmMaxOutputTokens: number;
  llmIdleTimeoutMs: number;
  llmWebSearchContextSize: WebSearchContextSize;

  assemblyaiApiKey?: string;
  assemblyaiSpeechModel: string;
  sttTurnMode: AssemblyAiTurnMode;
  /** Silence before AssemblyAI checks whether the sentence sounds finished (overrides the preset). */
  sttMinTurnSilenceMs: number;
  /** Silence that ends the turn even if the thought sounds unfinished (overrides the preset). */
  sttMaxTurnSilenceMs: number;

  elevenlabsApiKey?: string;
  elevenlabsModelId: string;
  elevenlabsOutputFormat: string;
  elevenlabsVoiceIds: string[];
  defaultVoiceId: string;

  audioBufferAheadMs: number;
  interruptionTimeoutMs: number;

  sessionMaxMinutes: number;
  sessionIdleTtlMinutes: number;
  maxConcurrentSessions: number;
  maxSessionsPerIp: number;
  maxTextInputChars: number;
  llmRequestsPerSessionPerHour: number;
  llmRequestsPerDay: number;
  ttsCharsPerSessionPerHour: number;
  ttsCharsPerDay: number;
  sttMinutesPerDay: number;

  defaults: SessionSettings;
}

export function loadConfig(): AppConfig {
  const production = process.env.NODE_ENV === "production";
  const llmModels = list("LLM_MODELS", ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"]);
  const voiceIds = list("ELEVENLABS_VOICE_IDS", []);
  const defaultVoiceId = str("ELEVENLABS_VOICE_ID", voiceIds[0] ?? "JBFqnCBsd6RMkjVDRZzb");
  const mock = bool("MOCK_PROVIDERS", false);

  return {
    port: num("PORT", 8787),
    production,
    requireHttps: bool("REQUIRE_HTTPS", production),
    mock,
    logContent: bool("LOG_CONTENT", false),

    openaiApiKey: process.env.OPENAI_API_KEY || undefined,
    openaiBaseUrl: process.env.OPENAI_BASE_URL || undefined,
    llmModels,
    classifierModel: str("CLASSIFIER_MODEL", "gpt-5.4-mini"),
    llmMaxOutputTokens: num("LLM_MAX_OUTPUT_TOKENS", 16000),
    llmIdleTimeoutMs: num("LLM_IDLE_TIMEOUT_MS", 600_000),
    llmWebSearchContextSize: searchContextSize(str("LLM_WEB_SEARCH_CONTEXT_SIZE", "medium")),

    assemblyaiApiKey: process.env.ASSEMBLYAI_API_KEY || undefined,
    assemblyaiSpeechModel: str("ASSEMBLYAI_SPEECH_MODEL", "assemblyai-stt-3-7-realtime-agent"),
    sttTurnMode: turnMode(str("STT_TURN_MODE", "balanced")),
    // More patient than any AssemblyAI preset (balanced: 128 / 1280 ms): questions here are long and
    // thoughtful, so a breath after "How do tides work?" shouldn't end the turn before "…and why twice a day?".
    sttMinTurnSilenceMs: num("STT_MIN_TURN_SILENCE_MS", DEFAULT_MIN_TURN_SILENCE_MS),
    sttMaxTurnSilenceMs: num("STT_MAX_TURN_SILENCE_MS", DEFAULT_MAX_TURN_SILENCE_MS),

    elevenlabsApiKey: process.env.ELEVENLABS_API_KEY || undefined,
    elevenlabsModelId: str("ELEVENLABS_MODEL_ID", "eleven_multilingual_v2"),
    elevenlabsOutputFormat: str("ELEVENLABS_OUTPUT_FORMAT", "mp3_44100_128"),
    elevenlabsVoiceIds: voiceIds,
    defaultVoiceId,

    audioBufferAheadMs: Math.min(30_000, Math.max(2_000, num("AUDIO_BUFFER_AHEAD_MS", 10_000))),
    interruptionTimeoutMs: num("INTERRUPTION_TIMEOUT_MS", 8_000),

    sessionMaxMinutes: num("SESSION_MAX_MINUTES", 120),
    sessionIdleTtlMinutes: num("SESSION_IDLE_TTL_MINUTES", 10),
    maxConcurrentSessions: num("MAX_CONCURRENT_SESSIONS", 20),
    maxSessionsPerIp: num("MAX_SESSIONS_PER_IP", 3),
    maxTextInputChars: num("MAX_TEXT_INPUT_CHARS", 2000),
    llmRequestsPerSessionPerHour: num("LLM_REQUESTS_PER_SESSION_PER_HOUR", 60),
    llmRequestsPerDay: num("LLM_REQUESTS_PER_DAY", 500),
    ttsCharsPerSessionPerHour: num("TTS_CHARS_PER_SESSION_PER_HOUR", 150_000),
    ttsCharsPerDay: num("TTS_CHARS_PER_DAY", 1_000_000),
    sttMinutesPerDay: num("STT_MINUTES_PER_DAY", 600),

    defaults: {
      model: str("LLM_DEFAULT_MODEL", llmModels[0]),
      reasoningEffort: str("LLM_DEFAULT_REASONING_EFFORT", "default") as ReasoningEffortSetting,
      voiceId: defaultVoiceId,
      depth: str("DEFAULT_DEPTH", "deep") as ResponseDepth,
      playbackSpeed: 1,
      showTranscript: true,
      webSearch: bool("LLM_WEB_SEARCH", true),
    },
  };
}
