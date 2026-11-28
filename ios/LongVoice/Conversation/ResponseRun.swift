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
    /// Played to its end for the listener at least once. `status` is the playback cursor (a seek marks
    /// skipped sentences played so they aren't sent); this only records real listening, so seeks and
    /// decode errors never set it.
    var heard = false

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
    /// Sticky: audio of this response has started playing at least once. Unlike `hasHeardAnything()`,
    /// seeking back to the first sentence doesn't clear it.
    var heardOnce = false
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

    /// The playback cursor as text: everything before the current position plus a proportional part of
    /// the sentence playing now. Drives the transcript's read cursor and where "Resume" restarts. What was
    /// really heard is `heardContent()`.
    func heardText() -> String {
        var parts: [String] = []
        for s in segments {
            if s.status == .played {
                parts.append(s.text)
            } else {
                let partial = partiallyPlayed(s)
                if !partial.isEmpty { parts.append(partial) }
                break
            }
        }
        return parts.joined(separator: " ")
    }

    /// What the listener actually heard, for the model's context. Sentences skipped by a seek or lost to a
    /// decode error are left out, with "…" marking each gap: heard 1–2, tapped 5, heard 5 → "S1 S2 … S5".
    /// Equals `heardText()` when playback simply ran front to back.
    func heardContent() -> String {
        let cursor = firstUnplayedIndex()
        var out = ""
        var skipped = false
        for s in segments {
            let piece = s.heard ? s.text : (s.index == cursor ? partiallyPlayed(s) : "")
            if piece.isEmpty {
                skipped = true
                continue
            }
            out += out.isEmpty ? (skipped ? "… " : "") : (skipped ? " … " : " ")
            out += piece
            skipped = false
        }
        return out
    }

    /// The words of the sentence at the cursor that have played so far, in proportion to its audio.
    private func partiallyPlayed(_ s: SegmentRecord) -> String {
        guard s.status == .playing || (s.playedOffsetMs > 0 && s.status == .ready) else { return "" }
        let ratio = (s.durationMs ?? 0) > 0 ? min(1.0, s.playedOffsetMs / (s.durationMs ?? 1)) : 0
        let words = s.text.split(whereSeparator: \.isWhitespace)
        let n = Int(floor(Double(words.count) * ratio))
        return words.prefix(n).joined(separator: " ")
    }

    /// The sentence just heard and the one playing now, for echo detection. Never includes sentences not yet
    /// spoken, so a question reusing the answer's upcoming words isn't mistaken for the assistant's own voice.
    func recentlySpokenText() -> String {
        let i = firstUnplayedIndex()
        var parts: [String] = []
        if i > 0, segments[i - 1].heard { parts.append(segments[i - 1].text) }
        if i < segments.count, segments[i].status == .playing || segments[i].playedOffsetMs > 0 {
            parts.append(segments[i].text)
        }
        return parts.joined(separator: " ")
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

    /// Make playback start at the sentence containing word `wordIndex`. Earlier sentences are skipped over
    /// (they only move the cursor and don't become `heard`); that sentence and later ones play again,
    /// reusing audio that's already synthesized. Callers cancel any in-flight synthesis first.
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
