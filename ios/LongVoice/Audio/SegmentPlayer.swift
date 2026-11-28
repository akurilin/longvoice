import AVFoundation

/// Plays the server's audio segments (one per sentence) in order and reports playback back to the
/// server, which is how it knows exactly what the listener has heard. Native counterpart of
/// web/src/lib/player.ts. Main queue only.
///
/// Positions are tracked in source frames, so they stay correct at any playback speed:
///
///   segment buffer  |-----------|=========>.............|
///                   0       baseFrame   +sampleTime      frameLength
///                           (where this schedule began)  (rendered since)
final class SegmentPlayer {
    var report: (PlaybackReport) -> Void = { _ in }
    var onPlayingChange: (Bool) -> Void = { _ in }
    /// Fired when audio starts playing out of silence or restarts after an engine rebuild
    /// (`"fresh"`, `"resume"`, or `"rebuild"`). Not fired on contiguous sentence-to-sentence joins.
    var onAudioOnset: (String) -> Void = { _ in }

    private(set) var epoch = 0
    /// Segments received in the current epoch (sent on reconnect so the server resends only the missing ones).
    private(set) var receivedIds: [String] = []

    private static let progressInterval: TimeInterval = 0.5
    private static let msPerSecond = 1_000.0

    private final class Item {
        let header: SegmentHeader
        let buffer: AVAudioPCMBuffer
        var started = false
        /// Frame the current schedule started from.
        var baseFrame: AVAudioFramePosition = 0
        /// Last known position (kept while paused and across engine rebuilds).
        var lastFrame: AVAudioFramePosition = 0
        init(header: SegmentHeader, buffer: AVAudioPCMBuffer) {
            self.header = header
            self.buffer = buffer
        }
    }

    private let audio: AudioEngine
    private var queue: [Item] = []
    private var current: Item?
    private var held = false
    private var playing = false
    /// The live player node has nothing scheduled for `current` (it was rebuilt while paused).
    private var needsReschedule = false
    /// Bumped whenever a schedule is superseded, so its late completion callback is ignored.
    private var token = 0
    private var progressTimer: Timer?

    init(audio: AudioEngine) {
        self.audio = audio
        audio.willRebuild = { [weak self] in self?.engineWillRebuild() }
        audio.didRebuild = { [weak self] in self?.engineDidRebuild() }
    }

    var isPlaying: Bool { current != nil && playing }

    func reset(epoch: Int, paused: Bool) {
        self.epoch = epoch
        receivedIds.removeAll()
        held = paused
        stopCurrent()
        queue.removeAll()
    }

    func enqueue(_ header: SegmentHeader, audio data: Data) {
        guard header.epoch == epoch, !receivedIds.contains(header.segmentId) else { return } // stale or duplicate
        receivedIds.append(header.segmentId)
        guard let buffer = Self.decode(data, mimeType: header.mimeType) else {
            report(.error(epoch: epoch, segmentId: header.segmentId, message: "Audio could not be decoded"))
            return
        }
        queue.append(Item(header: header, buffer: buffer))
        if current == nil && !held { playNext(onset: "fresh") }
    }

    func pause() {
        held = true
        guard let item = current, playing else { return }
        item.lastFrame = position(of: item)
        if audio.playerNode.engine != nil { audio.playerNode.pause() }
        setPlaying(false)
        reportProgress(item)
    }

    func resume(fromSegmentStart: Bool = false) {
        held = false
        guard let item = current else {
            playNext(onset: "resume")
            return
        }
        audio.ensureRunning()
        if fromSegmentStart || needsReschedule {
            schedule(item, from: fromSegmentStart ? 0 : item.lastFrame, onset: "resume")
        } else if !playing {
            guard audio.playerNode.engine != nil, audio.engine.isRunning else {
                needsReschedule = true
                return
            }
            audio.playerNode.play()
            setPlaying(true)
            onAudioOnset("resume")
        }
    }

    func setRate(_ rate: Double) {
        audio.timePitch.rate = Float(rate)
    }

    // MARK: - Private

    private func playNext(onset: String? = nil) {
        guard current == nil, !held else { return }
        guard !queue.isEmpty else {
            setPlaying(false)
            return
        }
        let item = queue.removeFirst()
        current = item
        let start = AVAudioFramePosition(item.header.startOffsetMs / Self.msPerSecond * Self.sampleRate)
        schedule(item, from: min(max(0, start), AVAudioFramePosition(item.buffer.frameLength)), onset: onset)
    }

    /// Play `item` from `frame` on a freshly stopped player node.
    private func schedule(_ item: Item, from frame: AVAudioFramePosition, onset: String? = nil) {
        token += 1
        let myToken = token
        audio.ensureRunning()
        let node = audio.playerNode
        guard node.engine != nil, audio.engine.isRunning else {
            needsReschedule = true
            setPlaying(false)
            return
        }
        node.stop()
        needsReschedule = false
        item.baseFrame = frame
        item.lastFrame = frame
        let tail = Self.slice(item.buffer, from: frame) ?? item.buffer
        node.scheduleBuffer(tail, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            DispatchQueue.main.async { self?.segmentFinished(token: myToken) }
        }
        node.play()
        setPlaying(true)
        if let onset { onAudioOnset(onset) }
        if !item.started {
            item.started = true
            report(.started(epoch: epoch, segmentId: item.header.segmentId, offsetMs: Self.ms(frame), durationMs: Self.ms(item.buffer)))
        }
    }

    private func segmentFinished(token finished: Int) {
        guard finished == token, let item = current else { return }
        report(.ended(epoch: epoch, segmentId: item.header.segmentId, durationMs: Self.ms(item.buffer)))
        current = nil
        playNext(onset: nil)
    }

    private func stopCurrent() {
        token += 1
        if audio.playerNode.engine != nil { audio.playerNode.stop() }
        current = nil
        needsReschedule = false
        setPlaying(false)
    }

    private func position(of item: Item) -> AVAudioFramePosition {
        let node = audio.playerNode
        guard playing, node.engine != nil, audio.engine.isRunning,
              let renderTime = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: renderTime) else {
            return item.lastFrame
        }
        return min(item.baseFrame + max(0, playerTime.sampleTime), AVAudioFramePosition(item.buffer.frameLength))
    }

    private func setPlaying(_ value: Bool) {
        if value {
            if progressTimer == nil {
                progressTimer = Timer.scheduledTimer(withTimeInterval: Self.progressInterval, repeats: true) { [weak self] _ in
                    guard let self, let item = self.current, self.playing else { return }
                    item.lastFrame = self.position(of: item)
                    self.reportProgress(item)
                }
            }
        } else {
            progressTimer?.invalidate()
            progressTimer = nil
        }
        if value != playing {
            playing = value
            onPlayingChange(value)
        }
    }

    private func reportProgress(_ item: Item) {
        guard item.started else { return }
        report(.progress(epoch: epoch, segmentId: item.header.segmentId, offsetMs: Self.ms(item.lastFrame)))
    }

    private func engineWillRebuild() {
        guard let item = current else { return }
        item.lastFrame = position(of: item)
        token += 1 // the old node's completion callbacks no longer count
    }

    private func engineDidRebuild() {
        guard let item = current else { return }
        // Key off `held`, not `playing`: a schedule that found the engine stopped (e.g. voice
        // processing restarting it right after Live Voice turns on) leaves `playing` false even
        // though the listener wants audio, and this restart is the chance to start it.
        if held {
            needsReschedule = true
        } else {
            schedule(item, from: item.lastFrame, onset: "rebuild")
        }
    }

    // MARK: - Decoding helpers

    private static var sampleRate: Double { AudioEngine.playbackFormat.sampleRate }
    private static func ms(_ frames: AVAudioFramePosition) -> Int { Int((Double(frames) / sampleRate * msPerSecond).rounded()) }
    private static func ms(_ buffer: AVAudioPCMBuffer) -> Int { ms(AVAudioFramePosition(buffer.frameLength)) }

    /// Decode mp3 / wav bytes into a buffer in `AudioEngine.playbackFormat`.
    private static func decode(_ data: Data, mimeType: String) -> AVAudioPCMBuffer? {
        let ext = mimeType.contains("wav") ? "wav" : mimeType.contains("aac") || mimeType.contains("mp4") ? "m4a" : "mp3"
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(ext)
        defer { try? FileManager.default.removeItem(at: url) }
        do {
            try data.write(to: url, options: .noFileProtection)
            let file = try AVAudioFile(forReading: url)
            guard let raw = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { return nil }
            try file.read(into: raw)
            return try convert(raw, to: AudioEngine.playbackFormat)
        } catch {
            print("[player] decode failed: \(error)")
            return nil
        }
    }

    private static func convert(_ input: AVAudioPCMBuffer, to format: AVAudioFormat) throws -> AVAudioPCMBuffer? {
        if input.format == format { return input }
        guard let converter = AVAudioConverter(from: input.format, to: format) else { return nil }
        let ratio = format.sampleRate / input.format.sampleRate
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(Double(input.frameLength) * ratio) + 1_024) else { return nil }
        var consumed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if consumed {
                status.pointee = .endOfStream
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return input
        }
        if let error { throw error }
        return out
    }

    /// Copy of `buffer` starting at `frame` (to start a segment part-way through).
    private static func slice(_ buffer: AVAudioPCMBuffer, from frame: AVAudioFramePosition) -> AVAudioPCMBuffer? {
        guard frame > 0 else { return buffer }
        let total = AVAudioFramePosition(buffer.frameLength)
        let count = AVAudioFrameCount(max(1, total - frame))
        guard let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: count),
              let src = buffer.floatChannelData, let dst = out.floatChannelData else { return nil }
        let start = Int(min(frame, total - 1))
        for ch in 0..<Int(buffer.format.channelCount) {
            dst[ch].update(from: src[ch].advanced(by: start), count: Int(count))
        }
        out.frameLength = count
        return out
    }
}
