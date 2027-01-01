import CoreGraphics
import Foundation

/// What can be read about a screen to tell a real change (a new page, dialog or panel) from
/// the small updates busy apps make all the time. Kept in memory only; logs carry counts.
public struct ScreenState: Sendable, Equatable {
    /// The app's labeled controls, as `ScreenChange.controls` lists them; nil when unreadable.
    public var controls: Set<String>?
    /// The kinds of the app's open popup windows (`ScreenChange.popupKind`); nil when unknown.
    public var popups: [String]?
    public var title: String?
    /// Where keyboard focus went since the capture.
    public var focus: FocusChange
    public var fingerprint: Int?
    /// The words read on screen (OCR), only for apps with too few controls to judge by, such
    /// as a game drawing its own menus; nil otherwise. In memory only, never logged.
    public var words: Set<String>?

    public init(
        controls: Set<String>?, popups: [String]? = nil, title: String? = nil, focus: FocusChange = .unknown, fingerprint: Int? = nil,
        words: Set<String>? = nil
    ) {
        self.words = words
        self.controls = controls
        self.popups = popups
        self.title = title
        self.focus = focus
        self.fingerprint = fingerprint
    }

    /// The screen as captured, the baseline later states are compared with.
    public init(capture snapshot: ScreenSnapshot) {
        let controls = ScreenChange.controls(of: snapshot.elements)
        let read = snapshot.elements.filter { $0.role == TextRecognitionPolicy.ocrRole }.compactMap(\.label)
        self.init(
            controls: controls, popups: snapshot.popups, title: snapshot.windowTitle,
            focus: .unchanged, fingerprint: snapshot.fingerprint,
            words: ScreenChange.isSparse(controls) ? ScreenChange.words(of: read) : nil
        )
    }
}

/// Where keyboard focus is now, compared with the control focused at the capture. Decided
/// by the element itself first, never its label, so a button that renames itself when
/// clicked (Play to Pause) is still the same control. Electron and Chromium apps rebuild
/// their trees without the screen changing, which replaces every element; then the control
/// is matched by role, label and position instead, as `refind` does for the box.
public enum FocusChange: String, Sendable, Equatable {
    case unchanged
    /// To a control that was already on screen, such as Tab between fields.
    case movedToExisting
    /// Into a control that wasn't there, such as the first field of a dialog that opened.
    case movedToNew
    /// The control that had focus no longer exists, such as a dialog's field after it closed.
    case gone
    case unknown

    /// A control as read, to find it again after the app rebuilt its tree.
    public struct Control: Sendable, Equatable {
        public var role: String
        public var label: String?
        public var frame: CGRect

        public init(role: String, label: String?, frame: CGRect) {
            self.role = role
            self.label = label
            self.frame = frame
        }

        public init(_ element: UIElementInfo) {
            self.init(role: element.role, label: element.label, frame: element.frame)
        }
    }

    public struct Evidence: Sendable {
        /// The control focused at the capture; nil when nothing was focused then.
        public var captured: Control?
        /// Whether that element still exists; nil when nothing was focused then.
        public var capturedAlive: Bool?
        /// The control focused now, and whether it is the captured element itself.
        public var now: Control?
        public var nowIsCaptured = false
        /// Whether the element focused now was among the elements read at the capture.
        public var nowExisted = false
        /// Whether it's a control at all; clicking empty page space focuses the page itself,
        /// which says nothing.
        public var nowIsControl = false
        /// The elements read at the capture and now, and how far the window moved since.
        public var capturedElements: [Control] = []
        public var currentElements: [Control] = []
        public var windowMoved = CGPoint.zero

        public init() {}
    }

    /// A found-again control must be this close to where it was, after window movement.
    static let reach: CGFloat = 60

    public static func decide(_ evidence: Evidence) -> FocusChange {
        let moved = evidence.windowMoved
        var capturedAlive = evidence.capturedAlive
        if capturedAlive == false, let captured = evidence.captured,
           evidence.currentElements.contains(where: { isSame($0, as: captured, moved: moved) }) {
            capturedAlive = true // The tree was rebuilt; the control is still there.
        }
        if capturedAlive == false { return .gone }
        if evidence.nowIsCaptured { return .unchanged }
        if let now = evidence.now, let captured = evidence.captured, isSame(now, as: captured, moved: moved) { return .unchanged }
        if evidence.nowExisted { return .movedToExisting }
        if let now = evidence.now, evidence.capturedElements.contains(where: { isSame(now, as: $0, moved: moved) }) {
            return .movedToExisting
        }
        return evidence.nowIsControl ? .movedToNew : .unchanged
    }

    /// The same role, near where it was, and the same label when both have one: a text field
    /// can lose its placeholder once the person types, so a missing label doesn't rule it out.
    static func isSame(_ now: Control, as then: Control, moved: CGPoint) -> Bool {
        guard now.role == then.role else { return false }
        if let a = now.label, let b = then.label, a != b { return false }
        let dx = now.frame.midX - (then.frame.midX + moved.x), dy = now.frame.midY - (then.frame.midY + moved.y)
        return hypot(dx, dy) <= reach
    }
}

public enum ScreenChange {
    /// Below this share of controls in common, the screen has moved on.
    static let sameScreenSimilarity = 0.85
    /// Fewer compared controls than this on both sides is too little to judge by.
    static let minimumControls = 5
    /// With too few controls, the screen has moved on when fewer than this share of the words
    /// read on screen are the same. Lower than for controls: OCR of a moving background (a
    /// game's menu) can pick up stray words.
    static let sameWordsSimilarity = 0.5
    /// Fewer words than this on both sides is too little to judge by.
    static let minimumWords = 3

    /// The app's labeled controls, as "role|label". Text and OCR words are left out:
    /// they change constantly in chat and feed apps without the screen changing.
    public static func controls(of elements: [UIElementInfo]) -> Set<String> {
        Set(elements.compactMap { element in
            guard element.isActionable, let label = element.label, !label.isEmpty else { return nil }
            return "\(element.role)|\(label)"
        })
    }

    /// Left out of the comparison: menu bar items are the same on every screen, and the
    /// labels of rows and cells are data, which changes without the screen changing.
    static let ignoredRoles: Set<String> = ["AXMenuBarItem", "AXRow", "AXCell"]
    /// Links are compared only when too few other controls remain: in web apps they are
    /// often data, such as the sender of a chat message.
    static let linkRole = "AXLink"

    /// The window kinds that are popups: sheets, popovers, open menus and dialogs. Tooltips,
    /// floating palettes and helper windows open and close by themselves, so they don't count.
    public static func popupKind(role: String?, subrole: String?) -> String? {
        switch (role, subrole) {
        case ("AXSheet", _), ("AXPopover", _), ("AXMenu", _): role
        case ("AXWindow", "AXDialog"?), ("AXWindow", "AXSystemDialog"?): "AXWindow/\(subrole ?? "")"
        default: nil
        }
    }

    public enum Use: String, Sendable {
        /// Did the person's click or answer move the screen on?
        case general
        /// Did a typing step finish? Typing opens suggestion lists and edits titles, so only
        /// something closing counts, and the title is ignored.
        case typing
    }

    public enum Reason: String, Sendable {
        case similarity, popup, focus, title, fingerprint, words, none
    }

    public struct Verdict: Sendable, Equatable {
        public let isMajor: Bool
        public let reason: Reason
        /// Shared and total compared controls, for the log; zero when they didn't decide.
        public let shared: Int
        public let total: Int
    }

    public static func compare(_ before: ScreenState, _ after: ScreenState, use: Use = .general) -> Verdict {
        func verdict(_ major: Bool, _ reason: Reason, _ shared: Int = 0, _ total: Int = 0) -> Verdict {
            Verdict(isMajor: major, reason: major ? reason : .none, shared: shared, total: total)
        }
        if let old = before.popups, let new = after.popups, old.sorted() != new.sorted() {
            let closed = !Set(old).isSubset(of: Set(new))
            if use == .general || closed { return verdict(true, .popup) }
        }
        switch after.focus {
        case .gone: return verdict(true, .focus)
        case .movedToNew where use == .general: return verdict(true, .focus)
        default: break
        }
        if use == .general, let old = before.title.map(titleWords), let new = after.title.map(titleWords), old != new {
            return verdict(true, .title)
        }
        guard let old = before.controls, let new = after.controls else {
            if let words = wordsVerdict(before, after, use), words.isMajor { return words }
            return verdict(use == .general && fingerprintChanged(before, after), .fingerprint)
        }
        // Compared controls first; links too when that leaves too few; otherwise the fingerprint.
        for includeLinks in [false, true] {
            let lhs = compared(old, links: includeLinks), rhs = compared(new, links: includeLinks)
            guard max(lhs.count, rhs.count) >= minimumControls else { continue }
            let shared = lhs.intersection(rhs).count, total = lhs.union(rhs).count
            return verdict(Double(shared) / Double(total) < sameScreenSimilarity, .similarity, shared, total)
        }
        if let words = wordsVerdict(before, after, use), words.isMajor { return words }
        guard use == .typing else { return verdict(fingerprintChanged(before, after), .fingerprint) }
        // Typing changes the fingerprint, so a typing step compares the few controls there are,
        // such as a 3-control dialog closing back to a window with 4.
        let lhs = compared(old, links: true), rhs = compared(new, links: true)
        let shared = lhs.intersection(rhs).count, total = lhs.union(rhs).count
        return verdict(total > 0 && Double(shared) / Double(total) < sameScreenSimilarity, .similarity, shared, total)
    }

    /// Whether there are too few controls to compare, so the words on screen are read instead.
    public static func isSparse(_ controls: Set<String>?) -> Bool {
        compared(controls ?? [], links: true).count < minimumControls
    }

    /// The words of recognized text, lowercased, letters only, three letters or more.
    public static func words(of texts: [String]) -> Set<String> {
        Set(texts.flatMap { $0.lowercased().components(separatedBy: CharacterSet.letters.inverted) }.filter { $0.count >= 3 })
    }

    /// Apps that draw their own screens (game menus, canvases) give no controls to compare:
    /// most of the words on screen changing means a new screen. Not for typing, which
    /// changes words by itself.
    private static func wordsVerdict(_ before: ScreenState, _ after: ScreenState, _ use: Use) -> Verdict? {
        guard use == .general, let old = before.words, let new = after.words, max(old.count, new.count) >= minimumWords else { return nil }
        let shared = old.intersection(new).count, total = old.union(new).count
        let major = Double(shared) / Double(total) < sameWordsSimilarity
        return Verdict(isMajor: major, reason: major ? .words : .none, shared: shared, total: total)
    }

    /// Kept for callers that only have control sets.
    public static func isMajor(from before: Set<String>, to after: Set<String>) -> Bool {
        compare(ScreenState(controls: before), ScreenState(controls: after)).isMajor
    }

    private static func compared(_ controls: Set<String>, links: Bool) -> Set<String> {
        controls.filter { control in
            let role = String(control.prefix { $0 != "|" })
            return !ignoredRoles.contains(role) && (links || role != linkRole)
        }
    }

    private static func fingerprintChanged(_ before: ScreenState, _ after: ScreenState) -> Bool {
        guard let old = before.fingerprint, let new = after.fingerprint else { return false }
        return old != new
    }

    /// The title's words, ignoring numbers and punctuation: "(3) Slack" and "(4) Slack" match,
    /// and so do the marks of an edited document ("• Notes", "*Notes", "Notes — Edited").
    static func titleWords(_ title: String) -> [String] {
        var words = title.lowercased().components(separatedBy: CharacterSet.letters.inverted).filter { !$0.isEmpty }
        if words.count > 1, words.last == "edited" { words.removeLast() }
        return words
    }
}
