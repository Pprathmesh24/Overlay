import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

/// Telling a real change of screen from the small updates busy apps
/// make. A change counts when the compared controls are under 85% alike, a popup window opens
/// or closes, focus moves into a new control or its control disappears, or the window title's
/// words change; too few controls fall back to links, then the fingerprint. An app updating by
/// itself, or the pointer hovering, must never count.
enum Fixture {
    /// Chrome's menu bar as the Accessibility tree lists it: present on every page.
    static let chromeMenuBar = ["Apple", "Chrome", "File", "Edit", "View", "History", "Bookmarks", "Profiles", "Tab", "Window", "Help"]
        .map { "AXMenuBarItem|\($0)" }

    /// A busy page in a Chromium browser: tabs, toolbar, bookmarks bar and page controls.
    static func largePage(_ count: Int = 100) -> Set<String> {
        Set((1 ... count).map { "AXButton|Control \($0)" } + chromeMenuBar)
    }

    /// A small in-page dialog, such as "Connect to a serial port".
    static let smallDialog: Set<String> = ["AXButton|Cancel", "AXButton|Connect", "AXCheckBox|Remember", "AXPopUpButton|Port", "AXTextField|Baud rate"]

    static func elements(_ controls: Set<String>, liveFrame: CGRect) -> [UIElementInfo] {
        controls.sorted().enumerated().map { index, control in
            let parts = control.split(separator: "|", maxSplits: 1).map(String.init)
            return UIElementInfo(
                id: index == 0 ? "e1" : "p\(index)", role: parts[0], label: parts[1],
                frame: index == 0 ? liveFrame : CGRect(x: 120 + index, y: 400, width: 40, height: 20)
            )
        }
    }

    static func state(
        _ controls: Set<String>?, popups: [String]? = [], title: String? = "Main", focus: FocusChange = .unchanged, fingerprint: Int = 1
    ) -> ScreenState {
        ScreenState(controls: controls, popups: popups, title: title, focus: focus, fingerprint: fingerprint)
    }
}

// MARK: The comparison

@Suite struct ScreenChangeTests {
    private func change(_ before: ScreenState, _ after: ScreenState, use: ScreenChange.Use = .general) -> ScreenChange.Verdict {
        ScreenChange.compare(before, after, use: use)
    }

    @Test func smallInPageDialogCountsByFocusNotBySize() {
        let page = Fixture.largePage()
        let opened = Fixture.state(page.union(Fixture.smallDialog), focus: .movedToNew, fingerprint: 2)
        #expect(change(Fixture.state(page), opened) == .init(isMajor: true, reason: .focus, shared: 0, total: 0))
        // Without focus evidence (a homemade dropdown that doesn't take focus), size alone can't tell.
        #expect(!change(Fixture.state(page), Fixture.state(page.union(Fixture.smallDialog), fingerprint: 2)).isMajor)
    }

    @Test func dialogWindowOpeningAndClosingCountsAsPopup() {
        let page = Fixture.state(Fixture.largePage())
        let bubble = Fixture.state(Fixture.largePage(), popups: ["AXWindow/AXDialog"])
        #expect(change(page, bubble).reason == .popup)
        #expect(change(bubble, page).reason == .popup)
    }

    @Test func menuBarItemsAreLeftOut() {
        // 20 page controls and a 5-control dialog: 20/25 = 0.80, whether or not the menu bar is there.
        let page = Set((1 ... 20).map { "AXButton|Control \($0)" }).union(Fixture.chromeMenuBar)
        let verdict = change(Fixture.state(page), Fixture.state(page.union(Fixture.smallDialog)))
        #expect(verdict == .init(isMajor: true, reason: .similarity, shared: 20, total: 25))
    }

    @Test func pagesWithTheSameRepeatedLabelsDifferByTitle() {
        let shared = Set(["AXLink|Home", "AXLink|Invoices", "AXLink|Customers", "AXButton|Open", "AXButton|Delete", "AXSearchField|Search"] + Fixture.chromeMenuBar)
        let verdict = change(Fixture.state(shared, title: "Invoices – Acme"), Fixture.state(shared, title: "Customers – Acme"))
        #expect(verdict.reason == .title)
    }

    @Test func dialogClosingCountsWhenItsFocusedControlIsGone() {
        let page = Fixture.largePage()
        let verdict = change(Fixture.state(page.union(Fixture.smallDialog)), Fixture.state(page, focus: .gone), use: .typing)
        #expect(verdict.reason == .focus)
    }

    @Test func screenWithTooFewControlsIsDecidedByTheFingerprint() {
        let canvas: Set<String> = ["AXButton|Sketch"]
        #expect(change(Fixture.state(canvas.union(Fixture.chromeMenuBar)), Fixture.state(canvas.union(Fixture.chromeMenuBar), fingerprint: 2)).reason == .fingerprint)
        #expect(!change(Fixture.state([]), Fixture.state([])).isMajor)
    }

    // Must keep working.

    @Test func incomingChatMessageIsNotAChange() {
        let chat = Set((1 ... 60).map { "AXButton|Control \($0)" } + ["AXButton|Add reaction"] + Fixture.chromeMenuBar)
        #expect(!change(Fixture.state(chat), Fixture.state(chat.union(["AXLink|Jamie Rivera"]), fingerprint: 2)).isMajor)
    }

    @Test func hoverButtonsAreNotAChange() {
        let chat = Fixture.largePage(60)
        let hover: Set<String> = ["AXButton|Add reaction", "AXButton|Reply in thread", "AXButton|Share message", "AXButton|More actions"]
        #expect(!change(Fixture.state(chat), Fixture.state(chat.union(hover), fingerprint: 2)).isMajor)
    }

    @Test func liveCountersInLabelsAndTitlesAreNotAChange() {
        let page = Fixture.largePage(60)
        let before = Fixture.state(page.union(["AXButton|Inbox 3"]), title: "(3) Inbox – Mail")
        let after = Fixture.state(page.union(["AXButton|Inbox 4"]), title: "(4) Inbox – Mail", fingerprint: 2)
        #expect(!change(before, after).isMajor)
    }

    @Test func linkHeavyPageWithFewButtonsComparesLinks() {
        // A documentation page: 3 buttons, 30 links. A live update adds a link after a click.
        let page = Set((1 ... 30).map { "AXLink|Article \($0)" } + ["AXButton|Search", "AXButton|Menu", "AXButton|Theme"] + Fixture.chromeMenuBar)
        let verdict = change(Fixture.state(page), Fixture.state(page.union(["AXLink|Article 31"]), fingerprint: 2))
        // Links were compared (33 of 34 shared), not the fingerprint, which changed.
        #expect(verdict == .init(isMajor: false, reason: .none, shared: 33, total: 34))
    }

    @Test func tableRefreshingAfterAClickIsNotAChange() {
        // Sorting or paging a list: every row, cell and link changes; the buttons stay.
        let buttons = (1 ... 12).map { "AXButton|Action \($0)" } + Fixture.chromeMenuBar
        let page1 = Set(buttons + (1 ... 20).flatMap { ["AXRow|Invoice \($0)", "AXCell|Acme \($0)", "AXLink|INV-\($0)"] })
        let page2 = Set(buttons + (21 ... 40).flatMap { ["AXRow|Invoice \($0)", "AXCell|Acme \($0)", "AXLink|INV-\($0)"] })
        #expect(!change(Fixture.state(page1), Fixture.state(page2, fingerprint: 2)).isMajor)
    }

    @Test func buttonRenamingItselfIsNotAChange() {
        // Play becomes Pause: the same element, so focus is unchanged, and one label of 60 swaps.
        var evidence = FocusChange.Evidence()
        evidence.captured = .init(role: "AXButton", label: "Play", frame: CGRect(x: 10, y: 10, width: 40, height: 20))
        (evidence.capturedAlive, evidence.nowIsCaptured, evidence.nowIsControl) = (true, true, true)
        evidence.now = .init(role: "AXButton", label: "Pause", frame: CGRect(x: 10, y: 10, width: 40, height: 20))
        #expect(FocusChange.decide(evidence) == .unchanged)
        let page = Fixture.largePage(60)
        let after = Fixture.state(page.subtracting(["AXButton|Control 1"]).union(["AXButton|Pause"]), fingerprint: 2)
        #expect(!change(Fixture.state(page), after).isMajor)
    }

    private func focus(
        alive: Bool?, isCaptured: Bool = false, existed: Bool = false, isControl: Bool = false
    ) -> FocusChange {
        var evidence = FocusChange.Evidence()
        (evidence.capturedAlive, evidence.nowIsCaptured, evidence.nowExisted, evidence.nowIsControl) = (alive, isCaptured, existed, isControl)
        return FocusChange.decide(evidence)
    }

    @Test func focusIsDecidedByTheElementNotItsLabel() {
        #expect(focus(alive: false) == .gone)
        #expect(focus(alive: true, existed: true, isControl: true) == .movedToExisting)
        #expect(focus(alive: true, isControl: true) == .movedToNew)
        // A click on empty page space focuses the page itself, which says nothing.
        #expect(focus(alive: true) == .unchanged)
        #expect(focus(alive: nil) == .unchanged)
    }

    // Electron and Chromium apps rebuild their trees without the screen changing: every
    // element is replaced, so the captured focus reads as destroyed and every control as new.

    /// The message field and two other controls, as read at the capture and after a rebuild.
    private func rebuilt(windowMoved: CGPoint = .zero) -> FocusChange.Evidence {
        let field = FocusChange.Control(role: "AXTextArea", label: "Message #general", frame: CGRect(x: 300, y: 700, width: 600, height: 40))
        let search = FocusChange.Control(role: "AXTextField", label: "Search", frame: CGRect(x: 400, y: 20, width: 300, height: 24))
        let send = FocusChange.Control(role: "AXButton", label: "Send", frame: CGRect(x: 910, y: 705, width: 30, height: 30))
        let moved = { (control: FocusChange.Control) in
            var control = control
            control.frame = control.frame.offsetBy(dx: windowMoved.x, dy: windowMoved.y)
            return control
        }
        var evidence = FocusChange.Evidence()
        evidence.captured = field
        evidence.capturedAlive = false
        evidence.capturedElements = [field, search, send]
        evidence.currentElements = [field, search, send].map(moved)
        evidence.windowMoved = windowMoved
        evidence.nowIsControl = true
        return evidence
    }

    @Test func treeRebuiltWhileTypingInTheSameFieldIsNotAChange() {
        var evidence = rebuilt(windowMoved: CGPoint(x: 30, y: 0))
        // Typing removed the placeholder, so the field may have lost its label.
        evidence.now = .init(role: "AXTextArea", label: nil, frame: CGRect(x: 330, y: 700, width: 600, height: 40))
        evidence.currentElements[0].label = nil
        #expect(FocusChange.decide(evidence) == .unchanged)
        let typing = Fixture.state(Fixture.largePage(30), focus: FocusChange.decide(evidence), fingerprint: 2)
        #expect(!change(Fixture.state(Fixture.largePage(30)), typing, use: .typing).isMajor)
    }

    @Test func treeRebuiltThenAClickIntoAnExistingFieldIsNotAChange() {
        var evidence = rebuilt()
        evidence.now = .init(role: "AXTextField", label: "Search", frame: CGRect(x: 400, y: 20, width: 300, height: 24))
        #expect(FocusChange.decide(evidence) == .movedToExisting)
        let clicked = Fixture.state(Fixture.largePage(30), focus: FocusChange.decide(evidence), fingerprint: 2)
        #expect(!change(Fixture.state(Fixture.largePage(30)), clicked).isMajor)
    }

    @Test func dialogClosingAfterARebuildIsStillAChange() {
        // The focused field was in a dialog; after Return the dialog is gone from the new tree.
        var evidence = rebuilt()
        evidence.captured = .init(role: "AXTextField", label: "Channel name", frame: CGRect(x: 500, y: 300, width: 200, height: 24))
        evidence.capturedElements.append(evidence.captured!)
        evidence.now = .init(role: "AXTextArea", label: "Message #general", frame: CGRect(x: 300, y: 700, width: 600, height: 40))
        #expect(FocusChange.decide(evidence) == .gone)
        let closed = Fixture.state(Fixture.largePage(30), focus: .gone, fingerprint: 2)
        #expect(change(Fixture.state(Fixture.largePage(30)), closed, use: .typing).reason == .focus)
    }

    @Test func aDifferentControlAtTheSamePlaceIsNotTheSame() {
        var evidence = rebuilt()
        evidence.capturedElements = []
        evidence.now = .init(role: "AXTextArea", label: "Reply in thread", frame: CGRect(x: 300, y: 700, width: 600, height: 40))
        #expect(FocusChange.decide(evidence) == .movedToNew)
    }

    @Test func documentEditedMarksInTheTitleAreNotAChange() {
        for edited in ["Notes — Edited", "• Notes", "*Notes", "Notes*"] {
            #expect(!change(Fixture.state(Fixture.largePage(30), title: "Notes"), Fixture.state(Fixture.largePage(30), title: edited)).isMajor)
            #expect(!change(Fixture.state(Fixture.largePage(30), title: edited), Fixture.state(Fixture.largePage(30), title: "Notes")).isMajor)
        }
        // A document literally named "Edited" is still a different page from "Notes".
        #expect(change(Fixture.state(Fixture.largePage(30), title: "Notes"), Fixture.state(Fixture.largePage(30), title: "Edited")).reason == .title)
    }

    @Test func tabBetweenExistingFieldsIsNotAChange() {
        let form = Fixture.largePage(30)
        #expect(!change(Fixture.state(form), Fixture.state(form, focus: .movedToExisting, fingerprint: 2)).isMajor)
    }

    @Test func onlyDialogsSheetsPopoversAndMenusArePopups() {
        #expect(ScreenChange.popupKind(role: "AXSheet", subrole: nil) == "AXSheet")
        #expect(ScreenChange.popupKind(role: "AXPopover", subrole: nil) == "AXPopover")
        #expect(ScreenChange.popupKind(role: "AXMenu", subrole: nil) == "AXMenu")
        #expect(ScreenChange.popupKind(role: "AXWindow", subrole: "AXDialog") == "AXWindow/AXDialog")
        #expect(ScreenChange.popupKind(role: "AXWindow", subrole: "AXSystemDialog") == "AXWindow/AXSystemDialog")
        // Tooltips, floating palettes, helper windows and other documents come and go by themselves.
        for (role, subrole) in [("AXHelpTag", nil), ("AXWindow", "AXFloatingWindow"), ("AXWindow", "AXSystemFloatingWindow"),
                                ("AXWindow", "AXStandardWindow"), ("AXWindow", "AXUnknown"), ("AXWindow", nil)] as [(String, String?)] {
            #expect(ScreenChange.popupKind(role: role, subrole: subrole) == nil)
        }
    }

    @Test func typingIgnoresTitlesAndSuggestionsOpening() {
        let field = Fixture.largePage(30)
        // Apps copy the first line into the title, or add "Edited".
        #expect(!change(Fixture.state(field, title: "Untitled"), Fixture.state(field, title: "Shopping list — Edited"), use: .typing).isMajor)
        // Search-as-you-type opens a suggestions menu.
        #expect(!change(Fixture.state(field), Fixture.state(field, popups: ["AXMenu"]), use: .typing).isMajor)
        // The same menu closing does count.
        #expect(change(Fixture.state(field, popups: ["AXMenu"]), Fixture.state(field), use: .typing).reason == .popup)
        // Typing never uses the fingerprint, which changes as results update.
        #expect(!change(Fixture.state([]), Fixture.state([], fingerprint: 2), use: .typing).isMajor)
    }
}
