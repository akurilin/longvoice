import AVFoundation
import os

/// Debug-only stand-in for the microphone, so the app can be driven by scripts in the simulator
/// (which can't hear anything on its own). Audio files dropped into the app's Documents/fake-mic
/// folder are "spoken" into the mic in real time; between files the mic hears silence.
///
///   say "…" ─▶ ./project.py ios-sim-say ─▶ Documents/fake-mic/*.wav ─┐
///                                                                   ├─▶ 50 ms chunks ─▶ onMicChunk
///   speaker output ─▶ mixer tap ─▶ × echo gain (optional) ──────────┘   (same path as the real mic)
///
/// The echo option fakes the on-speaker leak seen on the phone: for the first `echoWindow` after
/// playback starts out of silence, the assistant's own audio is mixed into what the mic hears.
///
/// Enabled with environment variables (`./project.py ios-sim --fake-mic` sets them):
///   LONGVOICE_FAKE_MIC=1            use the fake mic instead of the real one
///   LONGVOICE_FAKE_MIC_ECHO=0.3     mix playback into the mic at this gain (default 0: off)
///   LONGVOICE_FAKE_MIC_ECHO_MS=1500 only for this long after playback starts (default 0: always)
final class FakeMic {
    struct Config {
        let echoGain: Float
        /// Nil: leak for as long as audio plays.
        let echoWindow: TimeInterval?
    }

    /// Nil unless enabled; always nil in Release builds.
    static let config: Config? = {
        #if DEBUG
        let env = ProcessInfo.processInfo.environment
        guard env["LONGVOICE_FAKE_MIC"] == "1" else { return nil }
        let gain = env["LONGVOICE_FAKE_MIC_ECHO"].flatMap(Float.init) ?? 0
        let ms = env["LONGVOICE_FAKE_MIC_ECHO_MS"].flatMap(Double.init) ?? 0
        return Config(echoGain: gain, echoWindow: ms > 0 ? ms / 1_000 : nil)
        #else
        return nil
        #endif
    }()

    static let inboxFolder = "fake-mic"

    private static let log = Logger(subsystem: "dev.longvoice.LongVoice", category: "fakemic")
    private static let chunkSeconds = Double(PcmChunker.chunkSamples) / PcmChunker.outputSampleRate
    /// Check the inbox every this many chunks (250 ms).
    private static let pollEveryChunks = 5
    /// Playback quieter than this counts as silence when spotting where an answer starts.
    private static let outputSilenceRms: Float = 0.001
    /// This much output silence before audio counts as playback starting "out of silence". Longer
    /// than the pause between sentences, so it matches the phone, where the leak only showed up at
    /// the start of an answer (or after a resume), not at every sentence.
    private static let silenceBeforeLeak: TimeInterval = 2
    /// Drop echo older than this so a backlog can't build up.
    private static let maxEchoBacklog = Int(PcmChunker.outputSampleRate)

    let config: Config
    private let emit: (Data, Float) -> Void
    private let inbox: URL
    private var timer: DispatchSourceTimer?
    private var ticks = 0
    /// Samples of the file being "spoken", 16 kHz mono.
    private var speech: [Int16] = []
    private var speechName: String?
    /// Recent speaker output, 16 kHz mono, waiting to be mixed in.
    private var echo: [Int16] = []
    private var outputSilentSince: Date? = Date()
    private var leakStartedAt: Date?

    init(config: Config, emit: @escaping (Data, Float) -> Void) {
        self.config = config
        self.emit = emit
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        inbox = docs.appendingPathComponent(Self.inboxFolder, isDirectory: true)
    }

    var mixesEcho: Bool { config.echoGain > 0 }

    /// Start "listening": called when Live Voice turns on. Stale files from an earlier run are dropped.
    func start() {
        guard timer == nil else { return }
        try? FileManager.default.removeItem(at: inbox)
        try? FileManager.default.createDirectory(at: inbox, withIntermediateDirectories: true)
        speech = []
        echo = []
        let t = DispatchSource.makeTimerSource(queue: .main)
        t.schedule(deadline: .now(), repeating: Self.chunkSeconds, leeway: .milliseconds(5))
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume()
        timer = t
        Self.log.info("fake_mic_started inbox=\(self.inbox.path, privacy: .public) echoGain=\(self.config.echoGain)")
    }

    /// Stop "listening" (Live Voice off). The inbox goes too, so ios-sim-say fails loudly
    /// instead of queuing a line nobody will hear.
    func stop() {
        timer?.cancel()
        timer = nil
        try? FileManager.default.removeItem(at: inbox)
    }

    /// Speaker output from the mixer tap (main queue), already 16 kHz PCM16.
    func addOutput(_ pcm: Data, rms: Float) {
        let now = Date()
        if rms < Self.outputSilenceRms {
            if outputSilentSince == nil { outputSilentSince = now }
        } else {
            if let since = outputSilentSince, now.timeIntervalSince(since) >= Self.silenceBeforeLeak {
                leakStartedAt = now
                Self.log.info("fake_mic_echo_leak_started")
            }
            outputSilentSince = nil
        }
        guard leaking(at: now) else { return }
        pcm.withUnsafeBytes { echo.append(contentsOf: $0.bindMemory(to: Int16.self)) }
        if echo.count > Self.maxEchoBacklog { echo.removeFirst(echo.count - Self.maxEchoBacklog) }
    }

    // MARK: - Private

    private func leaking(at now: Date) -> Bool {
        guard mixesEcho, let start = leakStartedAt else { return false }
        guard let window = config.echoWindow else { return true }
        return now.timeIntervalSince(start) < window
    }

    private func tick() {
        ticks += 1
        if speech.isEmpty && ticks % Self.pollEveryChunks == 0 { loadNextFile() }

        let n = PcmChunker.chunkSamples
        var chunk = [Int16](repeating: 0, count: n)
        if !speech.isEmpty {
            let take = min(n, speech.count)
            chunk.replaceSubrange(0..<take, with: speech[0..<take])
            speech.removeFirst(take)
            if speech.isEmpty, let name = speechName {
                Self.log.info("fake_mic_done file=\(name, privacy: .public)")
                speechName = nil
            }
        }
        if !echo.isEmpty {
            let take = min(n, echo.count)
            for i in 0..<take {
                let mixed = Float(chunk[i]) + Float(echo[i]) * config.echoGain
                chunk[i] = Int16(max(Float(Int16.min), min(Float(Int16.max), mixed)))
            }
            echo.removeFirst(take)
        }

        var sumSq: Float = 0
        for s in chunk {
            let v = Float(s) / Float(Int16.max)
            sumSq += v * v
        }
        emit(chunk.withUnsafeBufferPointer { Data(buffer: $0) }, (sumSq / Float(n)).squareRoot())
    }

    /// "Speak" the oldest audio file in the inbox (names sort by time when the script stamps them).
    private func loadNextFile() {
        let fm = FileManager.default
        guard let names = try? fm.contentsOfDirectory(atPath: inbox.path),
              let name = names.filter({ $0.hasSuffix(".wav") }).sorted().first else { return }
        let url = inbox.appendingPathComponent(name)
        defer { try? fm.removeItem(at: url) }
        do {
            let file = try AVAudioFile(forReading: url)
            guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
                  let chunker = PcmChunker(inputFormat: file.processingFormat) else { return }
            try file.read(into: buffer)
            var samples: [Int16] = []
            chunker.append(buffer) { pcm, _ in
                pcm.withUnsafeBytes { samples.append(contentsOf: $0.bindMemory(to: Int16.self)) }
            }
            speech = samples
            speechName = name
            let ms = Int(Double(samples.count) / PcmChunker.outputSampleRate * 1_000)
            Self.log.info("fake_mic_play file=\(name, privacy: .public) ms=\(ms)")
        } catch {
            Self.log.error("fake_mic_bad_file file=\(name, privacy: .public) error=\(error.localizedDescription, privacy: .public)")
        }
    }
}
