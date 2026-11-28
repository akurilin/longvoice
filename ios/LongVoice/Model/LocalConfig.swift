import Foundation

/// App configuration loaded from the bundled `LocalConfig.json` (generated from `.env` at build time)
/// with optional per-key overrides stored in `UserDefaults`.
struct LocalAppConfig: Codable {
    var openaiApiKey: String
    var openaiBaseUrl: String
    var llmModels: [String]
    var classifierModel: String
    var llmMaxOutputTokens: Int
    var llmIdleTimeoutMs: Int
    var llmWebSearchContextSize: String

    var assemblyaiApiKey: String
    var assemblyaiSpeechModel: String
    var sttTurnMode: String
    var sttMinTurnSilenceMs: Int
    var sttMaxTurnSilenceMs: Int

    var elevenlabsApiKey: String
    var elevenlabsModelId: String
    var elevenlabsOutputFormat: String
    var elevenlabsVoiceIds: [String]
    var defaultVoiceId: String

    var audioBufferAheadMs: Int
    var interruptionTimeoutMs: Int

    var defaultModel: String
    var defaultReasoningEffort: String
    var defaultDepth: ResponseDepth
    var defaultWebSearch: Bool

    static let reasoningEfforts = ["default", "none", "low", "medium", "high", "xhigh"]

    var defaultSettings: SessionSettings {
        SessionSettings(
            model: defaultModel,
            reasoningEffort: defaultReasoningEffort,
            voiceId: defaultVoiceId,
            depth: defaultDepth,
            playbackSpeed: 1,
            showTranscript: true,
            webSearch: defaultWebSearch
        )
    }

    /// Providers whose key is needed but missing. AssemblyAI only counts when it's the speech engine.
    func missingKeys(sttEngine: SttEngine) -> [String] {
        var missing: [String] = []
        if openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { missing.append("OpenAI") }
        if sttEngine == .assemblyAi && assemblyaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { missing.append("AssemblyAI") }
        if elevenlabsApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { missing.append("ElevenLabs") }
        return missing
    }

    static func load(defaults: UserDefaults = .standard) -> LocalAppConfig {
        var cfg = loadBundled() ?? fallback()
        if let v = defaults.string(forKey: OverrideKeys.openaiApiKey), !v.isEmpty { cfg.openaiApiKey = v }
        if let v = defaults.string(forKey: OverrideKeys.assemblyaiApiKey), !v.isEmpty { cfg.assemblyaiApiKey = v }
        if let v = defaults.string(forKey: OverrideKeys.elevenlabsApiKey), !v.isEmpty { cfg.elevenlabsApiKey = v }
        if let v = defaults.string(forKey: OverrideKeys.openaiBaseUrl), !v.isEmpty { cfg.openaiBaseUrl = v }
        return cfg
    }

    enum OverrideKeys {
        static let openaiApiKey = "longvoice.override.openaiApiKey"
        static let assemblyaiApiKey = "longvoice.override.assemblyaiApiKey"
        static let elevenlabsApiKey = "longvoice.override.elevenlabsApiKey"
        static let openaiBaseUrl = "longvoice.override.openaiBaseUrl"
    }

    private static func loadBundled() -> LocalAppConfig? {
        guard let url = Bundle.main.url(forResource: "LocalConfig", withExtension: "json"),
              let data = try? Data(contentsOf: url) else {
            return nil
        }
        return try? JSONDecoder().decode(LocalAppConfig.self, from: data)
    }

    private static func fallback() -> LocalAppConfig {
        LocalAppConfig(
            openaiApiKey: "",
            openaiBaseUrl: "https://api.openai.com/v1",
            llmModels: ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"],
            classifierModel: "gpt-5.4-mini",
            llmMaxOutputTokens: 16_000,
            llmIdleTimeoutMs: 600_000,
            llmWebSearchContextSize: "medium",
            assemblyaiApiKey: "",
            assemblyaiSpeechModel: "assemblyai-stt-3-7-realtime-agent",
            sttTurnMode: "balanced",
            sttMinTurnSilenceMs: 1_500,
            sttMaxTurnSilenceMs: 3_000,
            elevenlabsApiKey: "",
            elevenlabsModelId: "eleven_multilingual_v2",
            elevenlabsOutputFormat: "mp3_44100_128",
            elevenlabsVoiceIds: [],
            defaultVoiceId: "JBFqnCBsd6RMkjVDRZzb",
            audioBufferAheadMs: 10_000,
            interruptionTimeoutMs: 8_000,
            defaultModel: "gpt-5.5",
            defaultReasoningEffort: "default",
            defaultDepth: .deep,
            defaultWebSearch: true
        )
    }
}
