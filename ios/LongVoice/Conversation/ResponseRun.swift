import Foundation

/// Tracks one assistant response across text generation, TTS synthesis, and playback.
/// Port of `server/conversation/responseRun.ts`.

private func normalizeSourceUrl(_ raw: String) -> String? {
    guard var comps = URLComponents(string: raw),
          let scheme = comps.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else { return nil }
    if var items = comps.queryItems {
        items.removeAll { $0.name == "utm_source" && $0.value == "openai" }
        comps.queryItems = items.isEmpty ? nil : items
    }
    return comps.url?.absoluteString
}

enum SegmentStatus {
    case queued, synthesizing, ready, playing, played
}

final class SegmentRecord {
    let id = UUID().uuidString
    var index: Int
    let text: String
    var status: SegmentStatus = .queued
    var audio: Data?
    var mimeType: String?
    var durationMs: Double?
    var playedOffsetMs: Double = 0
    var sentEpoch: Int?

    init(index: Int, text: String) {
        self.index = index
        self.text = text
    }
}

enum ResponseKind: String {
    case answer, clarification
}

final class ResponseRun {
    let id = UUID().uuidString
    let kind: ResponseKind
    let userMessageId: String
    var assistantMessageId: String
    let turnEndedAt: Date
    let segmenter = SentenceSegmenter()
    var metrics: TurnMetrics

    var text = ""
    var sources: [SourceCitation] = []
    var generationComplete = false
    var generating = false
    var generationError: Error?
    var segments: [SegmentRecord] = []

    var llmTask: Task<Void, Never>?
    var ttsBusy = false
    var ttsTask: Task<Void, Never>?

    var cancelled = false
    var suspended = false
    var resumeFrom: (index: Int, offsetMs: Double)?

    init(kind: ResponseKind, userMessageId: String, assistantMessageId: String, turnEndedAt: Date) {
        self.kind = kind
        self.userMessageId = userMessageId
        self.assistantMessageId = assistantMessageId
        self.turnEndedAt = turnEndedAt
        self.metrics = TurnMetrics(responseId: id)
    }

    @discardableResult
    func addSource(_ source: SourceCitation) -> Bool {
        guard let url = normalizeSourceUrl(source.url) else { return false }
        let title = source.title?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = (title?.isEmpty == false) ? title : nil
        if let idx = sources.firstIndex(where: { $0.url == url }) {
            if sources[idx].title == nil, let cleanTitle {
                sources[idx].title = cleanTitle
                return true
            }
            return false
        }
        sources.append(SourceCitation(url: url, title: cleanTitle))
        return true
    }

    @discardableResult
    func addSegments(_ texts: [String]) -> [SegmentRecord] {
        var added: [SegmentRecord] = []
        for t in texts {
            let seg = SegmentRecord(index: segments.count, text: t)
            segments.append(seg)
            added.append(seg)
        }
        return added
    }

    func hasHeardAnything() -> Bool {
        segments.contains { $0.status == .played || $0.status == .playing }
    }

    func firstUnplayedIndex() -> Int {
        segments.firstIndex { $0.status != .played } ?? segments.count
    }

    func heardText() -> String {
        var parts: [String] = []
        for s in segments {
            if s.status == .played {
                parts.append(s.text)
            } else if s.status == .playing || (s.playedOffsetMs > 0 && s.status == .ready) {
                let ratio = (s.durationMs ?? 0) > 0 ? min(1.0, s.playedOffsetMs / (s.durationMs ?? 1)) : 0
                let words = s.text.split(whereSeparator: \.isWhitespace)
                let n = Int(floor(Double(words.count) * ratio))
                if n > 0 {
                    parts.append(words.prefix(n).joined(separator: " "))
                }
                break
            } else {
                break
            }
        }
        return parts.joined(separator: " ")
    }

    /// The previous completed segment and the segment currently playing (excludes future unplayed text).
    func recentlySpokenText() -> String {
        let i = firstUnplayedIndex()
        let start = max(0, i - 1)
        let end = min(segments.count, i + 1)
        guard start < end else { return "" }
        return segments[start..<end].map(\.text).joined(separator: " ")
    }

    func bufferedAheadMs() -> Double {
        var ms = 0.0
        for s in segments where s.status == .ready || s.status == .playing {
            ms += max(0, (s.durationMs ?? 0) - s.playedOffsetMs)
        }
        return ms
    }

    func isFinished() -> Bool {
        generationComplete
            && !generating
            && segmenter.pending.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && segments.allSatisfy { $0.status == .played }
    }

    func prepareResume(fromSegmentStart: Bool) {
        let i = firstUnplayedIndex()
        if i < segments.count, segments[i].audio != nil {
            let seg = segments[i]
            resumeFrom = (index: i, offsetMs: fromSegmentStart ? 0 : max(0, seg.playedOffsetMs - 300))
        } else {
            resumeFrom = nil
        }
        for s in segments {
            s.sentEpoch = nil
            if s.status == .playing { s.status = s.audio != nil ? .ready : .queued }
            if s.status != .played && fromSegmentStart { s.playedOffsetMs = 0 }
        }
        if i < segments.count, !fromSegmentStart, let rf = resumeFrom {
            segments[i].playedOffsetMs = rf.offsetMs
        }
    }

    func seekToWord(_ wordIndex: Int) {
        guard !segments.isEmpty else { return }
        var target = segments.count - 1
        var words = 0
        for s in segments {
            words += countWords(s.text)
            if wordIndex < words {
                target = s.index
                break
            }
        }
        resumeFrom = nil
        for s in segments {
            s.sentEpoch = nil
            if s.index < target {
                s.status = .played
                s.playedOffsetMs = s.durationMs ?? 0
            } else {
                s.status = s.audio != nil ? .ready : .queued
                s.playedOffsetMs = 0
            }
        }
    }
}
