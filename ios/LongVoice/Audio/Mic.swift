import AVFoundation

enum MicError: LocalizedError {
    case denied
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case .denied: "Microphone access was denied."
        case let .unavailable(message): message
        }
    }
}

/// Asks for microphone permission once; later calls return the stored answer immediately.
func requestMicPermission() async -> Bool {
    await AVAudioApplication.requestRecordPermission()
}

/// Converts mic buffers (any rate / channel count) to 16 kHz mono PCM16 and emits 50 ms chunks,
/// the format the server streams to speech recognition. Lives on the audio thread.
final class PcmChunker {
    static let outputSampleRate = 16_000.0
    /// 50 ms at 16 kHz.
    static let chunkSamples = 800

    private let converter: AVAudioConverter
    private let outFormat: AVAudioFormat
    private var pending: [Int16] = []

    init?(inputFormat: AVAudioFormat) {
        guard let out = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Self.outputSampleRate, channels: 1, interleaved: true),
              let conv = AVAudioConverter(from: inputFormat, to: out) else { return nil }
        outFormat = out
        converter = conv
        pending.reserveCapacity(Self.chunkSamples * 2)
    }

    func append(_ buffer: AVAudioPCMBuffer, emit: (Data, Float) -> Void) {
        let ratio = Self.outputSampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
        var consumed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if consumed {
                status.pointee = .noDataNow
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, let samples = out.int16ChannelData?[0] else { return }
        pending.append(contentsOf: UnsafeBufferPointer(start: samples, count: Int(out.frameLength)))

        while pending.count >= Self.chunkSamples {
            let chunk = Array(pending.prefix(Self.chunkSamples))
            pending.removeFirst(Self.chunkSamples)
            var sumSq: Float = 0
            for s in chunk {
                let v = Float(s) / Float(Int16.max)
                sumSq += v * v
            }
            let rms = (sumSq / Float(chunk.count)).squareRoot()
            // Little-endian PCM16, which is the native byte order on every iPhone.
            emit(chunk.withUnsafeBufferPointer { Data(buffer: $0) }, rms)
        }
    }
}

/// Energy-based voice activity detection (port of LocalVad in web/src/lib/mic.ts). Used for instant
/// local ducking, and by on-device speech recognition to tell when the listener has gone quiet.
/// The speech recognizer makes the real interruption decision.
struct LocalVad {
    enum Edge { case start, end }

    /// ~200 ms of speech-level energy (4 × 50 ms chunks) counts as talking.
    private static let startChunks = 4
    /// ~800 ms of quiet ends it.
    private static let endChunks = 16

    private var floor: Float = 0.01
    private var above = 0
    /// Consecutive chunks below the speech threshold (0 while the latest chunk is loud).
    private(set) var below = 0
    private(set) var speaking = false

    mutating func update(rms: Float, assistantPlaying: Bool) -> Edge? {
        // Track the background noise floor slowly; only adapt downward quickly.
        if !speaking {
            floor = rms < floor ? rms * 0.5 + floor * 0.5 : floor * 0.995 + rms * 0.005
        }
        let threshold = max(assistantPlaying ? 0.045 : 0.02, floor * (assistantPlaying ? 4 : 3))
        if rms > threshold {
            above += 1
            below = 0
        } else {
            below += 1
            above = 0
        }
        if !speaking && above >= Self.startChunks {
            speaking = true
            return .start
        }
        if speaking && below >= Self.endChunks {
            speaking = false
            return .end
        }
        return nil
    }
}
