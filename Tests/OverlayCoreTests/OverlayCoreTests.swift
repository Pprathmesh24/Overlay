import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

func snapshot(fingerprint: Int = 1, elements: [UIElementInfo]? = nil, popups: [String]? = nil) -> ScreenSnapshot {
    ScreenSnapshot(
        appName: "TestApp", bundleID: "com.test", windowTitle: "Main",
        windowFrame: CGRect(x: 100, y: 100, width: 800, height: 600),
        elements: elements ?? [UIElementInfo(id: "e1", role: "AXButton", label: "Save", frame: CGRect(x: 110, y: 120, width: 80, height: 30))],
        image: CapturedImage(jpeg: Data([1]), pixelSize: CGSize(width: 1600, height: 1200), globalFrame: CGRect(x: 100, y: 100, width: 800, height: 600)),
        fingerprint: fingerprint, popups: popups
    )
}

@Suite struct TargetResolverTests {
    @Test func captureSkipsAMirroredDisplayWithTheSameFrame() {
        let frame = CGRect(x: 0, y: 0, width: 3440, height: 1440)
        let displays = [
            ScreenGeometry.DisplayInfo(id: 1, frame: frame, mirrorsDisplay: 2),
            ScreenGeometry.DisplayInfo(id: 2, frame: frame, mirrorsDisplay: 0),
            ScreenGeometry.DisplayInfo(id: 3, frame: CGRect(x: 3440, y: 0, width: 1920, height: 1080), mirrorsDisplay: 0),
        ]
        #expect(ScreenGeometry.captureDisplay(containing: CGPoint(x: 1000, y: 500), in: displays)?.id == 2)
        #expect(ScreenGeometry.captureDisplay(containing: CGPoint(x: 4000, y: 500), in: displays)?.id == 3)
        #expect(ScreenGeometry.captureDisplay(containing: CGPoint(x: -10, y: 500), in: displays) == nil)
    }

    @Test func wordsOnAButtonAreBoxedAsTheWholeButton() {
        let button = UIElementInfo(id: "b", role: "AXButton", label: "Open Folder", frame: CGRect(x: 300, y: 300, width: 260, height: 40))
        let wordsFrame = CGRect(x: 400, y: 311, width: 76, height: 17)
        let words = UIElementInfo(id: "w", role: "AXStaticText", label: "Open Folder", frame: wordsFrame, containerID: "b")
        let row = UIElementInfo(id: "r", role: "AXRow", label: nil, frame: CGRect(x: 0, y: 290, width: 3000, height: 60))
        let decision = GuidanceDecision(status: .step, message: "Click Open Folder", action: .click, targetElementID: "w")
        let resolved = TargetResolver.resolveWithSource(decision, in: snapshot(elements: [row, button, words]))
        #expect(resolved.target == .element(id: "b", frame: button.frame))
        // Words in a large row stay the words: the row is a region, not their button.
        let inRow = UIElementInfo(id: "w", role: "AXStaticText", label: "Open Folder", frame: wordsFrame, containerID: "r")
        let alone = TargetResolver.resolveWithSource(decision, in: snapshot(elements: [row, inRow]))
        #expect(alone.target == .element(id: "w", frame: wordsFrame))
    }

    @Test func controlThatOnlyLiesUnderTheWordsIsNotTheirButton() {
        // PictoBlox: the Connect menu's "Serial" sits over a tab of the page behind the menu.
        let tabBehind = UIElementInfo(id: "tab", role: "AXRadioButton", label: "Sounds", frame: CGRect(x: 316, y: 179, width: 109, height: 36))
        let serial = UIElementInfo(id: "s", role: "AXStaticText", label: "Serial", frame: CGRect(x: 357, y: 181, width: 34, height: 15))
        let decision = GuidanceDecision(status: .step, message: "Click Serial", action: .click, targetElementID: "s")
        let resolved = TargetResolver.resolveWithSource(decision, in: snapshot(elements: [tabBehind, serial]))
        #expect(resolved.target != .element(id: "tab", frame: tabBehind.frame))
    }

    @Test func aiImageIsNeverEnlargedBeyondTheDisplayAndStaysWithinModelLimits() {
        // A small dialog on a standard (1x) monitor: kept at 1x, not doubled.
        #expect(ScreenGeometry.aiImageScale(for: CGSize(width: 880, height: 448), native: 1) == 1)
        // The same dialog on a Retina (2x) screen: full sharpness.
        #expect(ScreenGeometry.aiImageScale(for: CGSize(width: 880, height: 448), native: 2) == 2)
        // A full ultrawide window: shrunk to the 2576-pixel long edge.
        #expect(abs(ScreenGeometry.aiImageScale(for: CGSize(width: 3440, height: 1440), native: 1) - 2576.0 / 3440) < 0.0001)
        // A full Retina laptop window: limited by the megapixel cap.
        let laptop = ScreenGeometry.aiImageScale(for: CGSize(width: 1512, height: 982), native: 2)
        #expect(1512 * laptop * 982 * laptop <= ScreenGeometry.maxImagePixels + 1)
    }

    @Test func rejectedSpotFallsBackToTheModelsBoxThenToNoHighlight() throws {
        // The model's box is near the button, but the anchor drags it onto the label.
        let label = UIElementInfo(id: "w", role: "OCRText", label: "Downloads", frame: CGRect(x: 120, y: 130, width: 60, height: 20))
        let decision = GuidanceDecision(
            status: .step, message: "Click New Folder", action: .click, targetElementID: "w",
            targetBox: TargetBox(x: 200, y: 200, width: 160, height: 60)
        )
        let page = snapshot(elements: [label])
        let first = TargetResolver.resolve(decision, in: page, avoiding: [])
        #expect(first.source == .anchored)
        let second = TargetResolver.resolve(decision, in: page, avoiding: [try #require(first.target.frame)])
        #expect(second.source == .screenshot)
        #expect(second.target.frame == CGRect(x: 200, y: 200, width: 80, height: 30))
        let third = TargetResolver.resolve(decision, in: page, avoiding: [try #require(first.target.frame), try #require(second.target.frame)])
        #expect(third.target == .none)
        #expect(third.source == .rejected)
    }

    @Test func prefersElementOverBox() {
        let decision = GuidanceDecision(status: .step, message: "", action: .click, targetElementID: "e1", targetBox: TargetBox(x: 0, y: 0, width: 5, height: 5))
        #expect(TargetResolver.resolve(decision, in: snapshot()) == .element(id: "e1", frame: CGRect(x: 110, y: 120, width: 80, height: 30)))
    }

    @Test func convertsBoxPixelsToGlobalPoints() {
        let decision = GuidanceDecision(status: .step, message: "", action: .click, targetBox: TargetBox(x: 200, y: 100, width: 40, height: 20))
        #expect(TargetResolver.resolve(decision, in: snapshot()) == .region(CGRect(x: 200, y: 150, width: 20, height: 10)))
    }

    @Test func rejectsInventedIdAndOffImageBox() {
        let unknown = GuidanceDecision(status: .step, message: "", action: .click, targetElementID: "e999")
        let offImage = GuidanceDecision(status: .step, message: "", action: .click, targetBox: TargetBox(x: 5000, y: 5000, width: 10, height: 10))
        #expect(TargetResolver.resolve(unknown, in: snapshot()) == .none)
        #expect(TargetResolver.resolve(offImage, in: snapshot()) == .none)
    }
}

@Suite struct TextRecognitionTests {
    private func button(_ id: String, _ label: String?, _ frame: CGRect = .zero) -> UIElementInfo {
        UIElementInfo(id: id, role: "AXButton", label: label, frame: frame)
    }

    @Test func autoRunsOnlyForPoorTrees() {
        let rich = (0 ..< 50).map { button("e\($0)", "Button \($0)") }
        let unlabeled = (0 ..< 50).map { button("e\($0)", $0 < 25 ? "B" : nil) }
        #expect(!TextRecognitionPolicy.shouldRun(.auto, treeElements: rich))
        #expect(TextRecognitionPolicy.shouldRun(.auto, treeElements: Array(rich.prefix(14))))
        #expect(TextRecognitionPolicy.shouldRun(.auto, treeElements: unlabeled))
        #expect(!TextRecognitionPolicy.shouldRun(.off, treeElements: []))
        #expect(TextRecognitionPolicy.shouldRun(.always, treeElements: rich))
    }

    @Test func mergeDropsDuplicatesButKeepsNamesForUnlabeledControls() {
        let tree = [
            button("e0", "Save", CGRect(x: 0, y: 0, width: 100, height: 30)),
            button("e1", nil, CGRect(x: 0, y: 50, width: 100, height: 30)),
        ]
        let text = [
            ScreenText(text: "Save", frame: CGRect(x: 10, y: 5, width: 40, height: 20)),
            ScreenText(text: "MODIFY", frame: CGRect(x: 10, y: 55, width: 60, height: 20)),
        ]
        let merged = TextRecognitionPolicy.merge(tree: tree, text: text)
        #expect(merged.count == 3)
        #expect(merged.last == UIElementInfo(id: "t0", role: "OCRText", label: "MODIFY", frame: CGRect(x: 10, y: 55, width: 60, height: 20)))
    }

    // Image pixels are 2x global points, offset by (100, 100).
    private let image = CapturedImage(jpeg: Data([1]), pixelSize: CGSize(width: 1600, height: 1200), globalFrame: CGRect(x: 100, y: 100, width: 800, height: 600))

    private func resolve(_ decision: GuidanceDecision, _ elements: [UIElementInfo]) -> (target: ResolvedTarget, source: TargetResolver.Source) {
        let snap = ScreenSnapshot(appName: "A", bundleID: "b", windowTitle: nil, windowFrame: image.globalFrame,
                                  elements: elements, image: image, fingerprint: 0)
        return TargetResolver.resolveWithSource(decision, in: snap)
    }

    private func word(_ id: String, _ label: String, _ frame: CGRect) -> UIElementInfo {
        UIElementInfo(id: id, role: "OCRText", label: label, frame: frame)
    }

    @Test func wordSizedBoxSnapsToTheNamedWordNotItsNeighbor() {
        let create = word("t0", "CREATE", CGRect(x: 105, y: 102, width: 50, height: 14))
        let modify = word("t1", "MODIFY", CGRect(x: 190, y: 102, width: 50, height: 14))
        let decision = GuidanceDecision(status: .step, message: "Click Modify.", action: .click,
                                        targetBox: TargetBox(x: 170, y: 0, width: 130, height: 40))
        let resolved = resolve(decision, [create, modify])
        #expect(resolved.source == .snapped)
        #expect(resolved.target == .region(modify.frame))
    }

    @Test func misplacedGroupBoxMovesDownToContainItsLabel() {
        // Like the CONFIGURE screenshot: the estimate sits above the toolbar group.
        let label = word("t0", "CONFIGURE", CGRect(x: 300, y: 180, width: 70, height: 12))
        let decision = GuidanceDecision(status: .step, message: "CONFIGURE makes versions of a design.", action: .explain,
                                        targetBox: TargetBox(x: 380, y: 20, width: 200, height: 100))
        let resolved = resolve(decision, [label])
        #expect(resolved.source == .snapped)
        #expect(resolved.target == .region(CGRect(x: 290, y: 146, width: 100, height: 50)))
    }

    @Test func anchoredAreaKeepsTheWholeGroupNotJustTheWord() {
        // Like the CONSTRUCT screenshot, which highlighted only the word.
        let label = word("t0", "CONSTRUCT", CGRect(x: 500, y: 180, width: 80, height: 12))
        let decision = GuidanceDecision(status: .step, message: "CONSTRUCT makes helper geometry.", action: .explain,
                                        targetElementID: "t0", targetBox: TargetBox(x: 760, y: 40, width: 240, height: 160))
        let resolved = resolve(decision, [label])
        #expect(resolved.source == .anchored)
        #expect(resolved.target == .region(CGRect(x: 480, y: 120, width: 120, height: 80)))
    }

    @Test func oneIconSectionIsWidenedToItsTitleNotShrunkToIt() {
        // Like CONSTRUCT: one icon above a title wider than the icon.
        let label = word("t0", "CONSTRUCT", CGRect(x: 500, y: 180, width: 80, height: 12))
        let decision = GuidanceDecision(status: .step, message: "CONSTRUCT makes helper geometry.", action: .explain,
                                        targetElementID: "t0", targetBox: TargetBox(x: 840, y: 120, width: 80, height: 160))
        let resolved = resolve(decision, [label])
        #expect(resolved.source == .anchored)
        #expect(resolved.target == .region(CGRect(x: 496, y: 160, width: 88, height: 80)))
    }

    @Test func aPanelIsNotDraggedOntoAWindowTitleOutsideIt() throws {
        // 2026-12-01, Antigravity on the 3440×1440 ultrawide: Claude boxed the left chat panel
        // correctly but named the window title, above and to the right of it, as its anchor.
        let ultrawide = CapturedImage(jpeg: Data([1]), pixelSize: CGSize(width: 2576, height: 1078),
                                      globalFrame: CGRect(x: 0, y: 0, width: 3440, height: 1440))
        let title = UIElementInfo(id: "e14", role: "AXStaticText", label: "Overlay — Overlay-builder (2)",
                                  frame: CGRect(x: 1583, y: 17, width: 290, height: 25))
        let snap = ScreenSnapshot(appName: "Antigravity", bundleID: "com.google.antigravity-ide", windowTitle: nil,
                                  windowFrame: ultrawide.globalFrame, elements: [title], image: ultrawide, fingerprint: 0)
        let panel = TargetBox(x: 56, y: 44, width: 1236, height: 980)
        let decision = GuidanceDecision(status: .step, message: "Two chat panels sit side by side.", action: .explain,
                                        targetElementID: "e14", targetBox: panel)
        let resolved = TargetResolver.resolveWithSource(decision, in: snap)
        #expect(resolved.source == .screenshot)
        #expect(resolved.target == .region(try #require(TargetResolver.globalRect(for: panel, in: ultrawide))))
    }

    @Test func aPanelWhoseTitleIsOnItsEdgeIsStillCorrected() {
        // The title only partly inside the estimate: the box moves to hold all of it.
        let title = word("t0", "Inspector", CGRect(x: 320, y: 292, width: 80, height: 14))
        let decision = GuidanceDecision(status: .step, message: "The Inspector shows details.", action: .explain,
                                        targetElementID: "t0", targetBox: TargetBox(x: 400, y: 400, width: 800, height: 600))
        let resolved = resolve(decision, [title])
        #expect(resolved.source == .anchored)
        #expect(resolved.target == .region(CGRect(x: 300, y: 288, width: 400, height: 300)))
    }

    @Test func farFromItsAnchorTheEstimateIsDropped() {
        let anchor = word("t0", "INSERT", CGRect(x: 700, y: 600, width: 40, height: 12))
        let decision = GuidanceDecision(status: .step, message: "INSERT adds files.", action: .explain,
                                        targetElementID: "t0", targetBox: TargetBox(x: 0, y: 0, width: 100, height: 60))
        #expect(resolve(decision, [anchor]).target == .region(anchor.frame))
    }

    @Test func strayClosingQuoteIsRemoved() {
        let decision = GuidanceDecision(status: .step, message: "a plane in the middle of a shape.\"", action: .explain)
        #expect(decision.tidied().message == "a plane in the middle of a shape.")
        let quoted = GuidanceDecision(status: .step, message: "Click \"Save\"", action: .click)
        #expect(quoted.tidied().message == "Click \"Save\"")
    }

    @Test func ocrTargetIsTrackedAsARegion() {
        let word = UIElementInfo(id: "t0", role: "OCRText", label: "CREATE", frame: CGRect(x: 120, y: 130, width: 50, height: 14))
        let decision = GuidanceDecision(status: .step, message: "Click Create.", action: .click, targetElementID: "t0")
        let resolved = TargetResolver.resolveWithSource(decision, in: snapshot(elements: [word]))
        #expect(resolved.source == .ocr)
        #expect(resolved.target == .region(word.frame))
    }

    @Test func boxWithoutMatchingTextStaysAnEstimate() {
        let decision = GuidanceDecision(status: .step, message: "Click the gear icon.", action: .click, targetBox: TargetBox(x: 200, y: 100, width: 40, height: 20))
        #expect(TargetResolver.resolveWithSource(decision, in: snapshot()).source == .screenshot)
    }
}

@Suite struct GeometryTests {
    @Test func convertsSecondaryScreenAboveAndBelowPrimary() {
        let below = CGRect(x: 0, y: -1080, width: 1920, height: 1080)
        #expect(ScreenGeometry.topLeftFrame(ofAppKitFrame: below, primaryScreenHeight: 1000) == CGRect(x: 0, y: 1000, width: 1920, height: 1080))
        let above = CGRect(x: 0, y: 1000, width: 1920, height: 1080)
        #expect(ScreenGeometry.topLeftFrame(ofAppKitFrame: above, primaryScreenHeight: 1000) == CGRect(x: 0, y: -1080, width: 1920, height: 1080))
    }

    @Test func calloutNeverCoversTargetAndStaysOnScreen() {
        let bounds = CGRect(x: 0, y: 0, width: 1440, height: 900)
        let size = CGSize(width: 300, height: 90)
        for target in [
            CGRect(x: 10, y: 10, width: 40, height: 20), CGRect(x: 1390, y: 10, width: 40, height: 20),
            CGRect(x: 10, y: 870, width: 40, height: 20), CGRect(x: 1390, y: 870, width: 40, height: 20),
            CGRect(x: 700, y: 400, width: 80, height: 30),
        ] {
            let frame = CalloutLayout.place(target: target, calloutSize: size, bounds: bounds).frame
            #expect(bounds.contains(frame))
            #expect(!frame.intersects(target))
        }
    }
}

@Suite struct PolicyAndPromptTests {
    @Test func builtInBlocksCannotBeRemovedAndMatchIgnoresCase() {
        let policy = AppPolicy(additionalBlocked: ["com.acme.Secret"])
        #expect(policy.isBlocked(bundleID: "COM.APPLE.KEYCHAINACCESS"))
        #expect(policy.isBlocked(bundleID: "com.acme.secret"))
        #expect(!policy.isBlocked(bundleID: "com.tinyspeck.slackmacgap"))
    }
}
