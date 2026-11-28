import AVFoundation
import MediaPlayer
import Network
import Observation
import SwiftUI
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
        static let sttEngine = "longvoice.sttEngine"
        static let voiceModel = "longvoice.voiceModel"
    }

    private static let keptMetrics = 5
    private static let noticeSeconds = 4.5
    /// Drop open-air mic chunks briefly on the very first playback onset of a cold voice-processing
    /// engine while Apple's AEC converges (measured ~0.5–1.1 s on iPhone speaker; warm VPIO leaks ~0).
    private static let coldVpioGateSeconds: TimeInterval = 1.15
    /// Keep Live Voice listening after a voice "pause" / "hold on" so the listener can say "continue",
    /// then turn the mic off automatically. Manual Pause tears down immediately.
    private static let voicePauseGraceSeconds: TimeInterval = 30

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
    /// Speech-to-text backend picked in Settings (a device preference, not a conversation setting).
    private(set) var sttEngine: SttEngine
    /// ElevenLabs model picked in Settings (a device preference, like `sttEngine`).
    private(set) var voiceModel: VoiceModel
    /// Progress of installing the on-device speech model, shown in Settings.
    private(set) var onDeviceSpeechStatus: OnDeviceSpeechStatus = .unknown

    @ObservationIgnored private let audio = AudioEngine()
    @ObservationIgnored private lazy var player = SegmentPlayer(audio: audio)
    @ObservationIgnored private var appConfig: LocalAppConfig
    @ObservationIgnored private var sttProvider: (any SttProvider)!
    @ObservationIgnored private var llmProvider: OpenAiLlm!
    @ObservationIgnored private var ttsProvider: ElevenLabsTts!
    @ObservationIgnored private var classifier: OpenAiClassifier!
    @ObservationIgnored private var session: LocalSession!
    @ObservationIgnored private var voices: [VoiceOption] = []
    @ObservationIgnored private var vad = LocalVad()
    @ObservationIgnored private var voicePauseWork: DispatchWorkItem?
    @ObservationIgnored private var noticeWork: DispatchWorkItem?
    @ObservationIgnored private let defaults = UserDefaults.standard
    @ObservationIgnored private let pathMonitor = NWPathMonitor()
    @ObservationIgnored private var lastNetworkSatisfied: Bool?
    @ObservationIgnored private var inBackground = false
    @ObservationIgnored private var bgTaskId: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private var pausedByInterruption = false
    /// True when Live Voice was stopped because the user paused or stopped playback,
    /// so resuming playback brings Live Voice back automatically.
    @ObservationIgnored private var resumeLiveOnResume = false

    init() {
        appConfig = LocalAppConfig.load()
        sttEngine = UserDefaults.standard.string(forKey: Keys.sttEngine).flatMap(SttEngine.init) ?? .assemblyAi
        voiceModel = UserDefaults.standard.string(forKey: Keys.voiceModel).flatMap(VoiceModel.init)
            ?? VoiceModel(rawValue: appConfig.elevenlabsModelId) ?? .multilingualV2
        rebuildProviders()
        if sttEngine == .apple { prepareOnDeviceSpeech() }

        player.report = { [unowned self] in self.session.onPlayback($0) }
        player.onPlayingChange = { [unowned self] playing in
            self.syncPlaybackToSession()
            self.updateNowPlaying()
        }
        player.onAudioOnset = { [unowned self] reason in
            self.onAudioOnset(reason: reason)
        }
        audio.onMicChunk = { [unowned self] in self.onMicChunk($0, rms: $1) }
        audio.onRouteChange = { [unowned self] _ in
            self.syncPlaybackToSession()
        }
        audio.onVpioCold = { [unowned self] in
            self.vpioNeedsConvergence = true
        }
        audio.onInterruption = { [unowned self] in
            if self.player.isPlaying {
                self.pausedByInterruption = true
                self.pause()
            }
        }
        audio.onInterruptionEnded = { [unowned self] shouldResume in
            if self.micOn { self.session.ensureSttConnected() }
            if self.pausedByInterruption {
                self.pausedByInterruption = false
                if shouldResume { self.resume() }
            }
        }
        audio.onOutputLost = { [unowned self] in if self.player.isPlaying { self.pause() } }
    }

    /// Call once at launch.
    func start() {
        _ = player // wire the engine rebuild hooks before the engine first starts
        audio.start()
        setupRemoteCommands()
        startNetworkMonitor()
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
    var missingKeys: [String] { appConfig.missingKeys(sttEngine: sttEngine) }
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
        if !missingKeys.isEmpty {
            checkMissingKeys()
            return
        }
        // The simulator's fake mic needs no permission (see FakeMic).
        let micAllowed = FakeMic.config != nil ? true : await requestMicPermission()
        guard micAllowed else {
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
        resumeLiveOnResume = false
        micOn = true
        updateBackgroundExecution()
        updateNowPlaying()
        await session.startListening()
    }

    func endLive() {
        cancelVoicePauseGrace()
        resumeLiveOnResume = false
        micOn = false
        partial = ""
        level = 0
        coldGateUntil = 0
        try? audio.setLive(false)
        session.endSession()
        updateBackgroundExecution()
        updateNowPlaying()
    }

    /// Send a typed question or follow-up.
    func submitText(_ text: String) {
        audio.ensureRunning()
        session.submitText(text)
    }

    func pause() {
        cancelVoicePauseGrace()
        player.pause()
        session.userPause()
        suspendLiveForPlaybackControl()
    }

    func resume() {
        cancelVoicePauseGrace()
        restoreLiveIfNeeded()
        session.userResume()
    }

    /// Read an answer aloud from the sentence starting at `wordIndex`, or with no index, from where
    /// the listener stopped hearing it.
    func playFrom(_ messageId: String, wordIndex: Int? = nil) {
        cancelVoicePauseGrace()
        restoreLiveIfNeeded()
        audio.ensureRunning()
        session.playFrom(messageId: messageId, wordIndex: wordIndex)
    }

    /// Start over: silence playback, wipe the transcript and start a fresh local session (settings carry over).
    func resetSession() {
        let keepMic = micOn
        let currentSettings = settings ?? appConfig.defaultSettings
        cancelVoicePauseGrace()
        resumeLiveOnResume = false
        coldGateUntil = 0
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
        updateBackgroundExecution()
        updateNowPlaying()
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

    /// Switch speech-to-text engines. Takes effect immediately, even mid-conversation.
    func setSttEngine(_ engine: SttEngine) {
        guard engine != sttEngine else { return }
        sttEngine = engine
        defaults.set(engine.rawValue, forKey: Keys.sttEngine)
        sttProvider = makeSttProvider()
        refreshClientConfig()
        if error?.code == "missing_keys" { error = nil }
        checkMissingKeys()
        if engine == .apple { prepareOnDeviceSpeech() }
        session.replaceSttProvider(sttProvider)
    }

    /// Switch ElevenLabs models. Sentences already voiced keep the old model; the next one uses the new.
    func setVoiceModel(_ model: VoiceModel) {
        guard model != voiceModel else { return }
        voiceModel = model
        defaults.set(model.rawValue, forKey: Keys.voiceModel)
        session.voiceModel = model
    }

    /// Ask for permission and download the on-device model ahead of the first live turn.
    private func prepareOnDeviceSpeech() {
        guard onDeviceSpeechStatus != .preparing, onDeviceSpeechStatus != .ready else { return }
        onDeviceSpeechStatus = .preparing
        Task {
            do {
                try await AppleSpeechStt.prepare()
                onDeviceSpeechStatus = .ready
            } catch {
                onDeviceSpeechStatus = .failed(error.localizedDescription)
            }
        }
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
        if keepMic && missingKeys.isEmpty {
            Task { await session.startListening() }
        }
    }

    /// Tracks foreground/background transitions so conversations keep working when locked or minimized.
    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            inBackground = false
            endBackgroundTask()
            audio.ensureRunning()
            if micOn {
                session.ensureSttConnected()
            } else if resumeLiveOnResume && busy {
                restoreLiveIfNeeded()
            }
        case .background, .inactive:
            inBackground = true
        @unknown default:
            break
        }
        updateBackgroundExecution()
        updateNowPlaying()
    }

    private func startNetworkMonitor() {
        pathMonitor.pathUpdateHandler = { [weak self] path in
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self else { return }
                let wasSatisfied = self.lastNetworkSatisfied
                self.lastNetworkSatisfied = satisfied
                if satisfied && wasSatisfied == false && self.micOn {
                    self.session.onNetworkRestored()
                }
            }
        }
        pathMonitor.start(queue: .main)
    }

    private func updateBackgroundExecution() {
        // Keep the audio session alive while waiting for an answer with the mic off (thinking/preparing).
        audio.setKeepAlive(!micOn && busy)
        if inBackground && (micOn || busy) {
            beginBackgroundTaskIfNeeded()
        } else {
            endBackgroundTask()
        }
    }

    private func beginBackgroundTaskIfNeeded() {
        guard bgTaskId == .invalid else { return }
        bgTaskId = UIApplication.shared.beginBackgroundTask(withName: "LongVoiceConversation") { [weak self] in
            Task { @MainActor [weak self] in self?.endBackgroundTask() }
        }
    }

    private func endBackgroundTask() {
        guard bgTaskId != .invalid else { return }
        let id = bgTaskId
        bgTaskId = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }

    /// Stop Live Voice (mic + STT) when playback is paused or stopped, remembering to bring it back on resume.
    private func suspendLiveForPlaybackControl() {
        cancelVoicePauseGrace()
        guard micOn else { return }
        resumeLiveOnResume = true
        micOn = false
        partial = ""
        level = 0
        coldGateUntil = 0
        try? audio.setLive(false)
        session.endSession()
        updateBackgroundExecution()
        updateNowPlaying()
    }

    /// Keep Live Voice active for a short grace window after a voice "pause"/"hold on" so
    /// saying "continue" works hands-free, then tear down as usual.
    private func scheduleVoicePauseGrace() {
        guard voicePauseWork == nil else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.voicePauseWork = nil
            guard self.state == .paused && self.micOn else { return }
            audioLog.info("voice_pause_grace_expired")
            self.suspendLiveForPlaybackControl()
        }
        voicePauseWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.voicePauseGraceSeconds, execute: work)
    }

    private func cancelVoicePauseGrace() {
        voicePauseWork?.cancel()
        voicePauseWork = nil
    }

    /// Restore Live Voice when resuming playback after a pause or stop.
    private func restoreLiveIfNeeded() {
        guard resumeLiveOnResume, !micOn, missingKeys.isEmpty else { return }
        if AVAudioApplication.shared.recordPermission == .granted || FakeMic.config != nil {
            do {
                try audio.setLive(true)
                resumeLiveOnResume = false
                vad = LocalVad()
                micOn = true
                updateBackgroundExecution()
                updateNowPlaying()
                Task { await session.startListening() }
            } catch {
                // If iOS blocks starting the mic while backgrounded/locked, let playback resume
                // and automatically restore Live Voice once the app returns to the foreground.
                if !inBackground {
                    resumeLiveOnResume = false
                    self.error = AppError(code: "mic_unavailable", message: "The microphone couldn't start.", retryable: true,
                                          help: "Another app may be using it. Tap Retry.")
                }
            }
        } else {
            resumeLiveOnResume = false
            Task { await startLive() }
        }
    }

    // MARK: - Provider & Session setup

    private func rebuildProviders(preservingSettings: SessionSettings? = nil) {
        sttProvider = makeSttProvider()
        llmProvider = OpenAiLlm(
            apiKey: appConfig.openaiApiKey,
            baseURL: appConfig.openaiBaseUrl,
            idleTimeoutMs: appConfig.llmIdleTimeoutMs,
            webSearchContextSize: appConfig.llmWebSearchContextSize
        )
        ttsProvider = ElevenLabsTts(
            apiKey: appConfig.elevenlabsApiKey,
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
        s.voiceModel = voiceModel
        s.onState = { [unowned self] st, suspended, act in
            self.state = st
            self.hasSuspended = suspended
            self.activity = act
            if st == .paused && self.micOn {
                self.scheduleVoicePauseGrace()
            } else if st != .paused {
                self.cancelVoicePauseGrace()
            }
            // Pausing turns Live Voice off; any way back to an answer (a typed "continue" or question,
            // not just the Resume button) turns it back on. No-op unless a pause or stop turned it off.
            if [.processing, .generating, .speaking].contains(st) { self.restoreLiveIfNeeded() }
            self.updateBackgroundExecution()
            self.updateNowPlaying()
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
        s.onPlaybackStopped = { [unowned self] in
            if self.micOn { self.suspendLiveForPlaybackControl() }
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
        syncPlaybackToSession()
    }

    private func makeSttProvider() -> any SttProvider {
        switch sttEngine {
        case .assemblyAi:
            AssemblyAiStt(
                apiKey: appConfig.assemblyaiApiKey,
                speechModel: appConfig.assemblyaiSpeechModel,
                mode: appConfig.sttTurnMode,
                minTurnSilenceMs: appConfig.sttMinTurnSilenceMs,
                maxTurnSilenceMs: appConfig.sttMaxTurnSilenceMs
            )
        case .apple:
            // Same pause that ends a turn with AssemblyAI's confident turn detection.
            AppleSpeechStt(minTurnSilenceMs: appConfig.sttMinTurnSilenceMs, maxTurnSilenceMs: appConfig.sttMaxTurnSilenceMs)
        }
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
        let missing = missingKeys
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
    @ObservationIgnored private var vpioNeedsConvergence = true
    @ObservationIgnored private var coldGateUntil: TimeInterval = 0

    private func syncPlaybackToSession() {
        guard let session else { return }
        session.setAssistantPlaying(player.isPlaying && audio.openAirRoute)
    }

    private func onAudioOnset(reason: String) {
        guard audio.live else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let shouldGate = audio.openAirRoute && vpioNeedsConvergence && !vad.speaking
        if shouldGate {
            coldGateUntil = now + Self.coldVpioGateSeconds
        }
        audioLog.info("onset_start reason=\(reason, privacy: .public) openAir=\(self.audio.openAirRoute) cold=\(self.vpioNeedsConvergence) gate=\(shouldGate) state=\(self.state.rawValue, privacy: .public)")
    }

    private func onMicChunk(_ pcm: Data, rms: Float) {
        micChunks += 1
        if micChunks % 40 == 1 { audioLog.info("mic chunk #\(self.micChunks) bytes=\(pcm.count) rms=\(rms) micOn=\(self.micOn)") }
        guard micOn else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let playing = player.isPlaying
        let openAir = audio.openAirRoute
        if coldGateUntil > 0 && now >= coldGateUntil {
            coldGateUntil = 0
            if playing { vpioNeedsConvergence = false }
        }
        if openAir && playing && now < coldGateUntil {
            level = 0
            return
        }
        session.handleAudio(pcm)
        level = rms
        _ = vad.update(rms: rms, assistantPlaying: playing && openAir)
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
        // Headphone/lock-screen Stop pauses, matching the app, which has no Stop button.
        center.stopCommand.addTarget { [unowned self] _ in
            self.pause()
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

    private func updateNowPlaying() {
        if !micOn && state == .idle && messages.isEmpty {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            return
        }
        let question = messages.last(where: { $0.role == .user })?.text ?? "Long Voice"
        let status = searching ? "Searching the web…" : state.label
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: question,
            MPMediaItemPropertyArtist: "Long Voice · \(status)",
            MPNowPlayingInfoPropertyPlaybackRate: player.isPlaying ? (settings?.playbackSpeed ?? 1) : 0,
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
