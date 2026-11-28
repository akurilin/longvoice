import AVFoundation
import CoreMedia
import Speech
import os

private let sttLog = Logger(subsystem: "dev.longvoice.LongVoice", category: "stt")

/// On-device speech-to-text with Apple's SpeechAnalyzer. No API key, and no network once the
/// language model is installed (iOS downloads it on first use and shares it between apps).
///
///   16 kHz PCM16 chunk ─┬─▶ AVAudioPCMBuffer ─▶ (convert if needed) ─▶ AnalyzerInput stream
///                       │                                                     │
///                       │   onPartial / onFinal ◀── SpeechTranscriber.results ◀── SpeechAnalyzer
///                       │
///                       └─▶ LocalVad (energy) ─▶ how long the mic has been quiet
///
///   quiet ≥ min silence (≥ max if the words trail off, e.g. "…with the") and no new words
///     ─▶ finalize the volatile tail ─▶ onEndOfTurn
///
/// SpeechTranscriber has no end-of-turn signal (AssemblyAI's turn model gives us one), so a turn
/// ends on silence measured in the audio itself, not on gaps between results, which arrive in
/// bursts and would cut the listener off mid-sentence.
final class AppleSpeechStt: SttProvider {
    let name = "Apple on-device speech"

    private let minTurnSilenceMs: Int
    private let maxTurnSilenceMs: Int

    init(minTurnSilenceMs: Int, maxTurnSilenceMs: Int) {
        self.minTurnSilenceMs = minTurnSilenceMs
        self.maxTurnSilenceMs = maxTurnSilenceMs
    }

    func open(events: SttEvents) async throws -> SttStream {
        let setup = try await Self.prepare()
        let connection = try AppleSpeechConnection(
            transcriber: Self.makeTranscriber(locale: setup.locale),
            analyzerFormat: setup.format,
            minTurnSilenceMs: minTurnSilenceMs,
            maxTurnSilenceMs: maxTurnSilenceMs,
            events: events
        )
        // Return right away: audio queues in the input stream while the analyzer spins up, so the
        // first words aren't lost (the session drops audio until open() returns).
        connection.start()
        return connection
    }

    // MARK: - One-time setup

    struct Setup {
        let locale: Locale
        /// Audio format the analyzer wants (we convert to it if it isn't our 16 kHz PCM16).
        let format: AVAudioFormat
    }

    /// Keep the model loaded for the life of the app: pausing an answer closes STT and resuming
    /// reopens it, and each reopen shouldn't pay the model load.
    static let analyzerOptions = SpeechAnalyzer.Options(priority: .userInitiated, modelRetention: .processLifetime)

    /// Shared so concurrent callers (launch warm-up and the first live turn) wait on one setup.
    @MainActor private static var setupTask: Task<Setup, Error>?

    /// Ask for speech-recognition permission, install the language model if it's missing, and load
    /// it. Runs once (retried after a failure). Called ahead of time at launch and when the
    /// listener picks on-device speech, so the first live turn doesn't wait on any of it.
    @MainActor @discardableResult
    static func prepare() async throws -> Setup {
        if let setupTask { return try await setupTask.value }
        let task = Task { try await runSetup() }
        setupTask = task
        do {
            return try await task.value
        } catch {
            setupTask = nil
            throw error
        }
    }

    private static func runSetup() async throws -> Setup {
        let provider = "apple"
        guard SpeechTranscriber.isAvailable else {
            throw ProviderError("On-device speech recognition isn't available on this device.", provider: provider)
        }
        guard await requestAuthorization() else {
            throw ProviderError("Speech recognition access was denied. Allow it in Settings › Privacy › Speech Recognition.", provider: provider)
        }
        var locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale.current)
        if locale == nil { locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: fallbackLocale)) }
        guard let locale else {
            throw ProviderError("On-device speech recognition doesn't support your language.", provider: provider)
        }
        let transcriber = makeTranscriber(locale: locale)
        if let install = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await install.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: AppleSpeechConnection.inputFormat) else {
            throw ProviderError("On-device speech recognition has no usable audio format.", provider: provider)
        }
        // Load the model now; `processLifetime` keeps it resident for every later analyzer.
        let warmUp = SpeechAnalyzer(modules: [transcriber], options: analyzerOptions)
        try await warmUp.prepareToAnalyze(in: format)
        sttLog.info("apple_stt_ready locale=\(locale.identifier, privacy: .public)")
        return Setup(locale: locale, format: format)
    }

    /// `fastResults` trades a little accuracy for words showing up sooner; finals still correct them.
    private static func makeTranscriber(locale: Locale) -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
    }

    private static let fallbackLocale = "en-US"

    private static func requestAuthorization() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .denied, .restricted: return false
        default:
            return await withCheckedContinuation { cont in
                SFSpeechRecognizer.requestAuthorization { cont.resume(returning: $0 == .authorized) }
            }
        }
    }
}

/// One live recognition stream. Main queue only, like the AssemblyAI connection: the session
/// feeds audio and closes it there, and results are hopped onto the main actor.
private final class AppleSpeechConnection: SttStream {
    /// What the mic pipeline hands us (see PcmChunker).
    static let inputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: PcmChunker.outputSampleRate, channels: 1, interleaved: true)!
    private static let bytesPerSample = MemoryLayout<Int16>.size
    private static let int16FullScale = Float(Int16.max)
    /// After asking the analyzer to finalize, how long to wait for the final result to arrive.
    private static let finalizeGrace: Duration = .milliseconds(400)
    private static let finalizePoll: Duration = .milliseconds(50)
    /// If the energy detector never hears silence (steady background noise keeps it "on"), still
    /// end the turn once no new words have come for this many times the max silence.
    private static let noisyRoomFallbackFactor: Int64 = 2
    /// Words a sentence rarely ends on. When the transcript trails off with one ("…into this with
    /// the"), the listener is likely mid-thought, so wait the max silence instead of the min.
    private static let trailingWords: Set<String> = [
        "a", "an", "the", "and", "but", "or", "so", "because", "if", "that", "which", "with", "to",
        "of", "for", "in", "on", "at", "from", "about", "into", "like", "than", "my", "your", "our",
        "their", "his", "her", "its", "is", "are", "was", "were", "um", "uh", "erm",
    ]

    private let transcriber: SpeechTranscriber
    private let analyzer: SpeechAnalyzer
    private let analyzerFormat: AVAudioFormat
    /// Nil when the analyzer takes our 16 kHz PCM16 as is.
    private let converter: AVAudioConverter?
    private let events: SttEvents
    private let inputStream: AsyncStream<AnalyzerInput>
    private let input: AsyncStream<AnalyzerInput>.Continuation
    /// Silence thresholds in input samples.
    private let minSilence: Int64
    private let maxSilence: Int64

    private var startTask: Task<Void, Never>?
    private var resultsTask: Task<Void, Never>?
    private var closed = false
    private var assistantPlaying = false
    private var vad = LocalVad()
    /// Unfinalized text of the current utterance (replaced on every volatile result).
    private var volatileText = ""
    /// Latest words heard this turn (final or volatile), to judge whether the listener trailed off.
    private var lastText = ""
    /// The current turn has heard words that haven't been handed over with onEndOfTurn yet.
    private var turnHasWords = false
    private var endingTurn = false
    /// Audio fed so far, in input samples (the analyzer timeline starts at 0 and is contiguous).
    private var samplesFed: Int64 = 0
    /// `samplesFed` when the last result with words arrived.
    private var lastWordsAt: Int64 = 0
    /// How long the mic has been below the speech threshold, in input samples.
    private var quietSamples: Int64 = 0
    /// Results ending at or before this audio time belong to a turn already handed over.
    private var deliveredThrough = CMTime.zero

    init(transcriber: SpeechTranscriber, analyzerFormat: AVAudioFormat, minTurnSilenceMs: Int, maxTurnSilenceMs: Int, events: SttEvents) throws {
        self.transcriber = transcriber
        self.analyzerFormat = analyzerFormat
        self.events = events
        let samplesPerMs = PcmChunker.outputSampleRate / 1_000
        minSilence = Int64(Double(minTurnSilenceMs) * samplesPerMs)
        maxSilence = Int64(Double(maxTurnSilenceMs) * samplesPerMs)
        analyzer = SpeechAnalyzer(modules: [transcriber], options: AppleSpeechStt.analyzerOptions)
        if analyzerFormat == Self.inputFormat {
            converter = nil
        } else {
            guard let conv = AVAudioConverter(from: Self.inputFormat, to: analyzerFormat) else {
                throw ProviderError("Can't convert microphone audio for on-device speech recognition.", provider: "apple")
            }
            converter = conv
        }
        (inputStream, input) = AsyncStream<AnalyzerInput>.makeStream()
    }

    /// Start listening for results, then start the analyzer. Doesn't wait: anything sent meanwhile
    /// queues in the input stream and is transcribed once the analyzer is running.
    func start() {
        let transcriber = transcriber
        resultsTask = Task { @MainActor [weak self] in
            do {
                for try await result in transcriber.results {
                    self?.handle(result)
                }
            } catch {
                self?.fail(error)
            }
        }
        let analyzer = analyzer
        let format = analyzerFormat
        let inputStream = inputStream
        startTask = Task { @MainActor [weak self] in
            do {
                try await analyzer.prepareToAnalyze(in: format)
                try await analyzer.start(inputSequence: inputStream)
            } catch {
                self?.fail(error)
            }
        }
    }

    func sendAudio(_ pcm: Data) {
        guard !closed, let (buffer, rms) = makeBuffer(pcm) else { return }
        MainActor.assumeIsolated { trackSilence(frames: Int64(buffer.frameLength), rms: rms) }
        guard let converted = convert(buffer) else { return }
        input.yield(AnalyzerInput(buffer: converted))
    }

    func setAssistantPlaying(_ playing: Bool) {
        MainActor.assumeIsolated { assistantPlaying = playing }
    }

    func close() {
        guard !closed else { return }
        closed = true
        input.finish()
        startTask?.cancel()
        resultsTask?.cancel()
        let analyzer = analyzer
        Task { await analyzer.cancelAndFinishNow() }
    }

    @MainActor
    private func fail(_ error: Error) {
        guard !closed, !Task.isCancelled else { return }
        sttLog.error("apple_stt_failed: \(error.localizedDescription, privacy: .public)")
        events.onError(error)
    }

    // MARK: - Results and turn detection

    @MainActor
    private func handle(_ result: SpeechTranscriber.Result) {
        guard !closed else { return }
        // A late final for words we already promoted and handed over at the end of a turn.
        if CMTimeCompare(CMTimeRangeGetEnd(result.range), deliveredThrough) <= 0 { return }
        let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        if result.isFinal {
            volatileText = ""
            if !text.isEmpty { events.onFinal(text) }
        } else {
            volatileText = text
            events.onPartial(text)
        }
        if !text.isEmpty {
            turnHasWords = true
            lastText = text
            lastWordsAt = samplesFed
        }
    }

    /// Advance the audio clock and end the turn once the listener has been quiet long enough.
    /// Runs per 50 ms mic chunk, so silence is measured in audio, not wall-clock time.
    @MainActor
    private func trackSilence(frames: Int64, rms: Float) {
        samplesFed += frames
        _ = vad.update(rms: rms, assistantPlaying: assistantPlaying)
        quietSamples = vad.below > 0 ? quietSamples + frames : 0
        guard turnHasWords, !endingTurn else { return }
        let sinceWords = samplesFed - lastWordsAt
        if sinceWords >= maxSilence * Self.noisyRoomFallbackFactor {
            beginEndTurn(reason: "no_words")
            return
        }
        // Words still arriving means the recognizer is catching up on speech; let it finish.
        guard sinceWords >= minSilence else { return }
        let needed = Self.trailsOff(lastText) ? maxSilence : minSilence
        if quietSamples >= needed { beginEndTurn(reason: needed == maxSilence ? "max_silence" : "min_silence") }
    }

    @MainActor
    private func beginEndTurn(reason: String) {
        endingTurn = true
        sttLog.info("apple_stt_end_of_turn reason=\(reason, privacy: .public) quietMs=\(self.quietSamples * 1_000 / Int64(PcmChunker.outputSampleRate))")
        Task { @MainActor in await self.endTurn() }
    }

    /// The listener stopped talking: make sure every word is final, then end the turn.
    @MainActor
    private func endTurn() async {
        defer { endingTurn = false }
        guard !closed, turnHasWords else { return }
        let cutoff = CMTime(value: samplesFed, timescale: CMTimeScale(PcmChunker.outputSampleRate))
        // Commit the volatile tail. Its final result comes through the results loop.
        try? await analyzer.finalize(through: nil)
        var waited: Duration = .zero
        while !volatileText.isEmpty && waited < Self.finalizeGrace && !closed {
            try? await Task.sleep(for: Self.finalizePoll)
            waited += Self.finalizePoll
        }
        guard !closed else { return }
        if !volatileText.isEmpty {
            // The final didn't arrive in time: promote what we have and ignore it when it does.
            events.onFinal(volatileText)
            volatileText = ""
            deliveredThrough = cutoff
        }
        turnHasWords = false
        lastText = ""
        events.onEndOfTurn()
    }

    /// "…try typing into this with the." → true. Punctuation is ignored because the recognizer
    /// often puts a period after a pause even mid-sentence.
    private static func trailsOff(_ text: String) -> Bool {
        let words = text.lowercased().split { !$0.isLetter && $0 != "'" }
        guard let last = words.last else { return false }
        return trailingWords.contains(String(last))
    }

    // MARK: - Audio conversion

    /// Wrap a PCM16 chunk in a buffer and measure its RMS level (0–1) for the energy detector.
    private func makeBuffer(_ pcm: Data) -> (AVAudioPCMBuffer, Float)? {
        let frames = AVAudioFrameCount(pcm.count / Self.bytesPerSample)
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: Self.inputFormat, frameCapacity: frames),
              let dst = buffer.int16ChannelData?[0] else { return nil }
        pcm.withUnsafeBytes { raw in
            guard let src = raw.baseAddress else { return }
            memcpy(dst, src, Int(frames) * Self.bytesPerSample)
        }
        buffer.frameLength = frames
        var sumSq: Float = 0
        for i in 0..<Int(frames) {
            let s = Float(dst[i]) / Self.int16FullScale
            sumSq += s * s
        }
        return (buffer, (sumSq / Float(frames)).squareRoot())
    }

    private func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let converter else { return buffer }
        let ratio = analyzerFormat.sampleRate / buffer.format.sampleRate
        // Headroom for the resampler's internal latency on top of the rate ratio.
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if supplied {
                // Not end of stream: the converter keeps its resampling state for the next chunk.
                status.pointee = .noDataNow
                return nil
            }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        if let error {
            sttLog.error("apple_stt_convert_failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
        return out.frameLength > 0 ? out : nil
    }
}
