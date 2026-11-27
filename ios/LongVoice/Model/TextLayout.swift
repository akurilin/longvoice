import Foundation

// Turning an answer into tappable paragraphs and sentences. The word counting must match the web
// app (web/src/components/Transcript.tsx): the server resolves "play from word N" over the
// displayed text, and aligns heard/unheard text by word count.

/// Words are whitespace-separated runs, exactly like `text.split(/\s+/).filter(Boolean)`.
func countWords(_ text: Substring) -> Int {
    text.split(whereSeparator: \.isWhitespace).count
}

func countWords(_ text: String) -> Int { countWords(Substring(text)) }

private let citationGroup = try! NSRegularExpression(
    pattern: #"\(\s*\[[^\]]+\]\(https?://[^)]+\)(?:\s*[,;]\s*\[[^\]]+\]\(https?://[^)]+\))*\s*\)"#,
    options: .caseInsensitive)
private let domainLink = try! NSRegularExpression(
    pattern: #"\[(?:https?://)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:/[^\]]*)?\]\(https?://[^)]+\)"#,
    options: .caseInsensitive)
private let spaceBeforePunctuation = try! NSRegularExpression(pattern: #" +([.,!?;:])"#)

/// Drop inline markdown citations like `([nasa.gov](https://…))`; sources are shown as chips instead.
func cleanDisplayText(_ text: String) -> String {
    var s = text
    for (regex, template) in [(citationGroup, ""), (domainLink, ""), (spaceBeforePunctuation, "$1")] {
        s = regex.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: template)
    }
    return s
}

struct SentenceSpan {
    /// UTF-16 range within the paragraph text (what UITextView works in).
    let range: NSRange
    /// Index of the sentence's first word over the whole answer.
    let startWord: Int
    let wordCount: Int
}

struct ParagraphLayout: Identifiable {
    let id: Int
    let text: String
    let startWord: Int
    let wordCount: Int
    let sentences: [SentenceSpan]
}

private let sentenceEnders: Set<Character> = [".", "!", "?", "…"]
private let closers: Set<Character> = ["\"", "”", "’", ")", "]"]

/// Split an answer into paragraphs (one per line) and each paragraph into sentences.
/// A sentence ends at whitespace preceded by . ! ? or … (optionally followed by quotes/brackets).
///   "Hi there. Bye.\nNew line." → [["Hi there.", "Bye."] (words 0, 2), ["New line."] (word 3)]
func layoutParagraphs(_ display: String) -> [ParagraphLayout] {
    var paragraphs: [ParagraphLayout] = []
    var word = 0
    for line in display.split(whereSeparator: \.isNewline) {
        let text = line.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { continue }
        let sentences = splitSentences(text, firstWord: word)
        let words = countWords(text)
        paragraphs.append(ParagraphLayout(id: paragraphs.count, text: text, startWord: word, wordCount: words, sentences: sentences))
        word += words
    }
    return paragraphs
}

private func splitSentences(_ text: String, firstWord: Int) -> [SentenceSpan] {
    var spans: [SentenceSpan] = []
    var word = firstWord
    var sentenceStart = text.startIndex
    var i = text.startIndex

    func close(at end: String.Index) {
        guard sentenceStart < end else { return }
        let piece = text[sentenceStart..<end]
        let words = countWords(piece)
        spans.append(SentenceSpan(range: NSRange(sentenceStart..<end, in: text), startWord: word, wordCount: words))
        word += words
    }

    while i < text.endIndex {
        guard text[i].isWhitespace else {
            i = text.index(after: i)
            continue
        }
        // A whitespace run: is it preceded by sentence-ending punctuation?
        var j = i
        while j > sentenceStart {
            let prev = text.index(before: j)
            if closers.contains(text[prev]) { j = prev } else { break }
        }
        let endsSentence = j > sentenceStart && sentenceEnders.contains(text[text.index(before: j)])
        var runEnd = i
        while runEnd < text.endIndex, text[runEnd].isWhitespace { runEnd = text.index(after: runEnd) }
        if endsSentence {
            close(at: i)
            sentenceStart = runEnd
        }
        i = runEnd
    }
    close(at: text.endIndex)
    return spans
}

/// UTF-16 offset just after the first `words` words of `text` (where the heard part ends).
func utf16Offset(afterWords words: Int, in text: String) -> Int {
    guard words > 0 else { return 0 }
    var seen = 0
    var inWord = false
    var idx = text.startIndex
    while idx < text.endIndex {
        let ws = text[idx].isWhitespace
        if !ws && !inWord {
            inWord = true
        } else if ws && inWord {
            inWord = false
            seen += 1
            if seen == words { return NSRange(text.startIndex..<idx, in: text).length }
        }
        idx = text.index(after: idx)
    }
    return (text as NSString).length
}

/// Host name for a source chip when the source has no title ("www.nasa.gov/…" → "nasa.gov").
func sourceLabel(_ source: SourceCitation) -> String {
    if let title = source.title?.trimmingCharacters(in: .whitespaces), !title.isEmpty { return title }
    guard let host = URL(string: source.url)?.host() else { return source.url }
    return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
}

/// ElevenLabs names look like "George - Warm, Captivating Storyteller": split into name + description.
func splitVoiceName(_ full: String) -> (name: String, description: String) {
    let parts = full.components(separatedBy: " - ")
    return (parts[0].trimmingCharacters(in: .whitespaces), parts.dropFirst().joined(separator: " - ").trimmingCharacters(in: .whitespaces))
}
