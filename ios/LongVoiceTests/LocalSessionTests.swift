import Foundation
import Testing
@testable import LongVoice

/// End-to-end conversation behaviour of `LocalSession` against scripted providers. Each test is one
/// listener scenario, including the regressions from the November 2026 review.
@MainActor
@Suite(.serialized)
struct LocalSessionTests {
    static let answer = [
        "The Roman Republic did not fall in a single moment. ",
        "Its collapse unfolded over roughly a century of escalating crises. ",
        "Land inequality pushed many small farmers off their holdings. ",
        "Generals built armies loyal to themselves rather than to the state. ",
        "Eventually civil war made one-man rule seem like the only way out. ",
    ]
    static let question = "Why did the Roman Republic collapse?"
    static let clarifyQuestion = "Can you explain that in more detail?"

    @Test func fullVoiceTurn() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        try await h.playAll()
        try await waitFor("complete") { h.messages.count == 2 && h.messages[1].status == .complete }
        #expect(h.state == .listening)
        #expect(h.messages[0].text == Self.question)
        #expect(h.messages[1].text == Self.answer.joined())
        #expect(h.messages[1].heardContent == nil) // heard front to back: nothing to add
    }

    /// Review #1: replaying an old answer from sentence 1 and speaking during the TTS lead-in used to
    /// merge into the old question and delete the answer.
    @Test func replayFromFirstSentenceNeverMergesIntoOldQuestion() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        try await h.playAll()
        try await waitFor("first answer") { h.messages.count == 2 && h.messages[1].status == .complete }
        let answerId = h.messages[1].id

        h.session.playFrom(messageId: answerId, wordIndex: 0)
        h.llm.queue(LlmScript(deltas: ["Greece fell for different reasons. "]))
        h.session.submitText("And what about ancient Greece?")
        try await waitFor("follow-up request") { h.llm.requests.count == 2 }

        #expect(h.messages[0].text == Self.question)
        #expect(h.messages.contains { $0.id == answerId })
    }

    /// Review #2: a classifier result landing after Stop used to start a brand-new answer.
    @Test func lateClassifierResultCannotUndoStop() async throws {
        let h = Harness()
        h.classifier.delayMs = 60
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        h.play(h.playable[0])

        h.stt.say("Let's talk about volcanoes instead.")
        try await waitFor("classification in flight") { h.classifier.requests.count == 1 }
        h.session.stopAll()
        try await pause(150)

        #expect(h.llm.requests.count == 1)
        #expect(h.session.active == nil)
        #expect(h.state == .listening)
    }

    /// Review #3: echo filtering dropped real speech, ran while paused, and swallowed commands.
    @Test func echoFilterOnlyMatchesSpokenWordsAndSparesCommands() async throws {
        let h = Harness()
        var script = Self.answer
        script[0] = "Hold on, the story is longer than it seems. "
        h.llm.queue(LlmScript(deltas: script))
        await h.startMic()
        try await h.ask()
        try await waitFor("generation") { h.session.active?.generationComplete == true }
        h.play(h.playable[0])
        let segments = h.session.active!.segments
        #expect(segments.count >= 3)

        // Words from a sentence that hasn't played yet are the listener, not echo.
        h.stt.events?.onPartial(segments[2].text.split(separator: " ").prefix(6).joined(separator: " "))
        #expect(h.state == .interrupted)
        h.stt.events?.onEndOfTurn()
        #expect(h.state == .speaking)

        // The sentence that just played is echo.
        h.stt.events?.onPartial(segments[0].text.split(separator: " ").dropFirst(2).prefix(6).joined(separator: " "))
        #expect(h.state == .speaking)

        // "Hold on" pauses even though the answer just said it.
        h.stt.say("Hold on.")
        try await waitFor("paused by command") { h.state == .paused }

        // Nothing is audible while paused, so repeating the answer's words is a real follow-up.
        h.llm.queue(LlmScript(deltas: ["That means the change was gradual. "]))
        h.stt.say(segments[0].text)
        try await waitFor("follow-up request") { h.llm.requests.count == 2 }
    }

    /// Review #4a: tapping an on-hold answer whose generation had failed drained its buffer and stuck.
    @Test func tappingFailedOnHoldAnswerRestartsGeneration() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer, delayMs: 40, failAfter: 3))
        await h.startMic()
        try await h.ask()
        h.play(h.playable[0])
        h.llm.queue(LlmScript(deltas: ["Land inequality means a few families owned most farmland. "]))
        h.stt.say(Self.clarifyQuestion)
        try await waitFor("clarification request") { h.llm.requests.count == 2 }
        let originalId = h.messages[1].id
        try await waitFor("original fails on hold") { h.session.suspended?.generationError != nil }

        h.llm.queue(LlmScript(deltas: ["Eventually civil war made one-man rule seem like the only way out. "]))
        h.session.playFrom(messageId: originalId, wordIndex: nil)
        try await waitFor("continuation request") { h.llm.requests.count == 3 }
        #expect(h.llm.requests[2].instructions.contains(continuationNote))
        try await h.playAll()
        let original = { h.messages.first { $0.id == originalId } }
        try await waitFor("original completes") { original()?.status == .complete }
        #expect(original()?.text.contains("one-man rule") == true)
    }

    /// Review #4b: End live after a speech-recognition failure left the answer held with the UI in idle.
    @Test func endLiveAfterSttFailurePausesTheAnswer() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        h.play(h.playable[0])

        h.stt.failOpen = true
        h.stt.events?.onError(ProviderError("socket closed", provider: "fake"))
        try await waitFor("stt error") { h.state == .error }
        h.session.endSession()
        #expect(h.state == .paused)
        #expect(h.session.active != nil)

        h.session.userResume()
        #expect(h.state == .speaking)
        try await h.playAll()
        try await waitFor("complete") { h.messages[1].status == .complete }
    }

    /// Review #5: with only an on-hold answer left, follow-ups were classified against its original
    /// question instead of the clarification just answered.
    @Test func followUpsAreClassifiedAgainstTheFinishedClarification() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        h.play(h.playable[0])

        let clarification = "Land inequality means a few families owned most farmland."
        h.llm.queue(LlmScript(deltas: [clarification + " "]))
        h.stt.say(Self.clarifyQuestion)
        try await waitFor("clarification audio") { h.llm.requests.count == 2 && !h.playable.isEmpty }
        try await h.playAll()
        try await waitFor("clarification done") { h.state == .listening && h.session.hasSuspended }

        h.stt.say("Why did they own so much of it?")
        try await waitFor("second classification") { h.classifier.requests.count == 2 }
        let req = h.classifier.requests[1]
        #expect(req.originalQuestion == Self.clarifyQuestion)
        #expect(req.recentlyHeard.trimmingCharacters(in: .whitespaces) == clarification)
        #expect(req.hasSuspended)
    }

    /// Review #6: skipping ahead and decode errors used to count skipped sentences as heard.
    @Test func modelIsToldOnlyWhatWasReallyHeard() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        try await waitFor("generation") { h.session.active?.generationComplete == true }
        let s = h.session.active!.segments.map(\.text)
        #expect(s.count == 4)
        let answerId = h.messages[1].id

        // Hear the first segment, jump to the third and hear it, then the last fails to decode.
        h.play(h.playable[0])
        h.session.playFrom(messageId: answerId, wordIndex: countWords(s[0]) + countWords(s[1]))
        try await waitFor("audio after jump") { !h.playable.isEmpty }
        #expect(h.playable[0].text == s[2])
        h.play(h.playable[0])
        try await waitFor("last segment audio") { h.playable.count > 1 }
        h.failToDecode(h.playable[1])
        try await waitFor("complete") { h.messages[1].status == .complete }

        let expected = "\(s[0]) … \(s[2])"
        #expect(h.messages[1].heardContent == expected)
        h.llm.queue(LlmScript(deltas: ["Sure. "]))
        h.session.submitText("What happened next?")
        try await waitFor("next request") { h.llm.requests.count == 2 }
        #expect(h.llm.requests[1].input[1].content == expected)
    }

    /// Review #7: typed "continue" resumes in place (like the Resume button); spoken "continue" restarts
    /// the sentence the listener talked over.
    @Test func typedContinueResumesInPlaceAndSpokenRestartsSentence() async throws {
        let h = Harness()
        h.llm.queue(LlmScript(deltas: Self.answer))
        await h.startMic()
        try await h.ask()
        h.started(h.playable[0])

        h.session.userPause()
        h.session.submitText("continue")
        try await waitFor("typed resume") { h.state == .speaking }
        #expect(h.lastResumeFromSegmentStart == false)

        h.session.userPause()
        h.stt.say("Continue.")
        try await waitFor("spoken resume") { h.state == .speaking }
        #expect(h.lastResumeFromSegmentStart == true)
    }
}
