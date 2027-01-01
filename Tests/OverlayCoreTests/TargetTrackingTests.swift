import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

@Suite struct TargetTrackingTests {
    private let window = CGRect(x: 100, y: 100, width: 800, height: 600)

    private func page(_ elements: [UIElementInfo]) -> ScreenSnapshot {
        ScreenSnapshot(
            appName: "CAD", bundleID: "com.test.cad", windowTitle: nil, windowFrame: window, elements: elements,
            image: CapturedImage(jpeg: Data(), pixelSize: CGSize(width: 1600, height: 1200), globalFrame: window), fingerprint: 0
        )
    }

    private func explain(_ message: String, id: String? = nil) -> GuidanceDecision {
        GuidanceDecision(status: .step, message: message, action: .explain, targetElementID: id)
    }

    private let section = CGRect(x: 300, y: 120, width: 120, height: 60)

    @Test func controlFollowsItsLiveFrame() {
        var tracker = TargetTracker(target: .element(id: "b", frame: section), decision: explain("Save"), snapshot: page([]))
        #expect(tracker.liveElementID == "b")
        let live = CGRect(x: 500, y: 400, width: 90, height: 30)
        #expect(tracker.frame(window: window, element: live) == live)
        // The app is rebuilding its tree, so the control can't be read for a moment:
        // it stays where it was measured, moved with the window.
        #expect(tracker.frame(window: window.offsetBy(dx: 10, dy: 0), element: nil) == section.offsetBy(dx: 10, dy: 0))
        // After a resize the old position may be wrong, so nothing is shown until it can be read.
        #expect(tracker.frame(window: CGRect(x: 100, y: 100, width: 700, height: 600), element: nil) == nil)
        #expect(tracker.frame(window: nil, element: nil) == nil)
    }

    @Test func controlThatStaysUnreadableHidesInsteadOfStayingBehind() {
        // A dragged block in a web app is rebuilt somewhere else and can't be read any more.
        for target in [ResolvedTarget.element(id: "b", frame: section), .region(section)] {
            let anchor = UIElementInfo(id: "b", role: "AXButton", label: "fill", frame: section.insetBy(dx: 10, dy: 10))
            var tracker = TargetTracker(target: target, decision: explain("Drag fill"), snapshot: page([anchor]))
            let start = ContinuousClock.now
            #expect(tracker.frame(window: window, element: nil, now: start) != nil)
            #expect(tracker.frame(window: window, element: nil, now: start + .milliseconds(900)) != nil)
            #expect(tracker.frame(window: window, element: nil, now: start + .milliseconds(1100)) == nil)
            // Found again (the refind succeeded): shown at once, and the wait starts over.
            #expect(tracker.frame(window: window, element: anchor.frame, now: start + .seconds(2)) != nil)
            #expect(tracker.frame(window: window, element: nil, now: start + .milliseconds(2500)) != nil)
        }
    }

    @Test func areaFollowsTheControlInsideItWhenTheAppRearranges() {
        let title = UIElementInfo(id: "t", role: "AXMenuButton", label: "MODIFY", frame: CGRect(x: 330, y: 160, width: 60, height: 16))
        var tracker = TargetTracker(target: .region(section), decision: explain("MODIFY changes shapes."), snapshot: page([title]))
        #expect(tracker.liveElementID == "t")
        // A resize moved the section 200 points left, independently of the window.
        let moved = title.frame.offsetBy(dx: -200, dy: 0)
        #expect(tracker.frame(window: window.insetBy(dx: 50, dy: 0), element: moved) == section.offsetBy(dx: -200, dy: 0))
    }

    @Test func areaWithNothingToFollowMovesWithTheWindowAndHidesAfterAResize() {
        var tracker = TargetTracker(target: .region(section), decision: explain("This area holds tools."), snapshot: page([]))
        #expect(tracker.plan == .window)
        #expect(tracker.frame(window: window.offsetBy(dx: 40, dy: 25), element: nil) == section.offsetBy(dx: 40, dy: 25))
        #expect(tracker.frame(window: CGRect(x: 100, y: 100, width: 700, height: 600), element: nil) == nil)
        #expect(tracker.frame(window: nil, element: nil) == nil) // Window closed or app in the background.
    }

    @Test func areaNamedByAWordIsFoundAgainAfterAResize() {
        let word = UIElementInfo(id: "o", role: TextRecognitionPolicy.ocrRole, label: "CONFIGURE ▾", frame: CGRect(x: 320, y: 160, width: 70, height: 14))
        var tracker = TargetTracker(target: .region(section), decision: explain("CONFIGURE sets up parameters."), snapshot: page([word]))
        #expect(tracker.plan == .word(text: "CONFIGURE ▾", offset: CGRect(x: -20, y: -40, width: 120, height: 60)))
        let resized = CGRect(x: 100, y: 100, width: 600, height: 600)
        #expect(tracker.frame(window: resized, element: nil) == nil)
        #expect(tracker.needsReread(window: resized))
        let words = [
            ScreenText(text: "configure", frame: CGRect(x: 900, y: 900, width: 70, height: 14)), // Far away: not this one.
            ScreenText(text: "CONFIGURE", frame: CGRect(x: 220, y: 160, width: 70, height: 14)),
        ]
        #expect(tracker.reread(words: words, window: resized) == CGRect(x: 200, y: 120, width: 120, height: 60))
        #expect(!tracker.needsReread(window: resized))
        // Afterwards it moves with the window again.
        #expect(tracker.frame(window: resized.offsetBy(dx: 10, dy: 0), element: nil) == CGRect(x: 210, y: 120, width: 120, height: 60))
    }

    @Test func wordThatCantBeFoundStaysHiddenAndIsntReadAgainForTheSameSize() {
        let word = UIElementInfo(id: "o", role: TextRecognitionPolicy.ocrRole, label: "INSPECT", frame: CGRect(x: 320, y: 160, width: 60, height: 14))
        var tracker = TargetTracker(target: .region(section), decision: explain("INSPECT measures."), snapshot: page([word]))
        let resized = CGRect(x: 100, y: 100, width: 500, height: 600)
        #expect(tracker.reread(words: [], window: resized) == nil)
        #expect(!tracker.needsReread(window: resized))
        #expect(tracker.needsReread(window: CGRect(x: 100, y: 100, width: 450, height: 600)))
    }

    @Test func knowsWhenAResizeLeftAnAreaWithNowhereToGo() {
        let resized = CGRect(x: 100, y: 100, width: 600, height: 600)
        let plain = TargetTracker(target: .region(section), decision: explain("This area holds tools."), snapshot: page([]))
        #expect(!plain.lostAfterResize(window: window.offsetBy(dx: 30, dy: 0))) // Moved, not resized.
        #expect(plain.lostAfterResize(window: resized))
        let word = UIElementInfo(id: "o", role: TextRecognitionPolicy.ocrRole, label: "INSPECT", frame: CGRect(x: 320, y: 160, width: 60, height: 14))
        var named = TargetTracker(target: .region(section), decision: explain("INSPECT measures."), snapshot: page([word]))
        #expect(!named.lostAfterResize(window: resized)) // Not read again yet.
        _ = named.reread(words: [], window: resized)
        #expect(named.lostAfterResize(window: resized)) // Read again, not found.
        let control = TargetTracker(target: .element(id: "b", frame: section), decision: explain("Save"), snapshot: page([]))
        #expect(!control.lostAfterResize(window: resized)) // Followed live instead.
    }

    @Test func anchorsElsewhereOnScreenAreNeverUsed() {
        let farTitle = UIElementInfo(id: "f", role: "AXButton", label: "MODIFY", frame: CGRect(x: 800, y: 600, width: 60, height: 16))
        let tracker = TargetTracker(target: .region(section), decision: explain("MODIFY changes shapes.", id: "f"), snapshot: page([farTitle]))
        #expect(tracker.plan == .window)
    }
}
