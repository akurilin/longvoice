import AVFoundation
import os

let audioLog = Logger(subsystem: "dev.longvoice.LongVoice", category: "audio")

/// Owns the audio session and one AVAudioEngine that both plays answers and (when live) captures the mic.
///
/// Playing through the same engine that records is what makes echo cancellation work: with voice
/// processing on, iOS subtracts everything this engine plays from what the mic hears, so the
/// assistant doesn't interrupt itself on the speaker.
///
///   mic ─▶ inputNode (voice processing) ─▶ tap ─▶ PcmChunker ─▶ 16 kHz PCM16 to the server
///   server mp3 ─▶ SegmentPlayer ─▶ playerNode ─▶ timePitch (speed) ─▶ mainMixer ─▶ speaker
///
/// Going live or ending live rebuilds the engine from scratch: a playback-only engine never touches
/// the input node, so there's no mic indicator and the audio session can use the higher-quality
/// `.playback` category (A2DP Bluetooth, no voice-processing coloration).
final class AudioEngine {
    /// Every decoded segment is converted to this format so the player graph never needs reconnecting.
    static let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
    private static let micTapFrames: AVAudioFrameCount = 2_048

    private(set) var engine = AVAudioEngine()
    private(set) var playerNode = AVAudioPlayerNode()
    private(set) var timePitch = AVAudioUnitTimePitch()
    private(set) var live = false

    /// 50 ms of 16 kHz mono PCM16 plus its RMS level. Main queue.
    var onMicChunk: (Data, Float) -> Void = { _, _ in }
    /// The engine is about to be torn down / was rebuilt (player saves and restores its position).
    var willRebuild: () -> Void = {}
    var didRebuild: () -> Void = {}
    /// A phone call, Siri or another app took the audio.
    var onInterruption: () -> Void = {}
    /// Headphones unplugged or a Bluetooth device dropped: pause instead of blasting the speaker.
    var onOutputLost: () -> Void = {}

    private var observers: [NSObjectProtocol] = []

    init() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
            self?.handleInterruption(note)
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { [weak self] note in
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init)
            if reason == .oldDeviceUnavailable { self?.onOutputLost() }
        })
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            // The hardware changed under the engine (route, sample rate, or voice processing switching
            // on). Just restart it if it stopped: rebuilding here would fire this notification again
            // and loop forever (the mic tap gets reinstalled every ~150 ms and never delivers audio).
            guard let self, (note.object as AnyObject?) === self.engine, !self.engine.isRunning else { return }
            audioLog.info("engine configuration changed; restarting")
            self.willRebuild()
            do {
                try self.engine.start()
                self.didRebuild()
            } catch {
                audioLog.error("engine restart failed: \(error, privacy: .public)")
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: .main) { [weak self] _ in
            guard let self else { return }
            try? self.rebuild(live: self.live)
        })
    }

    deinit {
        observers.forEach(NotificationCenter.default.removeObserver)
    }

    /// Start the playback-only engine (app launch).
    func start() {
        do { try rebuild(live: false) } catch { print("[audio] start failed: \(error)") }
    }

    /// Switch between playback-only and live (mic + echo cancellation). Throws if the mic can't start.
    func setLive(_ on: Bool) throws {
        guard on != live || !engine.isRunning else { return }
        do {
            try rebuild(live: on)
        } catch {
            if on { try? rebuild(live: false) }
            throw error
        }
    }

    /// Restart a stopped engine (e.g. after returning from a phone call) without changing mode.
    func ensureRunning() {
        if !engine.isRunning { try? rebuild(live: live) }
    }

    // MARK: - Private

    private func rebuild(live wantLive: Bool) throws {
        willRebuild()
        engine.stop()
        if live { engine.inputNode.removeTap(onBus: 0) }

        let session = AVAudioSession.sharedInstance()
        if wantLive {
            // HFP lets AirPods be the mic; A2DP keeps output high quality when the iPhone's own mic is used.
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP, .allowBluetoothHFP])
        } else {
            // Spoken-audio mode: other apps pause (not duck) us, like a podcast app.
            try session.setCategory(.playback, mode: .spokenAudio)
        }
        try session.setActive(true)

        let e = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let pitch = AVAudioUnitTimePitch()
        pitch.rate = timePitch.rate
        player.volume = playerNode.volume
        engine = e
        playerNode = player
        timePitch = pitch
        live = wantLive

        if wantLive {
            // Must be enabled before the output side of the graph is set up.
            do { try e.inputNode.setVoiceProcessingEnabled(true) } catch { print("[audio] voice processing unavailable: \(error)") }
            try installMicTap(on: e.inputNode)
        }

        e.attach(player)
        e.attach(pitch)
        e.connect(player, to: pitch, format: Self.playbackFormat)
        e.connect(pitch, to: e.mainMixerNode, format: Self.playbackFormat)
        e.prepare()
        try e.start()
        didRebuild()
    }

    private func installMicTap(on input: AVAudioInputNode) throws {
        let format = input.outputFormat(forBus: 0)
        audioLog.info("mic tap format: \(format, privacy: .public) voiceProcessing=\(input.isVoiceProcessingEnabled)")
        guard format.sampleRate > 0, format.channelCount > 0, let chunker = PcmChunker(inputFormat: format) else {
            throw MicError.unavailable("No microphone was found.")
        }
        input.installTap(onBus: 0, bufferSize: Self.micTapFrames, format: format) { [weak self] buffer, _ in
            // Audio thread: convert here, hop to main only with finished 50 ms chunks.
            chunker.append(buffer) { pcm, rms in
                DispatchQueue.main.async { self?.onMicChunk(pcm, rms) }
            }
        }
    }

    private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began: onInterruption()
        case .ended: ensureRunning()
        @unknown default: break
        }
    }
}
