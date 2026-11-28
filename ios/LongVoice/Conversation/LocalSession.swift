import Foundation
import os

private let sessionLog = Logger(subsystem: "dev.longvoice.LongVoice", category: "session")

/// In-app conversation orchestrator. Owns STT, LLM, classifier, TTS, conversation state,
/// active/suspended responses, and playback epoch tracking.
/// Runs on MainActor so UI and audio stay lock-free.
@MainActor
final class LocalSession {
    enum RetryAction {
        case stt
        case llm(ResponseRun)
        case tts(ResponseRun)
        case none
    }

    // Direct callbacks into AppModel / SegmentPlayer (replaces WebSocket transport).
    var onState: (SessionState, Bool, SessionActivity?) -> Void = { _, _, _ in }
    var onPartial: (String) -> Void = { _ in }
    var onMessage: (ConversationMessage) -> Void = { _ in }
    var onMessageRemoved: (String) -> Void = { _ in }
    var onPlaybackReset: (_ epoch: Int, _ paused: Bool) -> Void = { _, _ in }
    var onPlaybackPause: (_ epoch: Int) -> Void = { _ in }
    var onPlaybackResume: (_ epoch: Int, _ fromSegmentStart: Bool) -> Void = { _, _ in }
    var onPlaybackStopped: () -> Void = {}
    var onEnqueueSegment: (SegmentHeader, Data) -> Void = { _, _ in }
    var onSettings: (SessionSettings) -> Void = { _ in }
    var onError: (ErrorInfo) -> Void = { _ in }
    var onErrorCleared: () -> Void = {}
    var onNotice: (String) -> Void = { _ in }
    var onMetrics: (TurnMetrics) -> Void = { _ in }

    private let appConfig: LocalAppConfig
    private var sttProvider: any SttProvider
    private let llmProvider: any LlmProvider
    private let ttsProvider: any TtsProvider
    /// Set by the app from Settings; applies to the next sentence synthesized.
    var voiceModel: VoiceModel = .multilingualV2
    /// Backoff between speech-recognition reconnect attempts before giving up with an error, so
    /// Wi-Fi/cellular handoffs while locked recover on their own. Tests shorten it.
    var sttReconnectDelaysMs: [UInt64] = [500, 1_500, 3_000, 5_000]
    private let classifier: any IntentClassifier
    private let clientConfigProvider: () -> ClientConfig

    private(set) var messages: [ConversationMessage] = []
    private(set) var settings: SessionSettings
    private(set) var active: ResponseRun?
    private(set) var suspended: ResponseRun?
    private(set) var epoch = 0

    private var ctx = MachineContext()
    private var activity: SessionActivity?
    private var stt: SttStream?
    private var sttOpeningTask: Task<Void, Error>?
    private var sttReconnectTask: Task<Void, Never>?
    private var finals: [String] = []
    /// Whether the assistant is currently playing over an open-air route (forwarded to STT).
    private var assistantPlaying = false
    private var interruptTimer: Timer?
    private var utteranceSeq = 0
    private var utteranceInFlight = false
    private var clientHeld = false
    private var pendingRetry: RetryAction?
    private var stateBeforeError: SessionState?
    private var messageTimers: [String: Timer] = [:]
    private var destroyed = false

    init(
        appConfig: LocalAppConfig,
        initialSettings: SessionSettings,
        sttProvider: any SttProvider,
        llmProvider: any LlmProvider,
        ttsProvider: any TtsProvider,
        classifier: any IntentClassifier,
        clientConfigProvider: @escaping () -> ClientConfig
    ) {
        self.appConfig = appConfig
        self.settings = initialSettings
        self.sttProvider = sttProvider
        self.llmProvider = llmProvider
        self.ttsProvider = ttsProvider
        self.classifier = classifier
        self.clientConfigProvider = clientConfigProvider
    }

    var state: SessionState { ctx.state }
    var micActive: Bool { ctx.micActive }
    var hasSuspended: Bool { suspended != nil }

    func destroy() {
        destroyed = true
        if let active { cancelRun(active) }
        if let suspended { cancelRun(suspended) }
        closeStt()
        clearInterruptTimer()
        for t in messageTimers.values { t.invalidate() }
        messageTimers.removeAll()
    }

    // MARK: - Controls & Input

    func startListening() async {
        guard !destroyed else { return }
        if !ctx.micActive { dispatch(.micOn) }
        do {
            try await openStt()
        } catch {
            if isCancellationError(error) || destroyed || !ctx.micActive { return }
            fail(
                ErrorInfo(code: "stt_failed", message: "Speech recognition is unavailable. \(error.localizedDescription)", retryable: true),
                retry: .stt
            )
        }
    }

    func ensureSttConnected() {
        guard ctx.micActive, !destroyed, stt == nil, sttOpeningTask == nil, sttReconnectTask == nil else { return }
        Task { await startListening() }
    }

    /// Switch speech-to-text engines mid-conversation: drop the current stream (and any
    /// half-heard utterance) and reconnect with the new engine if the mic is live.
    func replaceSttProvider(_ provider: any SttProvider) {
        guard !destroyed else { return }
        closeStt()
        sttProvider = provider
        clearSttTurn()
        onPartial("")
        if ctx.state == .error, case .stt = pendingRetry {
            Task { await retry() }
            return
        }
        ensureSttConnected()
    }

    /// Called when network connectivity returns (e.g. Wi-Fi ↔ cellular handoff while screen is locked).
    func onNetworkRestored() {
        guard ctx.micActive, !destroyed else { return }
        if ctx.state == .error, case .stt = pendingRetry {
            Task { await retry() }
            return
        }
        ensureSttConnected()
    }

    func endSession() {
        guard !destroyed else { return }
        closeStt()
        clearSttTurn()
        onPartial("")
        if ctx.state == .interrupted && !utteranceInFlight {
            resolveIgnoredInterruption()
        }
        // A speech-recognition error is moot once the mic is off. Dismissing it would rest in idle with an
        // answer still held, so an answer in progress lands on Paused instead, ready for Resume.
        if case .stt = pendingRetry {
            pendingRetry = nil
            onErrorCleared()
            if active != nil { dispatch(.retry(target: .paused)) } else { dispatch(.dismissError) }
        }
        dispatch(.micOff)
    }

    /// A typed question or follow-up. Handled like speech, except it skips the echo and backchannel
    /// filters (it can't be the assistant's own voice) and is never ignored.
    func submitText(_ raw: String) {
        guard !destroyed else { return }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        Task { await onUtterance(text, source: .text) }
    }

    func handleAudio(_ pcm: Data) {
        guard !destroyed else { return }
        stt?.sendAudio(pcm)
    }

    func setAssistantPlaying(_ playing: Bool) {
        guard playing != assistantPlaying else { return }
        assistantPlaying = playing
        stt?.setAssistantPlaying(playing)
    }

    func userPause() {
        guard !destroyed else { return }
        if active != nil && [.processing, .generating, .speaking, .interrupted].contains(ctx.state) {
            pausePlayback()
        }
    }

    func userResume() {
        guard !destroyed else { return }
        let s = ctx.state
        if active != nil && (s == .paused || s == .interrupted) {
            resumeActive(fromSegmentStart: false)
            return
        }
        if active == nil && suspended != nil && (s == .listening || s == .idle) {
            resumeSuspended()
        }
    }

    func stopAll() {
        guard !destroyed else { return }
        supersedeUtterances()
        clearInterruptTimer()
        activity = nil
        if let active { cancelRun(active) }
        if let suspended { cancelRun(suspended) }
        pendingRetry = nil
        newEpoch(paused: false)
        if ctx.state == .error {
            onErrorCleared()
            dispatch(.dismissError)
        } else {
            dispatch(.stop)
        }
        sendState()
        onPlaybackStopped()
    }

    func playFrom(messageId: String, wordIndex: Int?) {
        guard !destroyed else { return }
        guard let msg = messages.first(where: { $0.id == messageId && $0.role == .assistant }),
              !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        supersedeUtterances()
        clearInterruptTimer()
        if ctx.state == .error {
            pendingRetry = nil
            onErrorCleared()
            dispatch(.dismissError)
        }

        let run: ResponseRun
        if active?.assistantMessageId == messageId, let a = active {
            run = a
        } else if suspended?.assistantMessageId == messageId, let s = suspended {
            run = s
            suspended = nil
            run.suspended = false
        } else {
            run = replayRun(msg)
        }

        if let current = active, current !== run { cancelRun(current) }
        run.ttsTask?.cancel()
        run.seekToWord(wordIndex ?? countWords(msg.heardText ?? ""))
        run.cancelled = false
        // Asked to play it, so it's no longer a question in progress: speech during the lead-in must not
        // merge into (and rewrite) its question.
        run.heardOnce = true
        active = run
        updateMessage(run, status: .streaming)
        newEpoch(paused: false)
        // Its generation died (e.g. while on hold): restart it, or playback drains what's buffered and sticks.
        if run.generationError != nil && !run.generating {
            startGenerate(run, mode: .continue)
        }
        dispatch(.resume(target: workTarget(run)))
        sendState()
        pump()
    }

    func applySettings(_ patch: SettingsPatch) {
        guard !destroyed else { return }
        let cfg = clientConfigProvider()
        var s = settings
        if let model = patch.model, cfg.models.contains(model) { s.model = model }
        if let effort = patch.reasoningEffort, cfg.reasoningEfforts.contains(effort) { s.reasoningEffort = effort }
        if let voiceId = patch.voiceId, !voiceId.isEmpty {
            if cfg.voices.isEmpty || cfg.voices.contains(where: { $0.id == voiceId }) {
                s.voiceId = voiceId
            }
        }
        if let depth = patch.depth { s.depth = depth }
        if let speed = patch.playbackSpeed, playbackSpeeds.contains(speed) { s.playbackSpeed = speed }
        if let show = patch.showTranscript { s.showTranscript = show }
        if let webSearch = patch.webSearch { s.webSearch = webSearch }

        let voiceChanged = s.voiceId != settings.voiceId
        settings = s
        onSettings(s)
        if voiceChanged { switchVoiceLive() }
        pump()
    }

    func retry() async {
        guard !destroyed, let r = pendingRetry, ctx.state == .error else { return }
        pendingRetry = nil
        onErrorCleared()

        switch r {
        case .stt:
            do {
                try await openStt()
            } catch {
                fail(
                    ErrorInfo(code: "stt_failed", message: "Speech recognition is still unavailable. \(error.localizedDescription)", retryable: true),
                    retry: r
                )
                return
            }
            recoverFromError()

        case let .llm(run):
            guard run === active else {
                recoverFromError()
                return
            }
            updateMessage(run, status: .streaming)
            recoverFromError()
            startGenerate(run, mode: run.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .fresh : .continue)

        case .tts:
            recoverFromError()
            pump()

        case .none:
            recoverFromError()
        }
    }

    func onClientError(code: String) {
        if code == "mic_denied" || code == "mic_lost" {
            closeStt()
            if ctx.micActive {
                if ctx.state == .listening || ctx.state == .interrupted {
                    dispatch(.micOff)
                } else {
                    ctx.micActive = false
                    sendState()
                }
            }
        }
    }

    // MARK: - Playback reports from SegmentPlayer

    func onPlayback(_ report: PlaybackReport) {
        guard !destroyed else { return }
        switch report {
        case let .started(ep, segId, offsetMs, durationMs):
            guard ep == epoch, let run = active, let seg = run.segments.first(where: { $0.id == segId }), seg.status != .played else { return }
            seg.status = .playing
            seg.playedOffsetMs = Double(offsetMs)
            run.heardOnce = true
            if let d = durationMs, d > 0 { seg.durationMs = Double(d) }
            if run.resumeFrom?.index == seg.index { run.resumeFrom = nil }
            if run.metrics.firstAudioPlayedMs == nil {
                run.metrics.firstAudioPlayedMs = Date().timeIntervalSince(run.turnEndedAt) * 1_000
                onMetrics(run.metrics)
            }
            if ctx.state == .generating { dispatch(.audioStarted) }
            scheduleMessageUpdate(run)
            pump()

        case let .progress(ep, segId, offsetMs):
            guard ep == epoch, let run = active, let seg = run.segments.first(where: { $0.id == segId }), seg.status != .played else { return }
            seg.status = .playing
            seg.playedOffsetMs = Double(offsetMs)
            scheduleMessageUpdate(run)
            pump()

        case let .ended(ep, segId, durationMs):
            guard ep == epoch, let run = active, let seg = run.segments.first(where: { $0.id == segId }), seg.status != .played else { return }
            seg.status = .played
            seg.heard = true // (a decode error, below, moves the cursor on without this)
            if let d = durationMs, d > 0 { seg.durationMs = Double(d) }
            seg.playedOffsetMs = seg.durationMs ?? seg.playedOffsetMs
            seg.audio = nil // free memory once played
            updateMessage(run, syncText: !isTextFrozen(run))
            checkFinished(run)
            pump()

        case let .error(ep, segId, message):
            guard ep == epoch, let run = active, let seg = run.segments.first(where: { $0.id == segId }), seg.status != .played else { return }
            sessionLog.error("playback_error: \(message, privacy: .public)")
            onNotice("A piece of audio could not be played and was skipped.")
            seg.status = .played
            seg.playedOffsetMs = seg.durationMs ?? seg.playedOffsetMs
            seg.audio = nil
            updateMessage(run, syncText: !isTextFrozen(run))
            checkFinished(run)
            pump()
        }
    }

    // MARK: - STT

    private func openStt() async throws {
        if stt != nil { return }
        if let existing = sttOpeningTask {
            try await existing.value
            return
        }
        let task = Task { [weak self] () throws in
            guard let self else { return }
            defer { self.sttOpeningTask = nil }
            let stream = try await self.sttProvider.open(events: SttEvents(
                onSpeechStarted: nil,
                onPartial: { [weak self] t in self?.onSttPartial(t) },
                onFinal: { [weak self] t in self?.onSttFinal(t) },
                onEndOfTurn: { [weak self] in self?.onSttEndOfTurn() },
                onError: { [weak self] e in
                    Task { @MainActor in await self?.onSttError(e) }
                }
            ))
            if !self.ctx.micActive || self.destroyed {
                stream.close()
                return
            }
            stream.setAssistantPlaying(self.assistantPlaying)
            self.stt = stream
        }
        sttOpeningTask = task
        try await task.value
    }

    private func closeStt() {
        sttReconnectTask?.cancel()
        sttReconnectTask = nil
        sttOpeningTask?.cancel()
        sttOpeningTask = nil
        stt?.close()
        stt = nil
    }

    private func onSttError(_ err: Error) async {
        stt = nil
        guard ctx.micActive, !destroyed else { return }
        sessionLog.error("stt_error: \(err.localizedDescription, privacy: .public)")
        // Retry with short backoff so Wi-Fi/cellular handoffs while locked recover automatically.
        sttReconnectTask?.cancel()
        sttReconnectTask = Task { [weak self] in
            guard let self else { return }
            defer { self.sttReconnectTask = nil }
            for delay in self.sttReconnectDelaysMs {
                guard self.ctx.micActive, !self.destroyed, !Task.isCancelled else { return }
                do {
                    try await Task.sleep(for: .milliseconds(delay))
                    guard self.ctx.micActive, !self.destroyed, !Task.isCancelled else { return }
                    try await self.openStt()
                    sessionLog.info("stt_reconnected")
                    return
                } catch {
                    if Task.isCancelled || self.destroyed || !self.ctx.micActive { return }
                    sessionLog.error("stt_reconnect_attempt_failed: \(error.localizedDescription, privacy: .public)")
                }
            }
            guard self.ctx.micActive, !self.destroyed, !Task.isCancelled else { return }
            self.fail(
                ErrorInfo(code: "stt_failed", message: "Speech recognition connection lost.", retryable: true),
                retry: .stt
            )
        }
    }

    private func onSttPartial(_ text: String) {
        let full = (finals + [text]).joined(separator: " ")
        onPartial(full)
        maybeInterrupt(full)
    }

    private func onSttFinal(_ text: String) {
        finals.append(text)
        let full = finals.joined(separator: " ")
        onPartial(full)
        maybeInterrupt(full)
    }

    private func onSttEndOfTurn() {
        let text = finals.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        sessionLog.info("stt_turn state=\(self.ctx.state.rawValue, privacy: .public) text=\(text, privacy: .public)")
        clearSttTurn()
        onPartial("")
        if !text.isEmpty {
            Task { await onUtterance(text) }
        } else if ctx.state == .interrupted && !utteranceInFlight {
            resolveIgnoredInterruption()
        }
    }

    private func clearSttTurn() {
        finals.removeAll()
    }

    // MARK: - Interruptions

    /// Longest utterance passed on to the model.
    private static let maxUtteranceChars = 4_000

    private func maybeInterrupt(_ text: String) {
        guard !text.isEmpty else { return }
        let s = ctx.state
        if s == .interrupted {
            armInterruptTimer()
            return
        }
        guard [.processing, .generating, .speaking, .paused].contains(s) else { return }
        guard isSubstantive(text) else { return }
        if matchCommand(text) == nil && isEchoOfPlayback(text) {
            sessionLog.info("interrupt_skipped_echo state=\(s.rawValue, privacy: .public) text=\(text, privacy: .public)")
            return
        }
        sessionLog.info("interrupt_begin state=\(s.rawValue, privacy: .public) text=\(text, privacy: .public)")
        beginInterruption()
    }

    /// Speaker echo is only possible while audio is audible, and control commands are exempt (checked by
    /// callers): "hold on" must pause even if the answer just said those words.
    private func isEchoOfPlayback(_ text: String) -> Bool {
        guard let active else { return false }
        let audible = ctx.state == .speaking || (ctx.state == .interrupted && ctx.beforeInterrupt == .speaking)
        return audible && isLikelyEcho(text, recentAssistantText: active.recentlySpokenText())
    }

    private func beginInterruption() {
        guard dispatch(.speechDetected) else { return }
        if let active { cancelMessageTimer(for: active) }
        holdClient()
        armInterruptTimer()
    }

    private func armInterruptTimer() {
        clearInterruptTimer()
        let timeout = TimeInterval(appConfig.interruptionTimeoutMs) / 1_000.0
        interruptTimer = Timer.scheduledTimer(withTimeInterval: timeout, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.ctx.state == .interrupted, !self.utteranceInFlight else { return }
                self.clearSttTurn()
                self.onPartial("")
                self.resolveIgnoredInterruption()
            }
        }
    }

    private func clearInterruptTimer() {
        interruptTimer?.invalidate()
        interruptTimer = nil
    }

    private func resolveIgnoredInterruption() {
        clearInterruptTimer()
        guard ctx.state == .interrupted else { return }
        if ctx.beforeInterrupt == .paused || active == nil {
            dispatch(.interruptionIgnored)
            if let active { updateMessage(active) }
            return
        }
        guard let active else { return }
        releaseClient(fromSegmentStart: false)
        dispatch(.resume(target: workTarget(active)))
        updateMessage(active)
        pump()
    }

    private enum UtteranceSource { case voice, text }

    private func onUtterance(_ rawText: String, source: UtteranceSource = .voice) async {
        let text = String(rawText.prefix(Self.maxUtteranceChars))
        utteranceSeq += 1
        let token = utteranceSeq
        clearInterruptTimer()
        let run = active

        if source == .voice && !isSubstantive(text) {
            if ctx.state == .interrupted { resolveIgnoredInterruption() }
            return
        }
        if ctx.state == .error, case .stt = pendingRetry { return }

        if let command = matchCommand(text) {
            applyCommand(command, source: source, text: text)
            return
        }
        if source == .voice && isEchoOfPlayback(text) {
            if ctx.state == .interrupted { resolveIgnoredInterruption() }
            return
        }

        // Nothing of the current response has ever played: the user is still forming their question.
        // Merge and regenerate. (Sticky, so replaying an old answer from its first sentence never merges.)
        if let run, !run.heardOnce {
            mergeIntoCurrentTurn(run, text: text)
            return
        }

        if run == nil && suspended == nil {
            startTurn(text: text, kind: .answer)
            return
        }

        if run != nil && ctx.state != .interrupted && ctx.state != .paused {
            beginInterruption()
        }

        utteranceInFlight = true
        let intent = await classify(text: text)
        if token == utteranceSeq { utteranceInFlight = false }
        guard token == utteranceSeq, !destroyed else { return }
        sessionLog.info("interruption intent=\(intent.rawValue, privacy: .public)")

        switch intent {
        case .ignore:
            // Typing something is deliberate, so treat it as a follow-up rather than dropping it.
            if source == .text { startClarification(text); return }
            if ctx.state == .interrupted { resolveIgnoredInterruption() }
        case .pause:
            applyCommand(.pause, source: source, text: text)
        case .resume:
            applyCommand(.resume, source: source, text: text)
        case .stop:
            applyCommand(.stop, source: source, text: text)
        case .clarification:
            startClarification(text)
        case .redirect:
            startTurn(text: text, kind: .answer)
        }
    }

    /// Classify an utterance against what the listener is engaged with: the answer playing now or, with
    /// nothing playing, the latest exchange (e.g. a finished clarification while the original answer waits
    /// on hold), not the on-hold answer's original question.
    private func classify(text: String) async -> InterruptionIntent {
        let question: String
        let heard: String
        let status: String
        if let run = active {
            question = messages.first(where: { $0.id == run.userMessageId })?.text ?? ""
            heard = run.heardText()
            status = (ctx.state == .paused || ctx.beforeInterrupt == .paused)
                ? "The assistant's answer is paused."
                : "The assistant was in the middle of speaking its answer."
        } else {
            let ai = messages.lastIndex(where: { $0.role == .assistant })
            let answer = ai.map { messages[$0] }
            question = messages[..<(ai ?? 0)].last(where: { $0.role == .user })?.text ?? ""
            heard = answer.map { $0.heardContent ?? ($0.status == .complete ? $0.text : ($0.heardText ?? "")) } ?? ""
            status = "The assistant finished speaking."
        }
        let req = ClassifyRequest(
            utterance: text,
            originalQuestion: String(question.prefix(600)),
            recentlyHeard: String(heard.suffix(400)),
            assistantStatus: status,
            hasSuspended: suspended != nil && suspended !== active
        )
        do {
            return try await classifier.classify(req)
        } catch {
            sessionLog.info("classifier_fallback: \(error.localizedDescription, privacy: .public)")
            return heuristicIntent(text)
        }
    }

    private func applyCommand(_ cmd: ControlCommand, source: UtteranceSource, text: String) {
        let run = active
        let s = ctx.state
        switch cmd {
        case .pause:
            if run != nil { pausePlayback() }
            else if s == .interrupted { resolveIgnoredInterruption() }
        case .resume:
            if run != nil && (s == .paused || (s == .interrupted && ctx.beforeInterrupt == .paused)) {
                // A spoken "continue" restarts the sentence (the listener's own voice talked over it);
                // a typed one resumes in place, matching the Resume button.
                resumeActive(fromSegmentStart: source == .voice)
                return
            }
            if suspended != nil {
                resumeSuspended()
                return
            }
            if run != nil && s == .interrupted {
                resolveIgnoredInterruption()
                return
            }
            if run != nil { return }
            startTurn(text: text, kind: .answer)
        case .stop:
            if run != nil || suspended != nil { stopAll() }
            else if s == .interrupted { resolveIgnoredInterruption() }
        }
    }

    private func pausePlayback() {
        clearInterruptTimer()
        holdClient()
        dispatch(.pause)
        if let active { updateMessage(active) }
    }

    private func resumeActive(fromSegmentStart: Bool) {
        guard let run = active else { return }
        clearInterruptTimer()
        releaseClient(fromSegmentStart: fromSegmentStart)
        dispatch(.resume(target: workTarget(run)))
        pump()
    }

    // MARK: - Turns & Generation

    private enum GenerateMode { case fresh, `continue` }

    private func startTurn(text: String?, kind: ResponseKind, existingUserMessage: ConversationMessage? = nil) {
        clearInterruptTimer()
        if kind == .answer, let suspended { cancelRun(suspended) }
        if let active { cancelRun(active) }
        if ctx.state == .error {
            pendingRetry = nil
            onErrorCleared()
        }

        let userMsg = existingUserMessage ?? addMessage(role: .user, text: text ?? "", status: .complete)
        let run = ResponseRun(kind: kind, userMessageId: userMsg.id, assistantMessageId: "", turnEndedAt: Date())
        let assistant = addMessage(role: .assistant, text: "", status: .streaming, responseId: run.id, kind: kind.rawValue)
        run.assistantMessageId = assistant.id
        active = run
        newEpoch(paused: false)
        dispatch(.turnSubmitted)
        startGenerate(run, mode: .fresh)
    }

    private func mergeIntoCurrentTurn(_ run: ResponseRun, text: String) {
        guard let idx = messages.firstIndex(where: { $0.id == run.userMessageId }) else {
            startTurn(text: text, kind: run.kind)
            return
        }
        messages[idx].text = "\(messages[idx].text) \(text)".trimmingCharacters(in: .whitespacesAndNewlines)
        let updated = messages[idx]
        onMessage(updated)
        cancelRun(run, remove: true)
        startTurn(text: nil, kind: run.kind, existingUserMessage: updated)
    }

    private func startClarification(_ text: String) {
        if let run = active {
            if run.kind == .clarification && suspended != nil {
                cancelRun(run)
            } else {
                if let suspended { cancelRun(suspended) }
                suspendRun(run)
            }
        }
        startTurn(text: text, kind: .clarification)
    }

    private func suspendRun(_ run: ResponseRun) {
        run.ttsTask?.cancel()
        cancelMessageTimer(for: run)
        updateMessage(run, status: .suspended, heardText: run.heardText(), syncText: false)
        run.prepareResume(fromSegmentStart: true)
        run.suspended = true
        if active === run {
            active = nil
            activity = nil
        }
        suspended = run
    }

    private func resumeSuspended() {
        guard let run = suspended else { return }
        supersedeUtterances()
        clearInterruptTimer()
        suspended = nil
        if let active { cancelRun(active) }
        run.suspended = false
        active = run
        if ctx.state == .error {
            pendingRetry = nil
            onErrorCleared()
            dispatch(.dismissError)
        }
        updateMessage(run, status: .streaming)
        newEpoch(paused: false)
        if run.generationError != nil && !run.generating {
            startGenerate(run, mode: .continue)
        }
        if run.isFinished() {
            finishActive(run)
            return
        }
        dispatch(.resume(target: workTarget(run)))
        sendState()
        pump()
    }

    private func replayRun(_ msg: ConversationMessage) -> ResponseRun {
        let idx = messages.firstIndex(where: { $0.id == msg.id }) ?? messages.count
        let question = messages[..<idx].reversed().first(where: { $0.role == .user })
        let kind: ResponseKind = msg.kind == "clarification" ? .clarification : .answer
        let run = ResponseRun(kind: kind, userMessageId: question?.id ?? "", assistantMessageId: msg.id, turnEndedAt: Date())
        run.text = msg.text
        for s in msg.sources ?? [] { run.addSource(s) }
        run.addSegments(run.segmenter.push(msg.text) + run.segmenter.flush())
        run.generationComplete = true
        // Keep the sentences they heard the first time around as heard.
        let priorHeard = msg.heardContent ?? (msg.status == .complete ? msg.text : (msg.heardText ?? ""))
        for s in run.segments { s.heard = priorHeard.contains(s.text) }
        if let i = messages.firstIndex(where: { $0.id == msg.id }) {
            messages[i].responseId = run.id
        }
        return run
    }

    private func switchVoiceLive() {
        guard let run = active, [.generating, .speaking, .paused].contains(ctx.state) else { return }
        run.ttsTask?.cancel()
        run.prepareResume(fromSegmentStart: true)
        for s in run.segments where s.status != .played {
            s.audio = nil
            s.status = .queued
        }
        newEpoch(paused: ctx.state == .paused)
        pump()
    }

    private func cancelRun(_ run: ResponseRun, remove: Bool = false) {
        run.cancelled = true
        run.llmTask?.cancel()
        run.ttsTask?.cancel()
        if remove {
            messages.removeAll { $0.id == run.assistantMessageId }
            onMessageRemoved(run.assistantMessageId)
        } else {
            updateMessage(run, status: .interrupted, heardText: run.heardText(), syncText: false)
        }
        if active === run {
            active = nil
            activity = nil
        }
        if suspended === run {
            suspended = nil
        }
    }

    private func workTarget(_ run: ResponseRun) -> WorkState {
        let audioQueued = run.segments.contains { s in
            s.status == .playing || (s.status == .ready && s.sentEpoch == epoch)
        }
        if audioQueued || run.hasHeardAnything() { return .speaking }
        return run.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? .processing : .generating
    }

    private func startGenerate(_ run: ResponseRun, mode: GenerateMode) {
        let idx = messages.firstIndex(where: { $0.id == run.assistantMessageId })
        let history: [ConversationMessage]
        if let idx {
            let end = mode == .continue ? idx + 1 : idx
            history = Array(messages[..<end])
        } else {
            history = messages
        }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withFullDate]
        let today = formatter.string(from: Date())
        var instructions = systemInstructions(depth: settings.depth, webSearch: settings.webSearch, today: today)
        if run.kind == .clarification { instructions += "\n\n\(clarificationNote)" }
        if mode == .continue { instructions += "\n\n\(continuationNote)" }

        let input = buildContext(history, continueMessageId: mode == .continue ? run.assistantMessageId : nil)
        let req = LlmRequest(
            model: settings.model,
            instructions: instructions,
            input: input,
            reasoningEffort: settings.reasoningEffort,
            maxOutputTokens: appConfig.llmMaxOutputTokens,
            webSearch: settings.webSearch,
            onActivity: { [weak self, weak run] a in
                guard let self, let run, run === self.active, !run.cancelled else { return }
                self.setActivity(a)
            },
            onSource: { [weak self, weak run] source in
                guard let self, let run, !run.cancelled else { return }
                if run.addSource(source) { self.scheduleMessageUpdate(run) }
            }
        )

        run.generating = true
        run.generationError = nil
        run.generationComplete = false
        run.llmTask?.cancel()
        run.llmTask = Task { [weak self] in
            guard let self else { return }
            defer {
                run.generating = false
                if run === self.active { self.setActivity(nil) }
            }
            do {
                try await self.llmProvider.stream(req) { [weak self] delta in
                    guard let self, !run.cancelled, !delta.isEmpty else { return }
                    if run.metrics.firstTokenMs == nil && !delta.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        run.metrics.firstTokenMs = Date().timeIntervalSince(run.turnEndedAt) * 1_000
                        if run === self.active && self.ctx.state == .processing {
                            self.dispatch(.textStarted)
                        }
                    }
                    run.text += delta
                    self.scheduleMessageUpdate(run)
                    let segs = run.segmenter.push(delta)
                    if !segs.isEmpty {
                        run.addSegments(segs)
                        self.pump()
                    }
                }
                guard !run.cancelled else { return }
                run.addSegments(run.segmenter.flush())
                run.generationComplete = true
                run.generating = false
                if !self.isTextFrozen(run) { self.updateMessage(run) }
                if run === self.active && self.ctx.state == .processing && !run.segments.isEmpty {
                    self.dispatch(.textStarted)
                }
                self.pump()
                self.checkFinished(run)
            } catch {
                if run.cancelled || isCancellationError(error) || Task.isCancelled { return }
                run.generationError = error
                sessionLog.error("llm_error: \(error.localizedDescription, privacy: .public)")
                if run === self.active {
                    self.updateMessage(run, status: .failed)
                    let msg = run.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? "The model request failed. \(error.localizedDescription)"
                        : "The answer was cut off by a model error. Retry to continue it."
                    self.fail(ErrorInfo(code: "llm_failed", message: msg, retryable: true), retry: .llm(run))
                }
            }
        }
    }

    private func finishActive(_ run: ResponseRun) {
        updateMessage(run, status: .complete, heardText: run.text)
        if active === run {
            active = nil
            activity = nil
        }
        clearInterruptTimer()
        dispatch(.responseFinished)
        sendState()
    }

    private func checkFinished(_ run: ResponseRun) {
        if run === active && run.isFinished() {
            finishActive(run)
        }
    }

    // MARK: - TTS pipeline with backpressure

    private func pump() {
        guard let run = active, !run.cancelled, ctx.state != .error, ctx.state != .interrupted, !destroyed else { return }

        // 1. Send synthesized-but-unsent audio in order.
        for seg in run.segments {
            if seg.status == .played { continue }
            if seg.status == .queued || seg.status == .synthesizing { break }
            if seg.sentEpoch != epoch { sendSegment(run, seg) }
        }

        // 2. Synthesize next segment if playback buffer is low.
        if run.ttsBusy { return }
        guard let next = run.segments.first(where: { $0.status == .queued }) else { return }
        let target = Double(appConfig.audioBufferAheadMs) * settings.playbackSpeed
        if run.bufferedAheadMs() >= target { return }
        synthesize(run, seg: next)
    }

    private func synthesize(_ run: ResponseRun, seg: SegmentRecord) {
        run.ttsBusy = true
        seg.status = .synthesizing
        let prevText = seg.index > 0 ? run.segments[seg.index - 1].text : nil
        let nextText = (seg.index + 1 < run.segments.count) ? run.segments[seg.index + 1].text : nil
        let req = TtsRequest(text: seg.text, voiceId: settings.voiceId, model: voiceModel, previousText: prevText, nextText: nextText)

        let task = Task { [weak self] in
            guard let self else { return }
            var wasAborted = false
            defer {
                run.ttsBusy = false
                if wasAborted && run === self.active {
                    Task { @MainActor in self.pump() }
                }
            }
            do {
                let res = try await self.ttsProvider.synthesize(req)
                if Task.isCancelled || run.cancelled {
                    wasAborted = true
                    if seg.status == .synthesizing { seg.status = .queued }
                    return
                }
                seg.audio = res.audio
                seg.mimeType = res.mimeType
                seg.durationMs = res.durationMs
                seg.status = .ready
                if run.metrics.firstAudioReadyMs == nil {
                    run.metrics.firstAudioReadyMs = Date().timeIntervalSince(run.turnEndedAt) * 1_000
                }
            } catch {
                if seg.status == .synthesizing { seg.status = .queued }
                if Task.isCancelled || run.cancelled || isCancellationError(error) {
                    wasAborted = true
                    return
                }
                sessionLog.error("tts_error: \(error.localizedDescription, privacy: .public)")
                if run === self.active {
                    self.fail(
                        ErrorInfo(code: "tts_failed", message: "Speech synthesis failed. \(error.localizedDescription)", retryable: true),
                        retry: .tts(run)
                    )
                }
                return
            }
            self.pump()
        }
        run.ttsTask = task
    }

    private func sendSegment(_ run: ResponseRun, _ seg: SegmentRecord) {
        guard let audio = seg.audio else { return }
        let startOffsetMs = run.resumeFrom?.index == seg.index ? (run.resumeFrom?.offsetMs ?? 0) : 0
        let header = SegmentHeader(
            epoch: epoch,
            segmentId: seg.id,
            responseId: run.id,
            text: seg.text,
            mimeType: seg.mimeType ?? "audio/mpeg",
            startOffsetMs: startOffsetMs,
            durationMs: seg.durationMs
        )
        seg.sentEpoch = epoch
        onEnqueueSegment(header, audio)
    }

    // MARK: - Errors & Recovery

    private func fail(_ info: ErrorInfo, retry: RetryAction) {
        if ctx.state != .error { stateBeforeError = ctx.state }
        pendingRetry = retry
        activity = nil
        clearInterruptTimer()
        holdClient()
        dispatch(.fail)
        onError(info)
    }

    private func recoverFromError() {
        let before = stateBeforeError
        guard let run = active, before != .listening, before != .idle, let before else {
            dispatch(.dismissError)
            return
        }
        if before == .paused || before == .interrupted {
            dispatch(.retry(target: .paused))
            return
        }
        releaseClient(fromSegmentStart: false)
        dispatch(.retry(target: workTarget(run).sessionState))
    }

    // MARK: - Helpers

    /// Make any utterance still being classified moot. A user action (Stop, a tap, Resume) must not be
    /// undone when a slow classifier result lands afterwards.
    private func supersedeUtterances() {
        utteranceSeq += 1
        utteranceInFlight = false
    }

    @discardableResult
    private func dispatch(_ event: MachineEvent) -> Bool {
        let r = transition(ctx, event)
        guard r.changed else { return false }
        ctx = r.ctx
        sendState()
        return true
    }

    private func setActivity(_ next: SessionActivity?) {
        guard activity != next else { return }
        activity = next
        sendState()
    }

    private func sendState() {
        onState(ctx.state, suspended != nil, activity)
    }

    private func newEpoch(paused: Bool) {
        epoch += 1
        clientHeld = paused
        onPlaybackReset(epoch, paused)
    }

    private func holdClient() {
        guard !clientHeld else { return }
        clientHeld = true
        onPlaybackPause(epoch)
    }

    private func releaseClient(fromSegmentStart: Bool) {
        clientHeld = false
        onPlaybackResume(epoch, fromSegmentStart)
    }

    private func addMessage(role: MessageRole, text: String, status: MessageStatus, responseId: String? = nil, kind: String? = nil) -> ConversationMessage {
        let msg = ConversationMessage(
            id: UUID().uuidString,
            role: role,
            text: text,
            heardText: nil,
            sources: nil,
            status: status,
            responseId: responseId,
            kind: kind,
            createdAt: Date().timeIntervalSince1970 * 1_000
        )
        messages.append(msg)
        onMessage(msg)
        return msg
    }

    /// Freeze visible text updates while the listener is actively interrupting or the answer is on hold,
    /// so streaming text doesn't keep growing and pushing their dictation or follow-up down the screen.
    private func isTextFrozen(_ run: ResponseRun) -> Bool {
        run.suspended || (run === active && ctx.state == .interrupted)
    }

    private func cancelMessageTimer(for run: ResponseRun) {
        messageTimers[run.assistantMessageId]?.invalidate()
        messageTimers.removeValue(forKey: run.assistantMessageId)
    }

    private func updateMessage(_ run: ResponseRun, status: MessageStatus? = nil, heardText: String? = nil, syncText: Bool = true) {
        guard let idx = messages.firstIndex(where: { $0.id == run.assistantMessageId }) else { return }
        cancelMessageTimer(for: run)

        var msg = messages[idx]
        if syncText || msg.text.isEmpty { msg.text = run.text }
        if !run.sources.isEmpty { msg.sources = run.sources }
        if msg.status == .streaming || msg.status == .failed {
            msg.heardText = run.heardText()
        }
        if let status { msg.status = status }
        if let heardText { msg.heardText = heardText }
        // Only carried when it differs from the cursor (skips or failed audio), to keep messages lean.
        let content = run.heardContent()
        msg.heardContent = content == run.heardText() ? nil : content
        messages[idx] = msg
        onMessage(msg)
    }

    private func scheduleMessageUpdate(_ run: ResponseRun) {
        guard !isTextFrozen(run) else { return }
        let id = run.assistantMessageId
        if messageTimers[id] != nil { return }
        messageTimers[id] = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: false) { [weak self, weak run] _ in
            Task { @MainActor in
                guard let self else { return }
                self.messageTimers.removeValue(forKey: id)
                if let run, !run.cancelled, !self.isTextFrozen(run) { self.updateMessage(run) }
            }
        }
    }
}
