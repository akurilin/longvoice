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
    func close()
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

// MARK: - Interruption classifier

struct ClassifyRequest {
    let utterance: String
    let originalQuestion: String
    let recentlyHeard: String
    let assistantStatus: String
    let hasSuspended: Bool
}

// MARK: - Text-to-speech

struct TtsRequest {
    let text: String
    let voiceId: String
    let previousText: String?
    let nextText: String?
}

struct TtsResult {
    let audio: Data
    let mimeType: String
    let durationMs: Double
}
