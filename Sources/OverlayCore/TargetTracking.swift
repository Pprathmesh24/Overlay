import CoreGraphics
import Foundation

/// Keeps a highlight on the right thing while the person moves or resizes the app's
/// window. A screenshot position is only true for the window as it was, so each
/// highlight follows something live whenever it can:
///
/// - a listed control: its live frame;
/// - an area containing a listed control: that control, keeping the same offset, so the
///   area stays right when the app rearranges itself on resize;
/// - an area named by a word read with OCR: the window while its size is unchanged, and
///   after a resize the word is read again and the area placed relative to it;
/// - anything else: the window while its size is unchanged, hidden after a resize, since
///   the app may have moved things and a wrong highlight is worse than none.
public struct TargetTracker: Sendable, Equatable {
    public enum Plan: Sendable, Equatable {
        case none
        case element(id: String)
        /// `offset` is the area relative to the anchor's top-left corner.
        case anchored(anchorID: String, offset: CGRect)
        /// `offset` is the area relative to the word's top-left corner.
        case word(text: String, offset: CGRect)
        case window
    }

    public let plan: Plan
    /// The area and the window it was measured in, for plans that follow the window.
    private var base: (region: CGRect, window: CGRect)?
    /// The window size the last re-read of the word was attempted for.
    private var rereadSize: CGSize?
    /// When the followed control stopped being readable.
    private var lostSince: ContinuousClock.Instant?
    /// The area scrolled and couldn't be placed again, so it stays hidden until it is.
    public private(set) var scrolledAway = false

    /// How long a control that can't be read is assumed to be where it was. Apps briefly
    /// rebuild their trees, but a control that stays unreadable has usually moved, such
    /// as a block dragged elsewhere, and a box left behind looks broken.
    static let lostGrace: Duration = .seconds(1)

    static let sizeTolerance: CGFloat = 1
    /// An anchor must be inside the area or this close to it.
    static let anchorReach: CGFloat = 24

    public static func == (lhs: TargetTracker, rhs: TargetTracker) -> Bool {
        lhs.plan == rhs.plan && lhs.base?.region == rhs.base?.region && lhs.base?.window == rhs.base?.window
    }

    public init(target: ResolvedTarget, decision: GuidanceDecision, snapshot: ScreenSnapshot) {
        switch target {
        case .none:
            plan = .none
        case let .element(id, frame):
            plan = .element(id: id)
            base = (frame, snapshot.windowFrame)
        case let .region(region):
            base = (region, snapshot.windowFrame)
            guard let anchor = Self.anchor(for: region, decision: decision, in: snapshot.elements) else {
                plan = .window
                return
            }
            let offset = region.offsetBy(dx: -anchor.frame.minX, dy: -anchor.frame.minY)
            plan = anchor.role == TextRecognitionPolicy.ocrRole
                ? .word(text: anchor.label ?? "", offset: offset)
                : .anchored(anchorID: anchor.id, offset: offset)
        }
    }

    /// The listed element whose live frame the highlight follows, if any.
    public var liveElementID: String? {
        switch plan {
        case let .element(id): id
        case let .anchored(anchorID, _): anchorID
        default: nil
        }
    }

    /// Where to draw the highlight now; nil hides it.
    public mutating func frame(window: CGRect?, element: CGRect?, now: ContinuousClock.Instant = .now) -> CGRect? {
        switch plan {
        case .none:
            return nil
        case .element:
            guard let element else { return whileLost(window, now: now) }
            lostSince = nil
            return element
        case let .anchored(_, offset):
            guard let element else { return whileLost(window, now: now) }
            lostSince = nil
            return offset.offsetBy(dx: element.minX, dy: element.minY)
        case .word, .window:
            return scrolledAway ? nil : withWindow(window)
        }
    }

    /// A control that can't be read is assumed to be where it was, moved with the window,
    /// for `lostGrace`; after that the highlight hides until the control is found again.
    private mutating func whileLost(_ window: CGRect?, now: ContinuousClock.Instant) -> CGRect? {
        let since = lostSince ?? now
        lostSince = since
        return now - since < Self.lostGrace ? withWindow(window) : nil
    }

    /// The measured position moved with the window; nil once the window was resized,
    /// since the app may have rearranged itself.
    private func withWindow(_ window: CGRect?) -> CGRect? {
        guard let window, let base, Self.sameSize(window.size, base.window.size) else { return nil }
        return base.region.offsetBy(dx: window.minX - base.window.minX, dy: window.minY - base.window.minY)
    }

    /// True when the window was resized since the word was last found, so it should be
    /// read again once the window stops changing.
    public func needsReread(window: CGRect?) -> Bool {
        guard case .word = plan, let window, let base, !Self.sameSize(window.size, base.window.size) else { return false }
        return rereadSize.map { !Self.sameSize($0, window.size) } ?? true
    }

    /// True when the window was resized and this area can no longer be placed: it had
    /// nothing live to follow, or its word was read again and not found. The step should
    /// then be planned again for the new layout.
    public func lostAfterResize(window: CGRect?) -> Bool {
        guard let window, let base, !Self.sameSize(window.size, base.window.size) else { return false }
        switch plan {
        case .window: return true
        case .word: return rereadSize.map { Self.sameSize($0, window.size) } ?? false
        default: return false
        }
    }

    /// Places the area relative to the word read again in `window`, choosing the match
    /// nearest to where the window's movement alone would put it.
    public mutating func reread(words: [ScreenText], window: CGRect) -> CGRect? {
        rereadSize = window.size
        guard case let .word(text, offset) = plan, let base else { return nil }
        let expected = base.region.offsetBy(dx: window.minX - base.window.minX, dy: window.minY - base.window.minY)
        let key = Self.normalized(text)
        let match = words
            .filter { !key.isEmpty && Self.normalized($0.text) == key }
            .min { Self.distance($0.frame, expected) < Self.distance($1.frame, expected) }
        guard let match else { return nil }
        let region = offset.offsetBy(dx: match.frame.minX, dy: match.frame.minY)
        self.base = (region, window)
        return region
    }

    /// The element the model named, or else a listed element the message names inside
    /// or near the area. Elements on screen elsewhere are never used.
    static func anchor(for region: CGRect, decision: GuidanceDecision, in elements: [UIElementInfo]) -> UIElementInfo? {
        let reach = region.insetBy(dx: -anchorReach, dy: -anchorReach)
        if let id = decision.targetElementID, let named = elements.first(where: { $0.id == id }),
           reach.intersects(named.frame), !(named.label ?? "").isEmpty {
            return named
        }
        let message = decision.message.lowercased()
        let candidates = elements.filter { element in
            guard let label = element.label.map(normalized), label.count >= 3, reach.intersects(element.frame) else { return false }
            return message.range(of: "\\b\(NSRegularExpression.escapedPattern(for: label))\\b", options: .regularExpression) != nil
        }
        // A live control beats a word read from the screenshot.
        return candidates.min {
            let lhsTree = $0.role != TextRecognitionPolicy.ocrRole, rhsTree = $1.role != TextRecognitionPolicy.ocrRole
            if lhsTree != rhsTree { return lhsTree }
            return distance($0.frame, region) < distance($1.frame, region)
        }
    }

    /// Letters and digits only, lowercased, so "CREATE ▾" matches "create".
    static func normalized(_ text: String) -> String {
        String(text.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0 == " " })
            .trimmingCharacters(in: .whitespaces)
    }

    static func sameSize(_ lhs: CGSize, _ rhs: CGSize) -> Bool {
        abs(lhs.width - rhs.width) <= sizeTolerance && abs(lhs.height - rhs.height) <= sizeTolerance
    }

    static func distance(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
        hypot(lhs.midX - rhs.midX, lhs.midY - rhs.midY)
    }
}

// MARK: After a scroll

extension TargetTracker {
    /// Words read on screen, with the window they were read in, to measure how far the
    /// content moved after a scroll.
    public struct Reference: Sendable, Equatable {
        public var words: [ScreenText]
        public var window: CGRect

        public init(words: [ScreenText], window: CGRect) {
            self.words = words
            self.window = window
        }
    }

    public enum ScrollResult: String, Sendable {
        /// A control followed live: nothing to place.
        case live
        case refound
        case moved
        case back
        case ambiguous
        case notFound = "notfound"
    }

    public enum ShiftSignal: String, Sendable {
        case measured, delta, none
    }

    /// Plans that need words read on screen to be placed again after a scroll.
    public var needsWordsAfterScroll: Bool {
        switch plan {
        case .word, .window: true
        default: false
        }
    }

    public var planKind: String {
        switch plan {
        case .none: "none"
        case .element, .anchored: "element"
        case .word: "word"
        case .window: "window"
        }
    }

    /// Places the area again after a scroll, from what scrolled and the words read now.
    /// The content's movement is measured from words around the area when it can be, else
    /// taken from a precise scroll distance. A word must be found near where that movement
    /// puts it, and a screenshot estimate only moves by a measured shift, or comes back
    /// when the scroll returned to where it started. Otherwise the area stays hidden.
    public mutating func place(
        after change: ScrollChange, reference: Reference?, words: [ScreenText], window: CGRect
    ) -> (result: ScrollResult, signal: ShiftSignal, error: CGFloat?) {
        guard needsWordsAfterScroll, let base else { return (.live, .none, nil) }
        let windowMove = CGVector(dx: window.minX - base.window.minX, dy: window.minY - base.window.minY)
        var move: CGVector?
        var signal = ShiftSignal.none
        if let reference, let shift = ScrollFollow.measuredShift(from: reference.words, to: words, near: base.region),
           ScrollFollow.agrees(shift, with: change) {
            // Measured in screen points, so it includes any window movement since the reference.
            move = CGVector(
                dx: reference.window.minX - base.window.minX + shift.dx, dy: reference.window.minY - base.window.minY + shift.dy
            )
            signal = .measured
        } else if change.precise, !change.keysOnly {
            move = CGVector(dx: windowMove.dx + change.delta.dx, dy: windowMove.dy + change.delta.dy)
            signal = .delta
        }
        if case let .word(text, offset) = plan, let move {
            // Where the word itself was: the area minus its offset from the word.
            let predicted = CGPoint(x: base.region.minX - offset.minX + move.dx, y: base.region.minY - offset.minY + move.dy)
            let key = Self.normalized(text)
            let candidates = words.filter { !key.isEmpty && Self.normalized($0.text) == key }.map(\.frame)
            let tolerance = ScrollFollow.tolerance(forDistance: hypot(move.dx - windowMove.dx, move.dy - windowMove.dy))
            switch ScrollFollow.pick(candidates, near: predicted, tolerance: tolerance) {
            case let .accepted(frame, error):
                settle(offset.offsetBy(dx: frame.minX, dy: frame.minY), window: window)
                return (.refound, signal, error)
            case .ambiguous:
                scrolledAway = true
                return (.ambiguous, signal, nil)
            case .notFound:
                scrolledAway = true
                return (.notFound, signal, nil)
            }
        }
        if case .window = plan, signal == .measured, let move {
            settle(base.region.offsetBy(dx: move.dx, dy: move.dy), window: window)
            return (.moved, signal, nil)
        }
        if change.precise, hypot(change.delta.dx, change.delta.dy) <= ScrollFollow.backTolerance {
            settle(base.region.offsetBy(dx: windowMove.dx, dy: windowMove.dy), window: window)
            return (.back, signal, nil)
        }
        scrolledAway = true
        return (.notFound, signal, nil)
    }

    private mutating func settle(_ region: CGRect, window: CGRect) {
        base = (region, window)
        rereadSize = nil
        scrolledAway = false
    }
}
