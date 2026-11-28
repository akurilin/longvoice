import Foundation

/// Fast, deterministic interpretation of short utterances.
/// Port of `server/conversation/intents.ts`.

enum ControlCommand: String {
    case pause, resume, stop
}

enum InterruptionIntent: String, CaseIterable {
    case clarification, redirect, pause, resume, stop, ignore
}

private let nonWordRegex = try! NSRegularExpression(pattern: #"[^a-z0-9' ]+"#)
private let multiSpaceRegex = try! NSRegularExpression(pattern: #"\s+"#)

func normalizeUtterance(_ text: String) -> String {
    var s = text.lowercased().replacingOccurrences(of: "\u{2019}", with: "'")
    s = nonWordRegex.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: " ")
    s = multiSpaceRegex.stringByReplacingMatches(in: s, range: NSRange(s.startIndex..., in: s), withTemplate: " ")
    return s.trimmingCharacters(in: .whitespacesAndNewlines)
}

private let politePrefix = #"(?:(?:ok(?:ay)?|alright|all right|please|hey|um|uh|so|yeah|yes|now)\s+)*"#
private let politeTail = #"(?:\s+(?:please|for now|now|then|thanks|thank you|a bit|for a bit))*"#

private func phraseRegex(_ alternatives: [String]) -> NSRegularExpression {
    let pattern = "^\(politePrefix)(?:\(alternatives.joined(separator: "|")))\(politeTail)$"
    return try! NSRegularExpression(pattern: pattern)
}

private let pauseRegex = phraseRegex([
    #"pause(?: (?:it|that|there|for a (?:second|sec|moment|minute)))?"#,
    #"hold on(?: (?:a )?(?:second|sec|moment|minute))?"#,
    #"hold up"#,
    #"hang on(?: (?:a )?(?:second|sec|moment|minute))?"#,
    #"wait(?: (?:a|one) (?:second|sec|moment|minute))?"#,
    #"wait wait"#,
    #"one (?:second|sec|moment|minute)"#,
    #"just a (?:second|sec|moment|minute)"#,
    #"give me a (?:second|sec|moment|minute)"#,
    #"stop for a (?:second|sec|moment|minute)"#,
])

private let resumeRegex = phraseRegex([
    #"continue(?: (?:on|the answer|what you were saying|where you left off|from where you (?:left off|stopped)))?"#,
    #"(?:please )?go on"#,
    #"go ahead"#,
    #"keep going"#,
    #"carry on"#,
    #"resume(?: (?:it|playback|the answer))?"#,
    #"unpause"#,
    #"play"#,
    #"(?:ok(?:ay)? )?where were we"#,
    #"go back to (?:the|your) (?:original|previous|earlier|main) (?:answer|point|topic|explanation)"#,
    #"back to (?:the|your) (?:original|previous|earlier|main) (?:answer|point|topic|explanation)"#,
    #"(?:you can |please )?continue now"#,
    #"got it(?:,)? (?:continue|go on|keep going)"#,
    #"(?:ok(?:ay)?|thanks|thank you|got it) (?:continue|go on|keep going|carry on)"#,
])

private let stopRegex = phraseRegex([
    #"stop(?: (?:it|that|talking|speaking|there))?"#,
    #"cancel(?: (?:that|it))?"#,
    #"never ?mind"#,
    #"forget (?:it|that|about it)"#,
    #"that's enough"#,
    #"that is enough"#,
    #"enough"#,
    #"be quiet"#,
    #"quiet"#,
    #"shut up"#,
    #"skip (?:it|that)"#,
])

private let redirectRegex = try! NSRegularExpression(
    pattern: #"\b(something else|another topic|different topic|new topic|change (?:the )?(?:topic|subject)|talk about|instead|forget (?:about )?that|let's discuss|new question|different question|unrelated)\b"#
)

private func matches(_ regex: NSRegularExpression, _ text: String) -> Bool {
    regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

func matchCommand(_ text: String) -> ControlCommand? {
    let n = normalizeUtterance(text)
    if n.isEmpty || n.split(separator: " ").count > 8 { return nil }
    if matches(pauseRegex, n) { return .pause }
    if matches(resumeRegex, n) { return .resume }
    if matches(stopRegex, n) { return .stop }
    return nil
}

private let backchannels: Set<String> = [
    "", "um", "uh", "uhm", "erm", "er", "hmm", "hm", "mm", "mhm", "mm hmm", "uh huh", "ah", "oh",
    "yeah", "yep", "yes", "ok", "okay", "right", "sure", "i see", "wow", "nice", "cool", "huh",
    "interesting", "got it", "alright", "all right", "true", "exactly", "uh uh",
]

func isBackchannel(_ text: String) -> Bool {
    let n = normalizeUtterance(text)
    if backchannels.contains(n) { return true }
    let words = n.split(separator: " ").map(String.init)
    return words.count <= 3 && words.allSatisfy { backchannels.contains($0) }
}

func isSubstantive(_ text: String) -> Bool {
    let n = normalizeUtterance(text)
    return n.contains(where: { $0.isASCII && $0.isLetter }) && !isBackchannel(n)
}

/// Whether `utterance` is probably the mic picking up the assistant's own voice.
/// One-word utterances only count when `allowSingleWord` is set: normally a single word could just
/// as well be the listener ("Algebra?"), but right after playback starts it's almost always echo.
func isLikelyEcho(_ utterance: String, recentAssistantText: String, allowSingleWord: Bool = false) -> Bool {
    let u = normalizeUtterance(utterance).split(separator: " ").map(String.init).filter { $0.count > 1 }
    if u.count < (allowSingleWord ? 1 : 2) || recentAssistantText.isEmpty { return false }
    let words = normalizeUtterance(recentAssistantText).split(separator: " ").map(String.init)
    let a = Set(words)
    // A streaming partial's last word can be cut off ("Al" for "Algebra"), so match it as a prefix.
    let hits = u.enumerated().filter { i, w in
        a.contains(w) || (i == u.count - 1 && words.contains { $0.hasPrefix(w) })
    }.count
    return Double(hits) / Double(u.count) >= 0.8
}

func heuristicIntent(_ text: String) -> InterruptionIntent {
    if let cmd = matchCommand(text) {
        switch cmd {
        case .pause: return .pause
        case .resume: return .resume
        case .stop: return .stop
        }
    }
    if !isSubstantive(text) { return .ignore }
    let n = normalizeUtterance(text)
    if matches(redirectRegex, n) { return .redirect }
    return .clarification
}
