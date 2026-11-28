import AVFoundation
import os

let audioLog = Logger(subsystem: "dev.longvoice.LongVoice", category: "audio")

/// Owns the audio session and one AVAudioEngine that both plays answers and (when live) captures the mic.
///
/// Playing through the same engine that records is what makes echo cancellation work: with voice
/// processing on, iOS subtracts everything this engine plays from what the mic hears, so the
/// assistant doesn't interrupt itself on the speaker.
///
///   mic ─▶ inputNode (voice processing) ─▶ tap ─▶ PcmChunker ─▶ 16 kHz PCM16 to AssemblyAI
///   tts mp3 ─▶ SegmentPlayer ─▶ playerNode ─▶ timePitch (speed) ─▶ mainMixer ─▶ speaker
///
/// Going live or ending live rebuilds the engine from scratch: a playback-only engine never touches
/// the input node, so there's no mic indicator and the audio session can use the higher-quality
/// `.playback` category (A2DP Bluetooth, no voice-processing coloration).
final class AudioEngine {
    /// Every decoded segment is converted to this format so the player graph never needs reconnecting.
    static let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
    private static let micTapFrames: AVAudioFrameCount = 2_048
    /// Minimum time between configuration-change rebuilds to avoid any restart loop.
    private static let configRebuildCooldown: TimeInterval = 1.0

    private(set) var engine = AVAudioEngine()
    private(set) var playerNode = AVAudioPlayerNode()
    private(set) var timePitch = AVAudioUnitTimePitch()
    private(set) var live = false
    /// Whether the active route can leak speaker output back into the microphone.
    private(set) var openAirRoute = true

    /// 50 ms of 16 kHz mono PCM16 plus its RMS level. Main queue.
    var onMicChunk: (Data, Float) -> Void = { _, _ in }
    /// The engine is about to be torn down / was rebuilt (player saves and restores its position).
    var willRebuild: () -> Void = {}
    var didRebuild: () -> Void = {}
    /// Active audio route changed (passes the updated `openAirRoute` flag).
    var onRouteChange: (Bool) -> Void = { _ in }
    /// Fired when a live voice-processing engine starts or restarts and needs initial AEC convergence.
    var onVpioCold: () -> Void = {}
    /// A phone call, Siri or another app took the audio.
    var onInterruption: () -> Void = {}
    /// The audio interruption ended; `shouldResume` is true when iOS recommends resuming playback.
    var onInterruptionEnded: (_ shouldResume: Bool) -> Void = { _ in }
    /// Headphones unplugged or a Bluetooth device dropped: pause instead of blasting the speaker.
    var onOutputLost: () -> Void = {}

    /// Whether the active route can leak speaker output back into the microphone.
    /// Wired headphones, earpiece, LE audio, and paired Bluetooth/car headsets have their own pickup
    /// or AEC; built-in speaker and ambiguous outputs (A2DP speaker, AirPlay, USB DAC) count as open-air.
    static func isOpenAirRoute(_ route: AVAudioSessionRouteDescription) -> Bool {
        guard !route.inputs.isEmpty else { return false }
        return route.outputs.contains { output in
            switch output.portType {
            case .headphones, .builtInReceiver, .bluetoothLE:
                return false
            case .bluetoothHFP, .carAudio:
                return !route.inputs.contains { $0.portType == output.portType }
            default:
                return true
            }
        }
    }

    private var keepAliveNode = AVAudioPlayerNode()
    private var keepAliveActive = false
    private let silentBuffer: AVAudioPCMBuffer? = {
        let frames = AVAudioFrameCount(playbackFormat.sampleRate) // 1 s of silence
        guard let buf = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: frames) else { return nil }
        buf.frameLength = frames
        if let ch = buf.floatChannelData?[0] {
            ch.initialize(repeating: 0, count: Int(frames))
        }
        return buf
    }()
    private var lastConfigRebuild = Date.distantPast
    private var observers: [NSObjectProtocol] = []
    /// Debug stand-in for the mic in the simulator (see FakeMic); nil normally.
    private lazy var fakeMic: FakeMic? = FakeMic.config.map { cfg in
        FakeMic(config: cfg) { [weak self] pcm, rms in self?.onMicChunk(pcm, rms) }
    }
    /// Taps installed on the current engine, so they're removed from the right nodes.
    private var micTapInstalled = false
    private var outputTapInstalled = false

    init() {
        // Keep initial nodes attached so playerNode.engine is never nil, even before start() runs.
        engine.attach(playerNode)
        engine.attach(timePitch)
        engine.attach(keepAliveNode)
        engine.connect(playerNode, to: timePitch, format: Self.playbackFormat)
        engine.connect(timePitch, to: engine.mainMixerNode, format: Self.playbackFormat)
        engine.connect(keepAliveNode, to: engine.mainMixerNode, format: Self.playbackFormat)

        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: .main) { [weak self] note in
            self?.handleInterruption(note)
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: .main) { [weak self] note in
            guard let self else { return }
            let reason = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).flatMap(AVAudioSession.RouteChangeReason.init)
            self.refreshRoute(context: "route_change(\(reason?.rawValue ?? 0))")
            if reason == .oldDeviceUnavailable { self.onOutputLost() }
        })
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            self?.handleConfigurationChange(note)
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
        do { try rebuild(live: false) } catch { audioLog.error("start failed: \(error, privacy: .public)") }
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

    /// Play silent audio while non-live thinking/preparing is in progress so iOS keeps the
    /// `.playback` background audio session alive until the first spoken segment starts.
    func setKeepAlive(_ on: Bool) {
        guard on != keepAliveActive else { return }
        keepAliveActive = on
        applyKeepAlive()
    }

    // MARK: - Private

    private func applyKeepAlive() {
        guard engine.isRunning else { return }
        if keepAliveActive, let buf = silentBuffer {
            if !keepAliveNode.isPlaying {
                keepAliveNode.stop()
                keepAliveNode.scheduleBuffer(buf, at: nil, options: .loops)
                keepAliveNode.play()
            }
        } else {
            keepAliveNode.stop()
        }
    }

    private func handleConfigurationChange(_ note: Notification) {
        // The hardware changed under the engine (route, Bluetooth HFP switch, or voice processing
        // turning on). Try a lightweight restart first; only rebuild if the hardware format changed
        // enough that start() fails (e.g. AirPods connected while locked), rate-limited so it can
        // never loop.
        guard (note.object as AnyObject?) === engine, !engine.isRunning else { return }
        audioLog.info("engine configuration changed; restarting")
        willRebuild()
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            if micTapInstalled {
                engine.inputNode.removeTap(onBus: 0)
                micTapInstalled = false
            }
            if live && fakeMic == nil {
                try installMicTap(on: engine.inputNode)
                micTapInstalled = true
            }
            engine.prepare()
            try engine.start()
            applyKeepAlive()
            refreshRoute(context: "config_restart")
            if live { onVpioCold() }
            didRebuild()
        } catch {
            audioLog.error("engine restart failed (\(error, privacy: .public)); rebuilding if cooldown passed")
            let now = Date()
            guard now.timeIntervalSince(lastConfigRebuild) >= Self.configRebuildCooldown else { return }
            lastConfigRebuild = now
            do {
                try rebuild(live: live)
            } catch {
                audioLog.error("engine rebuild failed: \(error, privacy: .public)")
            }
        }
    }

    private func rebuild(live wantLive: Bool) throws {
        willRebuild()
        if keepAliveNode.engine != nil { keepAliveNode.stop() }
        engine.stop()
        if micTapInstalled { engine.inputNode.removeTap(onBus: 0) }
        if outputTapInstalled { engine.mainMixerNode.removeTap(onBus: 0) }
        // The fake mic stands in for the real one; it never touches the input node.
        let realMic = wantLive && fakeMic == nil
        let tapOutput = wantLive && fakeMic?.mixesEcho == true

        let session = AVAudioSession.sharedInstance()
        if wantLive {
            // Voice-processing IO implicitly selects `.voiceChat`; requesting it up front keeps
            // the session mode honest and avoids a mode-change stop/restart right after engine.start().
            try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothA2DP, .allowBluetoothHFP])
        } else {
            // Spoken-audio mode: other apps pause (not duck) us, like a podcast app.
            try session.setCategory(.playback, mode: .spokenAudio)
        }
        try session.setActive(true)

        // Build and start the new engine completely before swapping properties, so a failure
        // here can never leave `playerNode` detached from an engine.
        let e = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let pitch = AVAudioUnitTimePitch()
        let keepAlive = AVAudioPlayerNode()
        pitch.rate = timePitch.rate
        player.volume = playerNode.volume
        keepAlive.volume = 0

        if realMic {
            // Must be enabled before the output side of the graph is set up.
            do { try e.inputNode.setVoiceProcessingEnabled(true) } catch { audioLog.error("voice processing unavailable: \(error, privacy: .public)") }
        }

        e.attach(player)
        e.attach(pitch)
        e.attach(keepAlive)
        e.connect(player, to: pitch, format: Self.playbackFormat)
        e.connect(pitch, to: e.mainMixerNode, format: Self.playbackFormat)
        e.connect(keepAlive, to: e.mainMixerNode, format: Self.playbackFormat)

        if realMic {
            try installMicTap(on: e.inputNode)
        }

        e.prepare()
        do {
            try e.start()
        } catch {
            if realMic { e.inputNode.removeTap(onBus: 0) }
            e.stop()
            throw error
        }
        // After start, when the mixer's output format is settled.
        if tapOutput { installOutputTap(on: e.mainMixerNode) }
        micTapInstalled = realMic
        outputTapInstalled = tapOutput
        if wantLive { fakeMic?.start() } else { fakeMic?.stop() }

        engine = e
        playerNode = player
        timePitch = pitch
        keepAliveNode = keepAlive
        live = wantLive
        refreshRoute(context: wantLive ? "rebuild_live" : "rebuild_playback")
        applyKeepAlive()
        if wantLive { onVpioCold() }
        didRebuild()
    }

    private func refreshRoute(context: String) {
        let session = AVAudioSession.sharedInstance()
        let nextOpenAir = (fakeMic?.mixesEcho == true) ? true : Self.isOpenAirRoute(session.currentRoute)
        let changed = nextOpenAir != openAirRoute
        openAirRoute = nextOpenAir

        let inputs = session.currentRoute.inputs.map(\.portType.rawValue).joined(separator: ",")
        let outputs = session.currentRoute.outputs.map(\.portType.rawValue).joined(separator: ",")
        let vp = micTapInstalled ? engine.inputNode.isVoiceProcessingEnabled : false
        let agc = micTapInstalled ? engine.inputNode.isVoiceProcessingAGCEnabled : false
        let outLatMs = Int((engine.outputNode.presentationLatency * 1_000).rounded())
        let sessionOutLatMs = Int((session.outputLatency * 1_000).rounded())
        audioLog.info("audio_state ctx=\(context, privacy: .public) live=\(self.live) mode=\(session.mode.rawValue, privacy: .public) vp=\(vp) agc=\(agc) in=[\(inputs, privacy: .public)] out=[\(outputs, privacy: .public)] openAir=\(nextOpenAir) outLatMs=\(outLatMs) sessionOutLatMs=\(sessionOutLatMs)")

        if changed { onRouteChange(nextOpenAir) }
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

    /// Feed what the speaker plays to the fake mic, which mixes it back in to fake an echo leak.
    private func installOutputTap(on mixer: AVAudioMixerNode) {
        let format = mixer.outputFormat(forBus: 0)
        audioLog.info("fake mic output tap format: \(format, privacy: .public)")
        guard let chunker = PcmChunker(inputFormat: format) else {
            audioLog.error("fake mic output tap: can't convert \(format, privacy: .public)")
            return
        }
        mixer.installTap(onBus: 0, bufferSize: Self.micTapFrames, format: format) { [weak self] buffer, _ in
            chunker.append(buffer) { pcm, rms in
                DispatchQueue.main.async { self?.fakeMic?.addOutput(pcm, rms: rms) }
            }
        }
    }

    private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            onInterruption()
        case .ended:
            let optsRaw = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
            let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optsRaw).contains(.shouldResume)
            ensureRunning()
            onInterruptionEnded(shouldResume)
        @unknown default:
            break
        }
    }
}
