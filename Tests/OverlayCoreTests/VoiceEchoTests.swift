import Foundation
import Testing
@testable import OverlayCore

/// Overlay must never take its own voice for the person's (0.12.2). Each case is one the user
/// hit on 2026-11-30, or one measured in the echo spike.
@Suite struct VoiceEchoTests {
    static let step = "Click the Play button in the middle of the screen. It opens the list of your worlds."
    static let question = "Do you want to start in Survival or Creative?"

    @Test func phrasesBeforeAPauseAreKept() {
        // As Apple's recognizer reported it in the spike: timed once the phrase ended, then a new phrase.
        var heard = HeardPhrases()
        heard.update("Your new", phraseEnded: false)
        heard.update("Your new world is loading now", phraseEnded: false)
        heard.update("Your new world is loading now", phraseEnded: true)
        heard.update("Stop", phraseEnded: false)
        heard.update("Stop", phraseEnded: true) // The final result holds only the last phrase.
        #expect(heard.phrases == ["Your new world is loading now", "Stop"])
        #expect(heard.text == "Your new world is loading now Stop")
    }

    @Test func aPhraseThatGoesOnIsNotCountedTwice() {
        var heard = HeardPhrases()
        heard.update("show me", phraseEnded: true)
        heard.update("show me again", phraseEnded: false)
        #expect(heard.phrases == ["show me again"])
    }

    @Test func overlaysOwnWordsAreTakenOffTheStart() {
        #expect(OwnVoice.strip("click the play button in the middle of the screen Jarvis stop", lines: [Self.step]) == "Jarvis stop")
        // Heard from partway through the line, with a misheard word.
        #expect(OwnVoice.strip("list of your world's Jarvis next", lines: [Self.step]) == "Jarvis next")
        #expect(OwnVoice.strip("the play bottom in the middle of the screen", lines: [Self.step]) == "")
    }

    @Test func aReplyThatRepeatsOverlaysWordsIsKept() {
        #expect(OwnVoice.strip("Creative", lines: [Self.question]) == "Creative")
        #expect(OwnVoice.strip("survival or creative", lines: [Self.question]) == "survival or creative")
        #expect(OwnVoice.strip("I want creative please", lines: [Self.question]) == "I want creative please")
    }

    @Test func ownLineHeardAfterTheWakeWordIsNotSentAsARequest() {
        // 2026-11-30 02:35: "Jarvis", then Overlay's question started and was heard as the reply.
        let request = WakeWord.request(in: ["Jarvis", Self.question], wakeWord: "Jarvis", ownLines: [Self.question])
        #expect(request == "")
    }

    @Test func wakeWordWorksWhileOverlayIsTalking() {
        // Without echo cancellation the microphone hears Overlay's line first.
        let phrases = ["click the play button in the middle of the screen Jarvis stop"]
        #expect(WakeWord.request(in: phrases, wakeWord: "Jarvis", ownLines: [Self.step]) == "stop")
        #expect(WakeWord.request(in: phrases, wakeWord: "Jarvis") == nil) // Not Overlay's words: a late mention.
    }

    @Test func wakeWordWorksAfterAPauseInOtherTalk() {
        // A video or a TV keeps talking; "Jarvis" starts its own phrase.
        let phrases = ["we have to get to the village before night", "Jarvis show me again"]
        #expect(WakeWord.request(in: phrases, wakeWord: "Jarvis") == "show me again")
        #expect(WakeWord.request(in: ["Jarvis", "how do I make a new world"], wakeWord: "Jarvis") == "how do I make a new world")
    }

    @Test func aMentionInTheMiddleOfASentenceStillDoesNotWake() {
        #expect(WakeWord.request(in: ["I was telling my friend about Jarvis"], wakeWord: "Jarvis") == nil)
    }
}

/// While the person talks, Overlay waits instead of talking into the microphone (0.12.2).
@MainActor
@Suite struct NarratorHoldTests {
    private func narrator() -> (StepNarrator, SpokenStepsTests.FakeSpeaker, Box) {
        let speaker = SpokenStepsTests.FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        let lines = Box()
        narrator.onLine = { lines.values.append($0) }
        return (narrator, speaker, lines)
    }

    final class Box { var values: [String] = [] }

    @Test func aLineThatArrivesWhileThePersonTalksWaits() {
        let (narrator, speaker, lines) = narrator()
        narrator.personStartedTalking()
        narrator.questionAsked("Survival or Creative?")
        #expect(speaker.spoken.isEmpty)
        narrator.personDone(sayHeld: true) // They said nothing that replaces it.
        #expect(speaker.spoken == ["Survival or Creative?"])
        #expect(lines.values == ["Survival or Creative?"])
    }

    @Test func whatThePersonSaidMakesTheWaitingLineStale() {
        let (narrator, speaker, lines) = narrator()
        narrator.personStartedTalking()
        narrator.finished("Done.")
        narrator.personDone(sayHeld: false)
        #expect(speaker.spoken.isEmpty)
        #expect(lines.values.isEmpty)
    }

    @Test func silenceDropsTheWaitingLine() {
        let (narrator, speaker, _) = narrator()
        narrator.personStartedTalking()
        narrator.questionAsked("Survival or Creative?")
        narrator.silence()
        narrator.personDone(sayHeld: true)
        #expect(speaker.spoken.isEmpty)
    }

    @Test func talkingStopsOverlayAtOnce() {
        let (narrator, speaker, _) = narrator()
        narrator.questionAsked("Survival or Creative?")
        narrator.personStartedTalking()
        #expect(speaker.events.last == .stop)
        // After they're done, lines play again as usual.
        narrator.personDone(sayHeld: false)
        narrator.finished("Done.")
        #expect(speaker.spoken == ["Survival or Creative?", "Done."])
    }
}
