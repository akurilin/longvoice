import Foundation
import Testing
@testable import LongVoice

/// Test rig for `LocalSession`: scripted providers plus a fake audio player, so whole conversations
/// (speech in, answers out, playback reports back) run in milliseconds with no network or keys.
///
///   FakeStt ──say()──▶ LocalSession ──▶ ScriptedLlm / FakeTts / FakeClassifier
///                          │  ▲
///          enqueued clips  ▼  │ play(): started / ended reports
///                        Harness (stands in for SegmentPlayer)

struct TimedOut: Error { let label: String }

/// Poll `cond` while yielding to the session's tasks, failing the test after `timeout`.
@MainActor
func waitFor(_ label: String, timeout: Duration = .seconds(2), _ cond: () -> Bool) async throws {
    let clock = ContinuousClock()
    let deadline = clock.now + timeout
    while !cond() {
        if clock.now > deadline {
            Issue.record("Timed out waiting for \(label)")
            throw TimedOut(label: label)
        }
        try await Task.sleep(for: .milliseconds(2))
    }
}

@MainActor
func pause(_ ms: Int) async throws { try await Task.sleep(for: .milliseconds(ms)) }

// MARK: - Fake providers

final class FakeStt: SttProvider {
    let name = "fake"
    var events: SttEvents?
    var failOpen = false

    private final class Stream: SttStream {
        func sendAudio(_ pcm: Data) {}
        func close() {}
    }

    func open(events: SttEvents) async throws -> SttStream {
        if failOpen { throw ProviderError("stt down", provider: name) }
        self.events = events
        return Stream()
    }

    /// A complete spoken turn: an early partial (which is what triggers an interruption), the final, end of turn.
    func say(_ text: String) {
        events?.onPartial(text.split(separator: " ").prefix(2).joined(separator: " "))
        events?.onFinal(text)
        events?.onEndOfTurn()
    }
}

struct LlmScript {
    var deltas: [String]
    var delayMs = 1
    /// Throw a model error before this many deltas have been sent.
    var failAfter: Int?
}

final class ScriptedLlm: LlmProvider, @unchecked Sendable {
    @MainActor private(set) var requests: [LlmRequest] = []
    @MainActor private var scripts: [LlmScript] = []
    @MainActor func queue(_ script: LlmScript) { scripts.append(script) }

    func stream(_ req: LlmRequest, onDelta: @MainActor @escaping (String) -> Void) async throws {
        let script = await MainActor.run { () -> LlmScript in
            requests.append(req)
            return scripts.isEmpty ? LlmScript(deltas: ["Default answer sentence one is here. "]) : scripts.removeFirst()
        }
        for (i, delta) in script.deltas.enumerated() {
            if let f = script.failAfter, i >= f { throw ProviderError("model exploded", provider: "fake") }
            try await Task.sleep(for: .milliseconds(script.delayMs))
            await onDelta(delta)
        }
        if let f = script.failAfter, script.deltas.count >= f { throw ProviderError("model exploded", provider: "fake") }
    }
}

final class FakeTts: TtsProvider, @unchecked Sendable {
    /// Audio length per character of text, so sentences have realistic relative durations.
    static let msPerChar = 50.0

    func synthesize(_ req: TtsRequest) async throws -> TtsResult {
        try await Task.sleep(for: .milliseconds(1))
        return TtsResult(audio: Data(req.text.utf8), mimeType: "audio/mpeg", durationMs: Double(req.text.count) * Self.msPerChar)
    }
}

/// Keyword rules (the app's own offline fallback), with an optional delay to model a slow network call.
final class FakeClassifier: IntentClassifier, @unchecked Sendable {
    var delayMs = 0
    @MainActor private(set) var requests: [ClassifyRequest] = []

    func classify(_ req: ClassifyRequest) async throws -> InterruptionIntent {
        await MainActor.run { requests.append(req) }
        if delayMs > 0 { try await Task.sleep(for: .milliseconds(delayMs)) }
        return heuristicIntent(req.utterance)
    }
}

// MARK: - Harness

@MainActor
final class Harness {
    static let model = "test-model"

    let stt = FakeStt()
    let llm = ScriptedLlm()
    let tts = FakeTts()
    let classifier = FakeClassifier()
    let session: LocalSession

    /// Every clip the session handed to the player, across epochs.
    private(set) var clips: [SegmentHeader] = []
    private(set) var epoch = 0
    private(set) var held = false
    /// The `fromSegmentStart` flag of the last resume command.
    private(set) var lastResumeFromSegmentStart: Bool?
    private var played: Set<String> = []

    init() {
        let config = LocalAppConfig(
            openaiApiKey: "", openaiBaseUrl: "", llmModels: [Self.model], classifierModel: "",
            llmMaxOutputTokens: 1_000, llmIdleTimeoutMs: 0, llmWebSearchContextSize: "medium",
            assemblyaiApiKey: "", assemblyaiSpeechModel: "", sttTurnMode: "balanced",
            sttMinTurnSilenceMs: 0, sttMaxTurnSilenceMs: 0,
            elevenlabsApiKey: "", elevenlabsModelId: "", elevenlabsOutputFormat: "mp3_44100_128",
            elevenlabsVoiceIds: [], defaultVoiceId: "voice",
            audioBufferAheadMs: 10_000, interruptionTimeoutMs: 300,
            defaultModel: Self.model, defaultReasoningEffort: "default", defaultDepth: .deep, defaultWebSearch: false
        )
        session = LocalSession(
            appConfig: config,
            initialSettings: config.defaultSettings,
            sttProvider: stt,
            llmProvider: llm,
            ttsProvider: tts,
            classifier: classifier,
            clientConfigProvider: {
                ClientConfig(models: [Self.model], voices: [], reasoningEfforts: LocalAppConfig.reasoningEfforts,
                             providers: .init(stt: "fake", llm: "fake", tts: "fake"))
            }
        )
        session.sttReconnectDelaysMs = [1]
        // Weak: session tasks can outlive a finished test and still report in.
        session.onPlaybackReset = { [weak self] ep, paused in
            self?.epoch = ep
            self?.held = paused
        }
        session.onPlaybackPause = { [weak self] ep in
            if let self, ep == epoch { held = true }
        }
        session.onPlaybackResume = { [weak self] ep, fromStart in
            guard let self, ep == epoch else { return }
            held = false
            lastResumeFromSegmentStart = fromStart
        }
        session.onEnqueueSegment = { [weak self] header, _ in self?.clips.append(header) }
    }

    var messages: [ConversationMessage] { session.messages }
    var state: SessionState { session.state }

    /// Clips of the current epoch, i.e. what the player would play.
    var playable: [SegmentHeader] { clips.filter { $0.epoch == epoch } }

    func startMic() async {
        await session.startListening()
        #expect(session.state == .listening)
    }

    /// Ask by voice and wait until the first clip of the answer is ready to play.
    func ask(_ question: String = "Why did the Roman Republic collapse?") async throws {
        stt.say(question)
        try await waitFor("first audio") { !playable.isEmpty }
    }

    func started(_ clip: SegmentHeader, offsetMs: Int = 0) {
        session.onPlayback(.started(epoch: clip.epoch, segmentId: clip.segmentId, offsetMs: offsetMs, durationMs: clip.durationMs.map { Int($0) }))
    }

    /// Play a clip to its end.
    func play(_ clip: SegmentHeader) {
        started(clip, offsetMs: Int(clip.startOffsetMs))
        session.onPlayback(.ended(epoch: clip.epoch, segmentId: clip.segmentId, durationMs: clip.durationMs.map { Int($0) }))
        played.insert("\(clip.epoch):\(clip.segmentId)")
    }

    func failToDecode(_ clip: SegmentHeader) {
        session.onPlayback(.error(epoch: clip.epoch, segmentId: clip.segmentId, message: "decode"))
        played.insert("\(clip.epoch):\(clip.segmentId)")
    }

    /// Keep playing clips as they arrive until the answer finishes or playback is held.
    func playAll() async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(3)
        while clock.now < deadline {
            if held { return }
            if let next = playable.first(where: { !played.contains("\($0.epoch):\($0.segmentId)") }) {
                play(next)
            } else if session.active == nil {
                return
            }
            try await pause(3)
        }
    }
}
