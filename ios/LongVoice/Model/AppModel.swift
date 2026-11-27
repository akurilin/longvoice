import AVFoundation
import MediaPlayer
import Observation
import UIKit

/// An error shown in the banner.
struct AppError: Equatable {
    var code: String
    var message: String
    var retryable: Bool
    /// Extra guidance shown under the message.
    var help: String?
    /// Offer a button that opens this app's page in the Settings app (mic permission).
    var offersSystemSettings = false

    /// Errors the app raised itself (mic / config); session `errorCleared` must not hide them.
    var isLocal: Bool { ["mic_denied", "mic_unavailable", "mic_lost", "missing_keys"].contains(code) }
}

/// App state plus the glue between the local conversation session, the audio engine and the UI.
/// Self-contained on iOS — talks directly to AssemblyAI, OpenAI, and ElevenLabs with no server.
@MainActor
@Observable
final class AppModel {
    private enum Keys {
        static let settings = "longvoice.settings"
    }

    private static let keptMetrics = 5
    private static let noticeSeconds = 4.5
    /// Keep the volume ducked a moment after local speech stops, so it doesn't pump between words.
    private static let unduckDelay = 0.6

    var state: SessionState = .idle
    var activity: SessionActivity?
    var hasSuspended = false
    var micOn = false
    var messages: [ConversationMessage] = []
    var partial = ""
    var settings: SessionSettings?
    var config: ClientConfig?
    var error: AppError?
    var notice: String?
    var metrics: [TurnMetrics] = []
    /// The answer that was most recently playing (a replayed older answer counts too).
    var lastPlayingId: String?
    /// Live mic level (RMS, 0–1) for the status orb.
    var level: Float = 0

    @ObservationIgnored private let audio = AudioEngine()
    @ObservationIgnored private lazy var player = SegmentPlayer(audio: audio)
    @ObservationIgnored private var appConfig: LocalAppConfig
    @ObservationIgnored private var sttProvider: AssemblyAiStt!
    @ObservationIgnored private var llmProvider: OpenAiLlm!
    @ObservationIgnored private var ttsProvider: ElevenLabsTts!
    @ObservationIgnored private var classifier: OpenAiClassifier!
    @ObservationIgnored private var session: LocalSession!
    @ObservationIgnored private var voices: [VoiceOption] = []
    @ObservationIgnored private var vad = LocalVad()
    @ObservationIgnored private var unduckWork: DispatchWorkItem?
    @ObservationIgnored private var noticeWork: DispatchWorkItem?
    @ObservationIgnored private let defaults = UserDefaults.standard

    init() {
        appConfig = LocalAppConfig.load()
        rebuildProviders()

        player.report = { [unowned self] in self.session.onPlayback($0) }
        player.onPlayingChange = { [unowned self] in self.updateNowPlaying(playing: $0) }
        audio.onMicChunk = { [unowned self] in self.onMicChunk($0, rms: $1) }
        audio.onInterruption = { [unowned self] in if self.player.isPlaying { self.pause() } }
        audio.onOutputLost = { [unowned self] in if self.player.isPlaying { self.pause() } }
    }

    /// Call once at launch.
    func start() {
        _ = player // wire the engine rebuild hooks before the engine first starts
        audio.start()
        setupRemoteCommands()
        if let s = settings { player.setRate(s.playbackSpeed) }
        checkMissingKeys()
        loadVoices()
    }

    // MARK: - Derived state

    var showTranscript: Bool { settings?.showTranscript ?? true }
    var searching: Bool { activity == .searching && (state == .processing || state == .generating) }
    var busy: Bool { [.processing, .generating, .speaking, .interrupted].contains(state) }
    var resting: Bool { state == .listening || state == .idle }

    var hasOpenAiKey: Bool { !appConfig.openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var hasAssemblyAiKey: Bool { !appConfig.assemblyaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var hasElevenLabsKey: Bool { !appConfig.elevenlabsApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// The most recently playing answer, if it was stopped or cut off before it was all heard,
    /// so the UI can offer to resume it.
    var resumableStoppedAnswer: String? {
        guard let m = messages.first(where: { $0.id == lastPlayingId }), m.status == .interrupted || m.status == .failed else { return nil }
        return countWords(m.heardText ?? "") < countWords(m.text) ? m.id : nil
    }

    // MARK: - User actions

    func startLive() async {
        error = nil
        if !appConfig.missingKeys.isEmpty {
            checkMissingKeys()
            return
        }
        guard await requestMicPermission() else {
            error = AppError(code: "mic_denied", message: "Microphone access is off.", retryable: true,
                             help: "Turn on Microphone for Long Voice in Settings, then tap Retry.",
                             offersSystemSettings: true)
            session.onClientError(code: "mic_denied")
            return
        }
        do {
            try audio.setLive(true)
        } catch {
            self.error = AppError(code: "mic_unavailable", message: "The microphone couldn't start.", retryable: true,
                                  help: "Another app may be using it. Tap Retry.")
            session.onClientError(code: "mic_denied")
            return
        }
        vad = LocalVad()
        micOn = true
        await session.startListening()
    }

    func endLive() {
        micOn = false
        partial = ""
        level = 0
        try? audio.setLive(false)
        session.endSession()
    }

    func pause() {
        player.pause()
        session.userPause()
    }

    func resume() {
        player.resume()
        session.userResume()
    }

    func stop() {
        session.stopAll()
    }

    /// Read an answer aloud from the sentence starting at `wordIndex`, or with no index, from where
    /// the listener stopped hearing it.
    func playFrom(_ messageId: String, wordIndex: Int? = nil) {
        audio.ensureRunning()
        session.playFrom(messageId: messageId, wordIndex: wordIndex)
    }

    /// Start over: silence playback, wipe the transcript and start a fresh local session (settings carry over).
    func resetSession() {
        let keepMic = micOn
        let currentSettings = settings ?? appConfig.defaultSettings
        player.reset(epoch: 0, paused: true)
        session?.destroy()
        messages = []
        partial = ""
        activity = nil
        error = nil
        notice = nil
        metrics = []
        hasSuspended = false
        lastPlayingId = nil
        state = .idle
        createSession(initialSettings: currentSettings)
        if keepMic {
            Task { await session.startListening() }
        }
    }

    func retry() {
        guard let err = error else { return }
        switch err.code {
        case "mic_denied", "mic_unavailable", "mic_lost":
            Task { await startLive() }
        case "missing_keys":
            checkMissingKeys()
        default:
            Task { await session.retry() }
        }
    }

    func dismissError() { error = nil }

    func updateSettings(_ patch: SettingsPatch) {
        if let current = settings {
            let next = patch.applied(to: current)
            settings = next
            saveSettings(next)
            if let speed = patch.playbackSpeed { player.setRate(speed) }
        }
        session.applySettings(patch)
    }

    /// Override API keys from Settings on-device (empty string clears override and falls back to bundled `.env` key).
    func saveApiKeyOverrides(openai: String?, assemblyai: String?, elevenlabs: String?) {
        func setOrClear(_ key: String, _ value: String?) {
            guard let value else { return }
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { defaults.removeObject(forKey: key) } else { defaults.set(trimmed, forKey: key) }
        }
        setOrClear(LocalAppConfig.OverrideKeys.openaiApiKey, openai)
        setOrClear(LocalAppConfig.OverrideKeys.assemblyaiApiKey, assemblyai)
        setOrClear(LocalAppConfig.OverrideKeys.elevenlabsApiKey, elevenlabs)

        let keepMic = micOn
        let currentSettings = settings ?? appConfig.defaultSettings
        appConfig = LocalAppConfig.load(defaults: defaults)
        session?.destroy()
        rebuildProviders(preservingSettings: currentSettings)
        if error?.code == "missing_keys" { error = nil }
        checkMissingKeys()
        loadVoices()
        if keepMic && appConfig.missingKeys.isEmpty {
            Task { await session.startListening() }
        }
    }

    /// Returning to the foreground: the audio engine or STT socket may have been suspended.
    func becameActive() {
        audio.ensureRunning()
        if micOn { session.ensureSttConnected() }
    }

    // MARK: - Provider & Session setup

    private func rebuildProviders(preservingSettings: SessionSettings? = nil) {
        sttProvider = AssemblyAiStt(
            apiKey: appConfig.assemblyaiApiKey,
            speechModel: appConfig.assemblyaiSpeechModel,
            mode: appConfig.sttTurnMode,
            minTurnSilenceMs: appConfig.sttMinTurnSilenceMs,
            maxTurnSilenceMs: appConfig.sttMaxTurnSilenceMs
        )
        llmProvider = OpenAiLlm(
            apiKey: appConfig.openaiApiKey,
            baseURL: appConfig.openaiBaseUrl,
            idleTimeoutMs: appConfig.llmIdleTimeoutMs,
            webSearchContextSize: appConfig.llmWebSearchContextSize
        )
        ttsProvider = ElevenLabsTts(
            apiKey: appConfig.elevenlabsApiKey,
            modelId: appConfig.elevenlabsModelId,
            outputFormat: appConfig.elevenlabsOutputFormat
        )
        classifier = OpenAiClassifier(
            apiKey: appConfig.openaiApiKey,
            baseURL: appConfig.openaiBaseUrl,
            model: appConfig.classifierModel
        )

        if voices.isEmpty {
            if !appConfig.elevenlabsVoiceIds.isEmpty {
                voices = appConfig.elevenlabsVoiceIds.map { VoiceOption(id: $0, name: $0) }
            } else {
                voices = [VoiceOption(id: appConfig.defaultVoiceId, name: "Default voice")]
            }
        }
        refreshClientConfig()

        let initial = validatedSettings(preservingSettings ?? loadSettings() ?? appConfig.defaultSettings)
        settings = initial
        createSession(initialSettings: initial)
    }

    private func createSession(initialSettings: SessionSettings) {
        let s = LocalSession(
            appConfig: appConfig,
            initialSettings: initialSettings,
            sttProvider: sttProvider,
            llmProvider: llmProvider,
            ttsProvider: ttsProvider,
            classifier: classifier,
            clientConfigProvider: { [unowned self] in self.makeClientConfig() }
        )
        s.onState = { [unowned self] st, suspended, act in
            self.state = st
            self.hasSuspended = suspended
            self.activity = act
        }
        s.onPartial = { [unowned self] text in
            self.partial = text
        }
        s.onMessage = { [unowned self] m in
            if m.role == .assistant && m.status == .streaming { self.lastPlayingId = m.id }
            if let i = self.messages.firstIndex(where: { $0.id == m.id }) {
                self.messages[i] = m
            } else {
                self.messages.append(m)
            }
        }
        s.onMessageRemoved = { [unowned self] id in
            self.messages.removeAll { $0.id == id }
        }
        s.onPlaybackReset = { [unowned self] epoch, paused in
            self.player.reset(epoch: epoch, paused: paused)
        }
        s.onPlaybackPause = { [unowned self] epoch in
            guard epoch == self.player.epoch else { return }
            self.player.pause()
        }
        s.onPlaybackResume = { [unowned self] epoch, fromStart in
            guard epoch == self.player.epoch else { return }
            self.player.resume(fromSegmentStart: fromStart)
        }
        s.onEnqueueSegment = { [unowned self] header, audioData in
            self.player.enqueue(header, audio: audioData)
        }
        s.onSettings = { [unowned self] updated in
            self.settings = updated
            self.saveSettings(updated)
            self.player.setRate(updated.playbackSpeed)
        }
        s.onError = { [unowned self] info in
            self.error = AppError(code: info.code, message: info.message, retryable: info.retryable)
        }
        s.onErrorCleared = { [unowned self] in
            if let e = self.error, !e.isLocal { self.error = nil }
        }
        s.onNotice = { [unowned self] msg in
            self.showNotice(msg)
        }
        s.onMetrics = { [unowned self] m in
            self.metrics = Array((self.metrics + [m]).suffix(Self.keptMetrics))
        }
        session = s
    }

    private func makeClientConfig() -> ClientConfig {
        ClientConfig(
            models: appConfig.llmModels,
            voices: voices,
            reasoningEfforts: LocalAppConfig.reasoningEfforts,
            providers: .init(stt: sttProvider.name, llm: llmProvider.name, tts: ttsProvider.name)
        )
    }

    private func refreshClientConfig() {
        config = makeClientConfig()
    }

    private func validatedSettings(_ s: SessionSettings) -> SessionSettings {
        var out = s
        if !appConfig.llmModels.contains(out.model) {
            out.model = appConfig.defaultModel
        }
        if !LocalAppConfig.reasoningEfforts.contains(out.reasoningEffort) {
            out.reasoningEffort = appConfig.defaultReasoningEffort
        }
        if !playbackSpeeds.contains(out.playbackSpeed) {
            out.playbackSpeed = 1
        }
        return out
    }

    private func loadVoices() {
        guard hasElevenLabsKey else { return }
        let tts = ttsProvider!
        let allowedIds = appConfig.elevenlabsVoiceIds
        let defaultVoiceId = appConfig.defaultVoiceId
        Task {
            do {
                let list = try await tts.listVoices()
                if !allowedIds.isEmpty {
                    voices = allowedIds.map { id in
                        VoiceOption(id: id, name: list.first(where: { $0.id == id })?.name ?? id)
                    }
                } else if !list.isEmpty {
                    var trimmed = Array(list.prefix(40))
                    if !trimmed.contains(where: { $0.id == defaultVoiceId }) {
                        trimmed.insert(VoiceOption(id: defaultVoiceId, name: "Default voice"), at: 0)
                    }
                    voices = trimmed
                }
                refreshClientConfig()
            } catch {
                // Keep fallback voice list silently; TTS will report errors if synthesis actually fails.
            }
        }
    }

    private func checkMissingKeys() {
        let missing = appConfig.missingKeys
        guard !missing.isEmpty else { return }
        error = AppError(
            code: "missing_keys",
            message: "Missing API keys: \(missing.joined(separator: ", ")).",
            retryable: false,
            help: "Open Settings to enter keys, or add them to .env and rebuild with ./project.py ios-device."
        )
    }

    // MARK: - Audio glue

    @ObservationIgnored private var micChunks = 0

    private func onMicChunk(_ pcm: Data, rms: Float) {
        micChunks += 1
        if micChunks % 40 == 1 { audioLog.info("mic chunk #\(self.micChunks) bytes=\(pcm.count) rms=\(rms) micOn=\(self.micOn)") }
        guard micOn else { return }
        session.handleAudio(pcm)
        level = rms
        let playing = player.isPlaying
        // Instant local ducking while STT confirms whether this is real speech.
        switch vad.update(rms: rms, assistantPlaying: playing) {
        case .start where playing:
            unduckWork?.cancel()
            player.duck()
        case .end:
            unduckWork?.cancel()
            let work = DispatchWorkItem { [weak self] in self?.player.unduck() }
            unduckWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.unduckDelay, execute: work)
        default:
            break
        }
    }

    private func showNotice(_ message: String) {
        noticeWork?.cancel()
        notice = message
        let work = DispatchWorkItem { [weak self] in self?.notice = nil }
        noticeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.noticeSeconds, execute: work)
    }

    // MARK: - Lock screen and headphone controls

    private func setupRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [unowned self] _ in
            self.remotePlay()
            return .success
        }
        center.pauseCommand.addTarget { [unowned self] _ in
            self.pause()
            return .success
        }
        center.togglePlayPauseCommand.addTarget { [unowned self] _ in
            if self.player.isPlaying { self.pause() } else { self.remotePlay() }
            return .success
        }
        center.stopCommand.addTarget { [unowned self] _ in
            self.stop()
            return .success
        }
        for unsupported in [center.nextTrackCommand, center.previousTrackCommand, center.skipForwardCommand, center.skipBackwardCommand] {
            unsupported.isEnabled = false
        }
    }

    /// "Play" from headphones or the lock screen does whatever the main Resume button would.
    private func remotePlay() {
        if state == .paused || (hasSuspended && resting) {
            resume()
        } else if resting, let id = resumableStoppedAnswer {
            playFrom(id)
        } else {
            resume()
        }
    }

    private func updateNowPlaying(playing: Bool) {
        let question = messages.last(where: { $0.role == .user })?.text ?? "Long Voice"
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: question,
            MPMediaItemPropertyArtist: "Long Voice",
            MPNowPlayingInfoPropertyPlaybackRate: playing ? (settings?.playbackSpeed ?? 1) : 0,
        ]
    }

    // MARK: - Persistence

    private func loadSettings() -> SessionSettings? {
        guard let data = defaults.data(forKey: Keys.settings) else { return nil }
        return try? JSONDecoder().decode(SessionSettings.self, from: data)
    }

    private func saveSettings(_ s: SessionSettings) {
        if let data = try? JSONEncoder().encode(s) { defaults.set(data, forKey: Keys.settings) }
    }
}
