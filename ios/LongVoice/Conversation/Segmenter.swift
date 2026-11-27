import Foundation

/// Buffers streamed LLM text and emits complete speech segments.
/// Port of `server/conversation/segmenter.ts`.
final class SentenceSegmenter {
    private static let abbreviations: Set<String> = [
        "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "e.g", "i.e", "approx",
        "no", "fig", "inc", "ltd", "co", "corp", "mt", "u.s", "u.k", "a.m", "p.m", "ca", "cf", "vol",
    ]

    private static let closingChars: Set<Character> = ["\"", "'", "\u{201D}", "\u{2019}", ")", "]"]
    private static let sentenceEnders: Set<Character> = [".", "!", "?", "\u{2026}"]
    private static let clauseBreakers: Set<Character> = [",", ";", ":", "\u{2014}"]

    private var buffer = ""
    private let minChars: Int
    private let maxChars: Int

    init(minChars: Int = 60, maxChars: Int = 420) {
        self.minChars = minChars
        self.maxChars = maxChars
    }

    var pending: String { buffer }

    func push(_ delta: String) -> [String] {
        buffer += delta
        return drain(final: false)
    }

    func flush() -> [String] {
        drain(final: true)
    }

    private func drain(final: Bool) -> [String] {
        var out: [String] = []
        while let cut = findCut() {
            let piece = String(buffer[..<cut])
            buffer = String(buffer[cut...])
            let cleaned = cleanForSpeech(piece)
            if !cleaned.isEmpty { out.append(cleaned) }
        }
        if final {
            let rest = cleanForSpeech(buffer)
            buffer = ""
            if !rest.isEmpty { out.append(rest) }
        }
        var (segments, carry) = mergeShort(out, minChars: minChars)
        if !carry.isEmpty {
            if final {
                segments.append(carry)
            } else {
                let trimmedStart = buffer.drop(while: \.isWhitespace)
                buffer = "\(carry) \(trimmedStart)"
            }
        }
        return segments
    }

    private func findCut() -> String.Index? {
        var lastClause: String.Index?
        var lastClauseOffset = -1
        var offset = 0
        var i = buffer.startIndex

        while i < buffer.endIndex {
            let ch = buffer[i]
            let next = buffer.index(after: i)

            // Paragraph break.
            if ch == "\n", next < buffer.endIndex, buffer[next] == "\n",
               !buffer[..<i].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return buffer.index(after: next)
            }

            if Self.sentenceEnders.contains(ch) {
                var j = next
                while j < buffer.endIndex, Self.closingChars.contains(buffer[j]) {
                    j = buffer.index(after: j)
                }
                if j >= buffer.endIndex { return nil } // need to see what follows
                if !buffer[j].isWhitespace {
                    i = next
                    offset += 1
                    continue
                }
                if ch == "." && isAbbreviation(dotIndex: i) {
                    i = next
                    offset += 1
                    continue
                }
                return j
            }

            if Self.clauseBreakers.contains(ch), next < buffer.endIndex, buffer[next].isWhitespace {
                lastClause = next
                lastClauseOffset = offset + 1
            }

            if offset >= maxChars {
                if let clause = lastClause, lastClauseOffset > minChars {
                    return clause
                }
                // Fall back to last space so we never split a word.
                if let ws = buffer[..<i].lastIndex(of: " "), ws > buffer.startIndex {
                    return buffer.index(after: ws)
                }
            }

            i = next
            offset += 1
        }
        return nil
    }

    private func isAbbreviation(dotIndex: String.Index) -> Bool {
        let start = buffer.index(dotIndex, offsetBy: -12, limitedBy: buffer.startIndex) ?? buffer.startIndex
        let slice = String(buffer[start..<dotIndex])
        guard let range = slice.range(of: #"[A-Za-z.]+$"#, options: .regularExpression) else { return false }
        let token = String(slice[range])
        let word = token.lowercased().drop(while: { $0 == "." })
        if Self.abbreviations.contains(String(word)) { return true }
        return token.count == 1 && token.first?.isUppercase == true && token.first?.isASCII == true
    }
}

private func mergeShort(_ pieces: [String], minChars: Int) -> ([String], String) {
    var segments: [String] = []
    var carry = ""
    for p in pieces {
        let joined = carry.isEmpty ? p : "\(carry) \(p)"
        if joined.count < minChars {
            carry = joined
        } else {
            segments.append(joined)
            carry = ""
        }
    }
    return (segments, carry)
}

private let speechCleanRules: [(NSRegularExpression, String)] = [
    (try! NSRegularExpression(pattern: #"```[\s\S]*?```"#), " "),
    (try! NSRegularExpression(pattern: #"`([^`]*)`"#), "$1"),
    (try! NSRegularExpression(pattern: #"!\[[^\]]*\]\([^)]*\)"#), " "),
    (try! NSRegularExpression(pattern: #"\(\s*\[[^\]]+\]\(https?://[^)]+\)(?:\s*[,;]\s*\[[^\]]+\]\(https?://[^)]+\))*\s*\)"#, options: .caseInsensitive), ""),
    (try! NSRegularExpression(pattern: #"\[(?:https?://)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/[^\]]*)?\]\(https?://[^)]+\)"#, options: .caseInsensitive), ""),
    (try! NSRegularExpression(pattern: #"\[([^\]]+)\]\([^)]*\)"#), "$1"),
    (try! NSRegularExpression(pattern: #"https?://\S+"#, options: .caseInsensitive), ""),
    (try! NSRegularExpression(pattern: #"\[\d+(?:\s*,\s*\d+)*\]"#), ""),
    (try! NSRegularExpression(pattern: #"^\s{0,3}#{1,6}\s+"#, options: .anchorsMatchLines), ""),
    (try! NSRegularExpression(pattern: #"^\s*[-*•]\s+"#, options: .anchorsMatchLines), ""),
    (try! NSRegularExpression(pattern: #"^\s*\d+[.)]\s+"#, options: .anchorsMatchLines), ""),
    (try! NSRegularExpression(pattern: #"\*\*|__|\*|~~"#), ""),
    (try! NSRegularExpression(pattern: #"\|"#), " "),
    (try! NSRegularExpression(pattern: #"\s+([.,!?;:])"#), "$1"),
    (try! NSRegularExpression(pattern: #"\s+"#), " "),
]

/// Strip markdown, inline web citations, and other formatting that sounds unnatural when spoken.
func cleanForSpeech(_ text: String) -> String {
    var s = text
    for (regex, template) in speechCleanRules {
        s = regex.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
    }
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
}
