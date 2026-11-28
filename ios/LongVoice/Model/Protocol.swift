import Foundation

// Shared conversation and audio models for Long Voice.

enum SessionState: String, Codable {
    case idle, listening, processing, generating, speaking, paused, interrupted, error
}

enum SessionActivity: String, Codable {
    case searching
}

enum ResponseDepth: String, Codable, CaseIterable, Identifiable {
    case brief, standard, deep, extended
    var id: String { rawValue }
}

let playbackSpeeds: [Double] = [1, 1.5, 2, 2.5, 3]

struct SourceCitation: Codable, Hashable {
    var url: String
    var title: String?
}

struct SessionSettings: Codable, Equatable {
    var model: String
    var reasoningEffort: String
    var voiceId: String
    var depth: ResponseDepth
    var playbackSpeed: Double
    var showTranscript: Bool
    var webSearch: Bool
}

struct SettingsPatch {
    var model: String?
    var reasoningEffort: String?
    var voiceId: String?
    var depth: ResponseDepth?
    var playbackSpeed: Double?
    var showTranscript: Bool?
    var webSearch: Bool?

    func applied(to s: SessionSettings) -> SessionSettings {
        var n = s
        if let model { n.model = model }
        if let reasoningEffort { n.reasoningEffort = reasoningEffort }
        if let voiceId { n.voiceId = voiceId }
        if let depth { n.depth = depth }
        if let playbackSpeed { n.playbackSpeed = playbackSpeed }
        if let showTranscript { n.showTranscript = showTranscript }
        if let webSearch { n.webSearch = webSearch }
        return n
    }
}

enum MessageStatus: String, Codable {
    /// Assistant text is still being generated and/or spoken.
    case streaming
    /// Fully generated and (for the assistant) fully played.
    case complete
    /// Put on hold by a clarification; can be resumed.
    case suspended
    /// Abandoned part-way (stop / redirect / replaced).
    case interrupted
    /// Generation failed; partial text is kept.
    case failed
}

enum MessageRole: String, Codable {
    case user, assistant
}

struct ConversationMessage: Codable, Identifiable, Equatable {
    var id: String
    var role: MessageRole
    /// For assistant messages: all text generated so far.
    var text: String
    /// For assistant messages: the playback cursor as text, i.e. the answer up to where listening
    /// stopped. Drives the read cursor and "Resume".
    var heardText: String?
    var sources: [SourceCitation]?
    var status: MessageStatus
    var responseId: String?
    var kind: String?
    var createdAt: Double
    /// For assistant messages: what the listener really heard, when that differs from `heardText`
    /// (sentences skipped by tapping ahead, or audio that failed to play), with "…" marking each gap.
    /// Used for the model's context.
    var heardContent: String? = nil
}

struct VoiceOption: Codable, Hashable, Identifiable {
    var id: String
    var name: String
}

struct ClientConfig {
    struct Providers { var stt: String; var llm: String; var tts: String }
    var models: [String]
    var voices: [VoiceOption]
    var reasoningEfforts: [String]
    var providers: Providers
}

struct ErrorInfo: Equatable {
    var code: String
    var message: String
    var retryable: Bool
}

struct TurnMetrics {
    var responseId: String
    var firstTokenMs: Double?
    var firstAudioReadyMs: Double?
    var firstAudioPlayedMs: Double?
}

struct SegmentHeader {
    var epoch: Int
    var segmentId: String
    var responseId: String
    var text: String
    var mimeType: String
    /// Start playback this far into the segment (used when resuming).
    var startOffsetMs: Double
    var durationMs: Double?
}

enum PlaybackReport {
    case started(epoch: Int, segmentId: String, offsetMs: Int, durationMs: Int?)
    case progress(epoch: Int, segmentId: String, offsetMs: Int)
    case ended(epoch: Int, segmentId: String, durationMs: Int?)
    case error(epoch: Int, segmentId: String, message: String)
}
