import Foundation

// MARK: - Shared provider types

struct ProviderError: LocalizedError {
    let message: String
    let provider: String
    let status: Int?

    init(_ message: String, provider: String, status: Int? = nil) {
        self.message = message
        self.provider = provider
        self.status = status
    }

    var errorDescription: String? { message }
}

func isCancellationError(_ error: Error) -> Bool {
    if error is CancellationError { return true }
    let ns = error as NSError
    return ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled
}

// MARK: - Speech-to-text

struct SttEvents {
    var onSpeechStarted: (() -> Void)?
    var onPartial: (String) -> Void
    var onFinal: (String) -> Void
    var onEndOfTurn: () -> Void
    var onError: (Error) -> Void
}

protocol SttStream: AnyObject {
    /// 16 kHz mono PCM16 little-endian.
    func sendAudio(_ pcm: Data)
    /// Whether the assistant is currently playing audio over an open-air route (used by on-device
    /// endpointing so faint echo doesn't hold a turn open).
    func setAssistantPlaying(_ playing: Bool)
    func close()
}

extension SttStream {
    func setAssistantPlaying(_ playing: Bool) {}
}

/// A speech-to-text backend the session can open streams on.
protocol SttProvider: AnyObject {
    /// Shown in Settings' "About" text.
    var name: String { get }
    func open(events: SttEvents) async throws -> SttStream
}

/// Which speech-to-text backend the listener picked in Settings.
enum SttEngine: String, CaseIterable, Identifiable {
    /// AssemblyAI streaming over the network (needs an API key).
    case assemblyAi
    /// Apple's on-device SpeechAnalyzer (no key, works offline once the model is installed).
    case apple

    var id: String { rawValue }

    var label: String {
        switch self {
        case .assemblyAi: "AssemblyAI"
        case .apple: "On-device"
        }
    }
}

/// Whether Apple's on-device speech model is ready to use.
enum OnDeviceSpeechStatus: Equatable {
    case unknown
    /// Asking for permission and/or downloading the language model.
    case preparing
    case ready
    case failed(String)
}

// MARK: - Reasoning model

struct LlmTurn: Encodable {
    let role: String
    let content: String
}

struct LlmRequest {
    let model: String
    let instructions: String
    let input: [LlmTurn]
    let reasoningEffort: String
    let maxOutputTokens: Int
    let webSearch: Bool
    let onActivity: @MainActor (SessionActivity?) -> Void
    let onSource: @MainActor (SourceCitation) -> Void
}

/// A streaming reasoning model. Seam so the session can run against a scripted fake in tests.
protocol LlmProvider: AnyObject {
    func stream(_ req: LlmRequest, onDelta: @MainActor @escaping (String) -> Void) async throws
}

// MARK: - Interruption classifier

struct ClassifyRequest {
    let utterance: String
    let originalQuestion: String
    let recentlyHeard: String
    let assistantStatus: String
    let hasSuspended: Bool
}

/// Decides what an utterance during or after an answer means.
protocol IntentClassifier: AnyObject {
    func classify(_ req: ClassifyRequest) async throws -> InterruptionIntent
}

// MARK: - Text-to-speech

/// ElevenLabs text-to-speech models the listener can pick in Settings, from the models page
/// (https://elevenlabs.io/docs/overview/models). Two price tiers on the API: standard
/// ($0.08 / 1K characters) and half ($0.04 / 1K).
enum VoiceModel: String, CaseIterable, Identifiable {
    case v4 = "eleven_v4"
    case v4Turbo = "eleven_v4_turbo"
    case v3 = "eleven_v3"
    case v3Conversational = "eleven_v3_conversational"
    case multilingualV2 = "eleven_multilingual_v2"
    case flashV2_5 = "eleven_flash_v2_5"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .v4: "Eleven v4"
        case .v4Turbo: "Eleven v4 Turbo"
        case .v3: "Eleven v3"
        case .v3Conversational: "Eleven v3 Conversational"
        case .multilingualV2: "Multilingual v2"
        case .flashV2_5: "Flash v2.5"
        }
    }

    var summary: String {
        switch self {
        case .v4: "Most expressive and highest quality."
        case .v4Turbo: "Nearly as expressive as v4, built for real time."
        case .v3: "Emotionally rich and expressive."
        case .v3Conversational: "Expressive, tuned for conversation."
        case .multilingualV2: "Lifelike and consistent; steady over long answers."
        case .flashV2_5: "Fastest; plainer delivery."
        }
    }

    var halfPrice: Bool { [.v4Turbo, .v3Conversational, .flashV2_5].contains(self) }

    /// Whether the model is documented to accept previous_text / next_text, which smooths intonation
    /// across sentence boundaries. Left off for the others so an unsupported field can't fail a request.
    var supportsStitching: Bool { [.multilingualV2, .flashV2_5].contains(self) }
}

struct TtsRequest {
    let text: String
    let voiceId: String
    let model: VoiceModel
    let previousText: String?
    let nextText: String?
}

struct TtsResult {
    let audio: Data
    let mimeType: String
    let durationMs: Double
}

/// Turns one sentence into audio.
protocol TtsProvider: AnyObject {
    func synthesize(_ req: TtsRequest) async throws -> TtsResult
}
