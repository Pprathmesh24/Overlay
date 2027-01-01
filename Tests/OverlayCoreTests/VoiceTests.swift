import Foundation
import Testing
@testable import OverlayCore

/// Talking to Overlay (0.12.0): the wake word, short commands, and where words go.
@Suite struct VoiceTests {
    @Test func wakeWordAtTheStartGivesWhatFollows() {
        #expect(WakeWord.request(in: "Jarvis next", wakeWord: "Jarvis") == "next")
        #expect(WakeWord.request(in: "Hey Jarvis, open music", wakeWord: "Jarvis") == "open music")
        #expect(WakeWord.request(in: "Jarvis", wakeWord: "Jarvis") == "")
    }

    @Test func slightlyMisheardWakeWordsStillCount() {
        // Heard by Apple's recognizer in the spike.
        #expect(WakeWord.request(in: "Jaris how are you", wakeWord: "Jarvis") == "how are you")
        #expect(WakeWord.request(in: "Travis next", wakeWord: "Jarvis") == "next")
        #expect(WakeWord.request(in: "over lay show me again", wakeWord: "Overlay") == "show me again")
        #expect(WakeWord.request(in: "Novah next", wakeWord: "Nova") == "next")
    }

    @Test func otherWordsAndLateMentionsDoNotWake() {
        #expect(WakeWord.request(in: "Hey Siri next", wakeWord: "Jarvis") == nil)
        #expect(WakeWord.request(in: "I was telling my friend about Jarvis", wakeWord: "Jarvis") == nil)
        // Short wake words are matched less loosely: "now" and "over" aren't Nova.
        #expect(WakeWord.request(in: "now open it", wakeWord: "Nova") == nil)
        #expect(WakeWord.request(in: "over there", wakeWord: "Nova") == nil)
    }

    @Test func whileSoundPlaysNamesInAShowDoNotWake() {
        // 2026-12-04 01:08: an anime playing aloud woke Overlay, which answered the show.
        let show = ["Harris get down now", "Travis wait for me", "Davis where are you", "Paris is burning tonight"]
        for line in show {
            #expect(WakeWord.request(in: [line], wakeWord: "Jarvis", soundPlaying: true) == nil)
        }
        #expect(WakeWord.request(in: ["Travis wait for me"], wakeWord: "Jarvis") == "wait for me") // Quiet room: as before.
    }

    @Test func whileSoundPlaysThePersonCanStillWakeOverlay() {
        let phrases = ["we have to get to the village before night", "Jarvis show me again"]
        #expect(WakeWord.request(in: phrases, wakeWord: "Jarvis", soundPlaying: true) == "show me again")
        #expect(WakeWord.request(in: "Hey Jarvis next", wakeWord: "Jarvis", soundPlaying: true) == "next")
        #expect(WakeWord.request(in: "Jaris how are you", wakeWord: "Jarvis", soundPlaying: true) == "how are you")
        // Short words allow no slip at all while sound plays.
        #expect(WakeWord.request(in: "Novah next", wakeWord: "Nova", soundPlaying: true) == nil)
        #expect(WakeWord.request(in: "Nova next", wakeWord: "Nova", soundPlaying: true) == "next")
    }

    @Test func shortPhrasesAreCommands() {
        #expect(VoiceCommand.intent(for: "Next") == .next)
        #expect(VoiceCommand.intent(for: "okay, next please") == .next)
        #expect(VoiceCommand.intent(for: "I'm done") == .next)
        #expect(VoiceCommand.intent(for: "show me again") == .showAgain)
        #expect(VoiceCommand.intent(for: "Stop.") == .stop)
        #expect(VoiceCommand.intent(for: "that's wrong") == .wrongSpot)
    }

    @Test func longerSentencesAreWords() {
        #expect(VoiceCommand.intent(for: "next I want to open the settings") == .say("next I want to open the settings"))
        #expect(VoiceCommand.intent(for: "how do I make a new world") == .say("how do I make a new world"))
    }

    @Test func commandsOnlyWhereTheirButtonExists() {
        #expect(VoiceRouting.action(for: .next, in: .step) == .next)
        #expect(VoiceRouting.action(for: .next, in: .working) == .ignore)
        #expect(VoiceRouting.action(for: .showAgain, in: .question) == .ignore)
        #expect(VoiceRouting.action(for: .stop, in: .working) == .stop)
    }

    @Test func wordsGoWhereTypingWould() {
        #expect(VoiceRouting.action(for: .say("skip this"), in: .step) == .tell("skip this"))
        #expect(VoiceRouting.action(for: .say("the science one"), in: .question) == .reply("the science one"))
        #expect(VoiceRouting.action(for: .say("make a new world"), in: .asking) == .ask("make a new world"))
        #expect(VoiceRouting.action(for: .say("now add a friend"), in: .ended) == .ask("now add a friend"))
        #expect(VoiceRouting.action(for: .say(""), in: .asking) == .ignore)
    }

    @Test func howNearTheWakeWordCameIsLoggedAsANumber() {
        #expect(WakeWord.closestDistance(in: ["hey overlay next"], wakeWord: "Overlay") == 0)
        #expect(WakeWord.closestDistance(in: ["over lay"], wakeWord: "Overlay") == 0)
        #expect(WakeWord.closestDistance(in: ["overly next"], wakeWord: "Overlay") == 1)
        #expect(WakeWord.closestDistance(in: ["the battle starts", "hey overlay"], wakeWord: "Overlay") == 0)
        #expect(WakeWord.closestDistance(in: [], wakeWord: "Overlay") == nil)
        #expect(WakeWord.closestDistance(in: ["they"], wakeWord: "Overlay")! > 2)
    }

    @Test func theWakeWordIsJarvis() {
        #expect(WakeWord.word == "Jarvis")
        #expect(WakeWord.request(in: "Jarvis next", wakeWord: WakeWord.word) == "next")
        #expect(WakeWord.request(in: "Hey Jarvis, show me again", wakeWord: WakeWord.word) == "show me again")
    }

    @Test func polarisMatchingStaysStrict() {
        // 0.12.7's rules, kept for any long wake word.
        #expect(WakeWord.request(in: "hey Polaris", wakeWord: "Polaris") == "")
        // Likely mishearings still count.
        #expect(WakeWord.request(in: "Polaras next", wakeWord: "Polaris") == "next")
        #expect(WakeWord.request(in: "Pole Aris next", wakeWord: "Polaris") == "next")
        // A mention mid-sentence, and everyday words, don't wake it.
        #expect(WakeWord.request(in: "we steered by Polaris that night", wakeWord: "Polaris") == nil)
        #expect(WakeWord.request(in: "Paris is lovely", wakeWord: "Polaris") == nil)
        #expect(WakeWord.request(in: "polar bears", wakeWord: "Polaris") == nil)
    }
}
