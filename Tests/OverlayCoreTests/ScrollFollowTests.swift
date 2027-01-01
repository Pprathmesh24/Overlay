import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

/// Keeping the box right while the person scrolls: it hides during the scroll and is
/// placed again once scrolling stops, from the content's measured movement when possible.
@Suite struct ScrollFollowTests {
    private let window = CGRect(x: 100, y: 100, width: 800, height: 600)
    private let section = CGRect(x: 300, y: 120, width: 120, height: 60)

    private func page(_ elements: [UIElementInfo]) -> ScreenSnapshot {
        ScreenSnapshot(
            appName: "Sheet", bundleID: "com.test.sheet", windowTitle: nil, windowFrame: window, elements: elements,
            image: CapturedImage(jpeg: Data(), pixelSize: CGSize(width: 1600, height: 1200), globalFrame: window), fingerprint: 0
        )
    }

    private func explain(_ message: String) -> GuidanceDecision {
        GuidanceDecision(status: .step, message: message, action: .explain)
    }

    private func scrolled(_ dy: CGFloat, precise: Bool = true, events: UInt64 = 5) -> ScrollChange {
        ScrollChange(from: ScrollState(), to: ScrollState(events: events, impreciseEvents: precise ? 0 : events, delta: CGVector(dx: 0, dy: precise ? dy : 0)))
    }

    private func words(_ labels: [(String, CGFloat)], dy: CGFloat = 0) -> [ScreenText] {
        labels.map { ScreenText(text: $0.0, frame: CGRect(x: 320, y: $0.1 + dy, width: 60, height: 14)) }
    }

    /// Rows of a sheet around the box, each label once.
    private let rows: [(String, CGFloat)] = [("Revenue", 100), ("EBIT", 180), ("Taxes", 200), ("Cash", 220), ("Debt", 240)]

    // MARK: When the scroll is over

    @Test func boxComesBackOnlyAfterScrollingHasBeenQuiet() {
        let start = ContinuousClock.now
        var watch = ScrollWatch(base: ScrollState())
        #expect(watch.update(ScrollState(), at: start) == .idle)
        var state = ScrollState(events: 3, delta: CGVector(dx: 0, dy: -30), lastAt: start)
        #expect(watch.update(state, at: start + .milliseconds(50)) == .scrolling)
        // The fingers lifted at 0 ms, but momentum keeps scrolling until 150 ms.
        state.events = 4
        state.lastAt = start + .milliseconds(150)
        #expect(watch.update(state, at: start + .milliseconds(250)) == .scrolling)
        guard case let .settled(change, _) = watch.update(state, at: start + .milliseconds(360)) else {
            Issue.record("expected the scroll to settle")
            return
        }
        #expect(change.events == 4)
        #expect(watch.update(state, at: start + .milliseconds(400)) == .idle) // Placed once.
    }

    @Test func typingStepIgnoresScrollingKeys() {
        let start = ContinuousClock.now
        var watch = ScrollWatch(base: ScrollState(), ignoresKeys: true)
        let pageDown = ScrollState(events: 1, keyEvents: 1, impreciseEvents: 1, lastAt: start)
        #expect(!watch.hasScrolled(pageDown))
        #expect(watch.update(pageDown, at: start) == .idle)
        var wheel = pageDown
        wheel.events = 2
        wheel.delta = CGVector(dx: 0, dy: -20)
        #expect(watch.update(wheel, at: start) == .scrolling)
    }

    // MARK: Finding a word again

    @Test func measuredShiftBeatsAWrongDeltaInASheetThatSnapsToRows() {
        let word = UIElementInfo(id: "o", role: TextRecognitionPolicy.ocrRole, label: "Net income", frame: CGRect(x: 320, y: 160, width: 60, height: 14))
        // The sheet moved 40 points (two whole rows) though the trackpad said 33, and another
        // "Net income" a row below now sits near where 33 would put it.
        let after = words(rows, dy: -40) + [
            ScreenText(text: "Net income", frame: CGRect(x: 320, y: 120, width: 60, height: 14)),
            ScreenText(text: "Net income", frame: CGRect(x: 320, y: 140, width: 60, height: 14)),
        ]
        var guessing = TargetTracker(target: .region(section), decision: explain("Net income is the profit."), snapshot: page([word]))
        let guess = guessing.place(after: scrolled(-33), reference: nil, words: after, window: window)
        #expect(guess.result == .ambiguous && guess.signal == .delta)
        #expect(guessing.frame(window: window, element: nil) == nil)

        var measuring = TargetTracker(target: .region(section), decision: explain("Net income is the profit."), snapshot: page([word]))
        let reference = TargetTracker.Reference(words: words(rows) + words([("Net income", 160)]), window: window)
        let placed = measuring.place(after: scrolled(-33), reference: reference, words: after, window: window)
        #expect(placed.result == .refound && placed.signal == .measured && placed.error == 0)
        #expect(measuring.frame(window: window, element: nil) == section.offsetBy(dx: 0, dy: -40))
    }

    @Test func tooFewAgreeingWordsFallBackToTheScrollDistanceOrStayHidden() {
        let word = UIElementInfo(id: "o", role: TextRecognitionPolicy.ocrRole, label: "Net income", frame: CGRect(x: 320, y: 160, width: 60, height: 14))
        let reference = TargetTracker.Reference(words: words(Array(rows.prefix(2))), window: window)
        let after = words(Array(rows.prefix(2)), dy: -30) + words([("Net income", 130)])
        var precise = TargetTracker(target: .region(section), decision: explain("Net income is the profit."), snapshot: page([word]))
        let byDelta = precise.place(after: scrolled(-30), reference: reference, words: after, window: window)
        #expect(byDelta.result == .refound && byDelta.signal == .delta)

        var wheel = TargetTracker(target: .region(section), decision: explain("Net income is the profit."), snapshot: page([word]))
        let byNothing = wheel.place(after: scrolled(0, precise: false), reference: reference, words: after, window: window)
        #expect(byNothing.result == .notFound && byNothing.signal == .none)
        #expect(wheel.scrolledAway)
    }

    @Test func secondMatchMustBeTwiceAsFarAway() {
        let predicted = CGPoint(x: 100, y: 100)
        let best = CGRect(x: 100, y: 108, width: 40, height: 14)
        #expect(ScrollFollow.pick([best, CGRect(x: 100, y: 112, width: 40, height: 14)], near: predicted, tolerance: 30) == .ambiguous)
        #expect(ScrollFollow.pick([best, CGRect(x: 100, y: 124, width: 40, height: 14)], near: predicted, tolerance: 30) == .accepted(best, error: 8))
        #expect(ScrollFollow.pick([CGRect(x: 100, y: 140, width: 40, height: 14)], near: predicted, tolerance: 30) == .notFound)
    }

    @Test func frozenHeaderElsewhereDoesntSkewTheMeasuredShift() {
        let header = (1 ... 6).map { ScreenText(text: "Header \($0)", frame: CGRect(x: 100 + CGFloat($0) * 90, y: 600, width: 60, height: 14)) }
        let shift = ScrollFollow.measuredShift(from: words(rows) + header, to: words(rows, dy: -40) + header, near: section)
        #expect(shift == CGVector(dx: 0, dy: -40))
        #expect(ScrollFollow.measuredShift(from: words(Array(rows.prefix(2))), to: words(Array(rows.prefix(2)), dy: -40), near: section) == nil)
    }

    @Test func onlyAMajorityOfNearbyWordsDecidesTheShift() {
        // A frozen column next to the box (4 words that don't move) and 5 rows that do.
        let frozen = (0 ..< 4).map { ScreenText(text: "Label \($0)", frame: CGRect(x: 240, y: 110 + CGFloat($0) * 20, width: 40, height: 14)) }
        let moving = words(rows)
        #expect(ScrollFollow.measuredShift(from: frozen + moving, to: frozen + words(rows, dy: -40), near: section) == CGVector(dx: 0, dy: -40))
        // With the frozen words in the majority, a shift of 0 must not win on 3 votes alone.
        let fewMoving = words(Array(rows.prefix(3)))
        let moreFrozen = frozen + [ScreenText(text: "Label 4", frame: CGRect(x: 240, y: 190, width: 40, height: 14))]
        let shift = ScrollFollow.measuredShift(from: moreFrozen + fewMoving, to: moreFrozen + words(Array(rows.prefix(3)), dy: -40), near: section)
        #expect(shift == nil || shift == CGVector(dx: 0, dy: 0))
        // 4 still and 5 moving: never 0.
        let mixed = ScrollFollow.measuredShift(from: frozen + moving, to: frozen + words(rows, dy: -40), near: section)
        #expect(mixed != CGVector(dx: 0, dy: 0))
    }

    @Test func wordsFarFromTheBoxAreNotUsed() {
        let far = (0 ..< 5).map { ScreenText(text: "Far \($0)", frame: CGRect(x: 800, y: 600 + CGFloat($0) * 20, width: 40, height: 14)) }
        #expect(ScrollFollow.measuredShift(from: far, to: far, near: section) == nil)
    }

    // MARK: A box placed from the screenshot

    @Test func longScrollThatLeftOnlyStillToolbarWordsKeepsTheBoxHidden() {
        // The rows near the box scrolled 600 points off screen; toolbar words near it stayed.
        let toolbar = ["Wrap", "Merge", "Format", "Insert"].enumerated().map { index, text in
            ScreenText(text: text, frame: CGRect(x: 300 + CGFloat(index) * 70, y: 104, width: 50, height: 14))
        }
        let reference = TargetTracker.Reference(words: toolbar + words(rows), window: window)
        #expect(ScrollFollow.measuredShift(from: reference.words, to: toolbar, near: section) == CGVector(dx: 0, dy: 0))
        var tracker = TargetTracker(target: .region(section), decision: explain("This area holds totals."), snapshot: page([]))
        let placed = tracker.place(after: scrolled(-600), reference: reference, words: toolbar, window: window)
        #expect(placed.result == .notFound && placed.signal == .delta)
        #expect(tracker.frame(window: window, element: nil) == nil)
    }

    @Test func screenshotEstimateMovesOnlyByAMeasuredShift() {
        var measured = TargetTracker(target: .region(section), decision: explain("This area holds totals."), snapshot: page([]))
        let reference = TargetTracker.Reference(words: words(rows), window: window)
        #expect(measured.place(after: scrolled(-33), reference: reference, words: words(rows, dy: -40), window: window).result == .moved)
        #expect(measured.frame(window: window, element: nil) == section.offsetBy(dx: 0, dy: -40))

        // A scroll distance alone isn't trusted: the sheet may snap, or have hit its end.
        var guessed = TargetTracker(target: .region(section), decision: explain("This area holds totals."), snapshot: page([]))
        #expect(guessed.place(after: scrolled(-80), reference: nil, words: [], window: window).result == .notFound)
        #expect(guessed.frame(window: window, element: nil) == nil)
        // Scrolled back to where it started: shown again.
        #expect(guessed.place(after: scrolled(1), reference: nil, words: [], window: window).result == .back)
        #expect(guessed.frame(window: window, element: nil) == section)
    }

    // MARK: A followed control

    @Test func controlIsCutToItsScrollAreaOrHiddenWhenMostlyOutOfView() {
        let area = CGRect(x: 100, y: 100, width: 800, height: 500)
        let button = CGRect(x: 300, y: 580, width: 100, height: 40) // 20 of 40 points showing.
        #expect(ScrollFollow.visiblePart(of: button, in: area) == CGRect(x: 300, y: 580, width: 100, height: 20))
        #expect(ScrollFollow.visiblePart(of: CGRect(x: 300, y: 588, width: 100, height: 40), in: area) == nil) // 30% showing.
        #expect(ScrollFollow.visiblePart(of: CGRect(x: 300, y: 700, width: 100, height: 40), in: area) == nil)
        // A tall list half out of view still shows its visible part.
        let list = CGRect(x: 120, y: 300, width: 200, height: 700)
        #expect(ScrollFollow.visiblePart(of: list, in: area) == CGRect(x: 120, y: 300, width: 200, height: 300))
    }

    @Test func menuItemOutsideTheWindowIsNotCut() {
        // Items of open menus and popovers have no clipping area (`visibleArea` is nil).
        let item = CGRect(x: 850, y: 650, width: 180, height: 22)
        #expect(ScrollFollow.visiblePart(of: item, in: nil) == item)
    }
}
