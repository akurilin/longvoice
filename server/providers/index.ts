import type { AppConfig } from "../config";
import { AssemblyAiStt } from "./assemblyai";
import { ElevenLabsTts } from "./elevenlabs";
import { MockLlm, MockStt, MockTts } from "./mock";
import { HeuristicClassifier, OpenAiClassifier, OpenAiLlm } from "./openai";
import type { Providers } from "./types";

/** Build provider adapters from configuration. Swap implementations here. */
export function createProviders(config: AppConfig): Providers {
  if (config.mock) {
    return { stt: new MockStt(), llm: new MockLlm(), tts: new MockTts(), classifier: new HeuristicClassifier() };
  }
  const missing = [
    !config.openaiApiKey && "OPENAI_API_KEY",
    !config.assemblyaiApiKey && "ASSEMBLYAI_API_KEY",
    !config.elevenlabsApiKey && "ELEVENLABS_API_KEY",
  ].filter(Boolean);
  if (missing.length) {
    throw new Error(
      `Missing ${missing.join(", ")}. Set them in .env (see .env.example), or run with MOCK_PROVIDERS=true.`,
    );
  }
  return {
    stt: new AssemblyAiStt({
      apiKey: config.assemblyaiApiKey!,
      speechModel: config.assemblyaiSpeechModel,
      mode: config.sttTurnMode,
      minTurnSilenceMs: config.sttMinTurnSilenceMs,
      maxTurnSilenceMs: config.sttMaxTurnSilenceMs,
    }),
    llm: new OpenAiLlm(config.openaiApiKey!, config.openaiBaseUrl, config.llmIdleTimeoutMs, config.llmWebSearchContextSize),
    tts: new ElevenLabsTts({
      apiKey: config.elevenlabsApiKey!,
      modelId: config.elevenlabsModelId,
      outputFormat: config.elevenlabsOutputFormat,
    }),
    classifier: new OpenAiClassifier(config.openaiApiKey!, config.openaiBaseUrl, config.classifierModel),
  };
}
