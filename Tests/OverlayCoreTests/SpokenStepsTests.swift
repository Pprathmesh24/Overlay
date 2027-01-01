import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

/// Spoken steps (0.10.0): each step is said once, and speech stops as soon as the screen
/// moves on, so Overlay never talks about a screen the person already left.
@MainActor
@Suite struct SpokenStepsTests {
    final class FakeSpeaker: SpeechOutput {
        enum Event: Equatable { case speak(String), stop }
        var events: [Event] = []
        func speak(_ text: String) { events.append(.speak(text)) }
        func stop() { events.append(.stop) }
        var spoken: [String] { events.compactMap { if case let .speak(text) = $0 { text } else { nil } } }
    }

    private func step(_ number: Int, _ text: String, consequential: Bool = false) -> PresentedStep {
        PresentedStep(number: number, instruction: text, action: .click, targetFrame: nil, consequential: consequential, requiresManualNext: false)
    }

    @Test func eachStepIsSaidOnceAndCutsOffTheOneBefore() {
        let speaker = FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        narrator.stepShown(step(1, "Click File."))
        narrator.stepShown(step(1, "Click File.")) // Shown again: not repeated.
        narrator.stepShown(step(2, "Click Save."))
        #expect(speaker.events == [.stop, .speak("Click File."), .stop, .speak("Click Save.")])
    }

    @Test func speechStopsWhenTheScreenMovesOn() {
        let speaker = FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        narrator.stepShown(step(1, "Click File."))
        narrator.silence() // Overlay is working again, or the person pressed Stop.
        #expect(speaker.events.last == .stop)
        // The same step coming back after the pause is said again.
        narrator.stepShown(step(1, "Click File."))
        #expect(speaker.spoken == ["Click File.", "Click File."])
    }

    @Test func consequentialStepAlsoSaysTheWarning() {
        let speaker = FakeSpeaker()
        StepNarrator(speaker: speaker, isEnabled: { true }).stepShown(step(3, "Click Delete.", consequential: true))
        #expect(speaker.spoken == ["Click Delete. \(StepNarrator.consequentialWarning)"])
    }

    @Test func questionsAndTheFinalAnswerAreSaidToo() {
        let speaker = FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        narrator.questionAsked("Which project do you mean?")
        narrator.finished("All set.")
        #expect(speaker.spoken == ["Which project do you mean?", "All set."])
    }

    @Test func turnedOffSaysNothingButStillStops() {
        let speaker = FakeSpeaker()
        var enabled = true
        let narrator = StepNarrator(speaker: speaker, isEnabled: { enabled })
        narrator.stepShown(step(1, "Click File."))
        enabled = false // Switched off in Settings while a step is being said.
        narrator.stepShown(step(2, "Click Save."))
        #expect(speaker.spoken == ["Click File."])
        #expect(speaker.events.last == .stop)
    }

    @Test func sameStepPlacedAgainIsNotSaidTwice() {
        let speaker = FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        func placed(atX x: CGFloat) -> PresentedStep {
            PresentedStep(
                number: 1, instruction: "Click File.", action: .click, targetFrame: CGRect(x: x, y: 10, width: 40, height: 20),
                consequential: false, requiresManualNext: false
            )
        }
        let first = placed(atX: 10), moved = placed(atX: 300)
        narrator.stepShown(first)
        narrator.stepShown(moved) // The window moved and the box was placed again.
        #expect(speaker.spoken == ["Click File."])
    }

    @Test func keySymbolsAreSaidAsWordsAndMarkupIsDropped() {
        #expect(StepNarrator.spokenText("Press ⌘S to save.") == "Press Command S to save.")
        #expect(StepNarrator.spokenText("Press ⌘⇧N for a new folder.") == "Press Command Shift N for a new folder.")
        #expect(StepNarrator.spokenText("⌥-click the file.") == "Option click the file.")
        #expect(StepNarrator.spokenText("Press ↩ or ⎋.") == "Press Return or Escape.")
        #expect(StepNarrator.spokenText("Click **Save** in the `File` menu.") == "Click Save in the File menu.")
        #expect(StepNarrator.spokenText("Click “Create” and type 'Report'.") == "Click Create and type Report.")
        #expect(StepNarrator.spokenText("Don't close the student's window.") == "Don't close the student's window.")
    }

    @Test func menuPathsAreReadAsStepsAndArrowKeysStayKeys() {
        #expect(StepNarrator.spokenText("Choose File → Save As.") == "Choose File, then Save As.")
        #expect(StepNarrator.spokenText("Open File > Export > PDF.") == "Open File, then Export, then PDF.")
        #expect(StepNarrator.spokenText("Press ↓ twice.") == "Press Down Arrow twice.")
        #expect(StepNarrator.spokenText("Press ⌘→ to go to the end.") == "Press Command Right Arrow to go to the end.")
    }

    @Test func onlyAHeadingMarkIsDropped() {
        #expect(StepNarrator.spokenText("# Step one\nOpen issue #3 in the C# project.") == "Step one Open issue #3 in the C# project.")
    }

    // MARK: What the model writes for Overlay to say

    @Test func stepSaysTheModelsLineNotTheInstruction() {
        let speaker = FakeSpeaker()
        let narrator = StepNarrator(speaker: speaker, isEnabled: { true })
        let step = PresentedStep(
            number: 1, instruction: "Click Delete.", action: .click, targetFrame: nil, consequential: true,
            requiresManualNext: false, spoken: "Nearly there. This one really deletes the file, so check it's the right one."
        )
        narrator.stepShown(step)
        // The fixed warning is always added, whatever the model wrote.
        #expect(speaker.spoken == ["Nearly there. This one really deletes the file, so check it's the right one. \(StepNarrator.consequentialWarning)"])
        narrator.failed(spoken: nil) // A lost connection: shown, not said.
        narrator.failed(spoken: "I looked in File and Edit but couldn't find Export here.")
        #expect(speaker.spoken.last == "I looked in File and Edit but couldn't find Export here.")
    }

    @Test func answerDecodesWithAndWithoutSay() throws {
        let new = #"{"status":"step","message":"Click Save.","say":"Great, now save it.","action":"click","#
            + #""target_element_id":"e1","target_box":null,"consequential":false,"outline":null,"#
            + #""tour":[{"message":"Toolbar.","say":"Up top is the toolbar.","target_element_id":null,"target_box":null}]}"#
        let decision = try JSONDecoder().decode(GuidanceDecision.self, from: Data(new.utf8))
        #expect(decision.say == "Great, now save it.")
        #expect(decision.tour?.first?.asDecision.say == "Up top is the toolbar.")
        let old = #"{"status":"done","message":"All set.","consequential":false}"#
        #expect(try JSONDecoder().decode(GuidanceDecision.self, from: Data(old.utf8)).say == nil)
    }

    @Test func consequentialWarningDoesNotDependOnTheModel() {
        let speaker = FakeSpeaker()
        let step = PresentedStep(
            number: 2, instruction: "Click Send.", action: .click, targetFrame: nil, consequential: true,
            requiresManualNext: false, spoken: "Looks good, go ahead and hit Send."
        )
        StepNarrator(speaker: speaker, isEnabled: { true }).stepShown(step)
        #expect(speaker.spoken == ["Looks good, go ahead and hit Send. \(StepNarrator.consequentialWarning)"])
    }

    @Test func modelLineGetsTheSameSymbolCleanup() {
        let speaker = FakeSpeaker()
        let step = PresentedStep(
            number: 1, instruction: "Press ⌘S.", action: .pressKeys, targetFrame: nil, consequential: false,
            requiresManualNext: false, spoken: "Now press **⌘S** to save it."
        )
        StepNarrator(speaker: speaker, isEnabled: { true }).stepShown(step)
        #expect(speaker.spoken == ["Now press Command S to save it."])
    }

    @Test func linesAreSplitIntoSentencesForQuickerFirstAudio() {
        #expect(SpokenStepSettings.sentences("Okay, that's open now. The Save button is next to Print.") == [
            "Okay, that's open now.", "The Save button is next to Print.",
        ])
        #expect(SpokenStepSettings.sentences("Done. That's it.") == ["Done. That's it."])
        #expect(SpokenStepSettings.sentences("Click Save") == ["Click Save"])
        #expect(SpokenStepSettings.sentences("It's version 2.5 now, all good.") == ["It's version 2.5 now, all good."])
    }

    @Test func naturalAndAppleVoiceIdsAreToldApart() {
        #expect(SpokenStepSettings.naturalVoice(SpokenStepSettings.defaultVoice) == "af_heart")
        #expect(SpokenStepSettings.naturalVoice(SpokenStepSettings.fallbackVoice) == nil)
    }
}
