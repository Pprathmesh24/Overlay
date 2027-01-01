import CoreGraphics
import Foundation

/// Running totals of the person's scrolling in the guided app, kept by the input monitor.
/// Compared with a baseline to see what scrolled since. Only counts, times and summed
/// distances are kept, never what was on screen.
public struct ScrollState: Sendable, Equatable {
    /// Scroll-wheel and trackpad events, momentum included, plus scrolling keys.
    public var events: UInt64 = 0
    /// Page Up, Page Down, Home and End.
    public var keyEvents: UInt64 = 0
    /// Events without a known distance: mouse wheels that scroll by lines, and keys.
    public var impreciseEvents: UInt64 = 0
    /// Summed distance of the precise events, in points: content moves by this much.
    public var delta = CGVector.zero
    public var lastAt: ContinuousClock.Instant?

    public init(
        events: UInt64 = 0, keyEvents: UInt64 = 0, impreciseEvents: UInt64 = 0, delta: CGVector = .zero,
        lastAt: ContinuousClock.Instant? = nil
    ) {
        self.events = events
        self.keyEvents = keyEvents
        self.impreciseEvents = impreciseEvents
        self.delta = delta
        self.lastAt = lastAt
    }
}

/// What scrolled between two `ScrollState`s.
public struct ScrollChange: Sendable, Equatable {
    public var events: UInt64
    /// Only scrolling keys, no wheel or trackpad.
    public var keysOnly: Bool
    /// Every event had a known distance, so `delta` is how far the content moved.
    public var precise: Bool
    public var delta: CGVector

    public init(from base: ScrollState, to now: ScrollState) {
        events = now.events &- base.events
        keysOnly = events > 0 && now.keyEvents &- base.keyEvents == events
        precise = now.impreciseEvents == base.impreciseEvents
        delta = CGVector(dx: now.delta.dx - base.delta.dx, dy: now.delta.dy - base.delta.dy)
    }

    public var distance: CGFloat { hypot(delta.dx, delta.dy) }
}

/// Follows the person's scrolling for one shown step: the box hides while they scroll and
/// is placed again once nothing has scrolled for `settleQuiet`, so trackpad momentum,
/// which keeps scrolling after the fingers lift, doesn't bring it back mid-glide.
public struct ScrollWatch: Sendable {
    public enum Phase: Equatable {
        case idle
        case scrolling
        /// Scrolling stopped; place the box again. `ms` is how long the scroll took.
        case settled(ScrollChange, ms: Int)
    }

    static let settleQuiet: Duration = .milliseconds(200)

    /// What the step's position was measured against: the scroll totals at the capture,
    /// and moved forward each time the box is placed again.
    public private(set) var base: ScrollState
    /// Events since `base` already handled, so each scroll is placed once.
    private var handled: UInt64 = 0
    private var startedAt: ContinuousClock.Instant?
    /// A typing step ignores scrolling keys: Page Down in a text area moves the text, and
    /// the box follows the field itself.
    let ignoresKeys: Bool

    public init(base: ScrollState, ignoresKeys: Bool = false) {
        self.base = base
        self.ignoresKeys = ignoresKeys
    }

    /// True when something scrolled since the capture that hasn't been placed again yet.
    public func hasScrolled(_ now: ScrollState) -> Bool {
        let change = ScrollChange(from: base, to: now)
        return change.events > handled && !(ignoresKeys && change.keysOnly)
    }

    public mutating func update(_ now: ScrollState, at time: ContinuousClock.Instant = .now) -> Phase {
        let change = ScrollChange(from: base, to: now)
        guard change.events > handled else { return .idle }
        if ignoresKeys, change.keysOnly {
            handled = change.events
            return .idle
        }
        let started = startedAt ?? time
        startedAt = started
        if let last = now.lastAt, time - last < Self.settleQuiet { return .scrolling }
        handled = change.events
        startedAt = nil
        let elapsed = (time - started).components
        return .settled(change, ms: Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000))
    }

    /// The box was placed again for the screen as it is now: later scrolls count from here.
    public mutating func rebase(_ now: ScrollState) {
        base = now
        handled = 0
    }
}

public enum ScrollFollow {
    /// Words that must agree on the content's movement before it is trusted.
    static let minimumAgreeing = 3
    /// How far apart two words' movements may be and still agree.
    static let agreement: CGFloat = 4
    /// How many words nearest the box are used: a frozen header row or a sidebar elsewhere
    /// doesn't move with the content, so only the box's neighborhood counts.
    static let neighborhood = 9
    /// Only words that were this close to the box (centre to centre) are used. After a long
    /// scroll the content words near the box have left the screen, and the words still there
    /// are toolbars and sidebars that didn't move, which would say "no movement".
    static let neighborhoodRadius: CGFloat = 250

    /// How far the content around `area` moved, measured from words read before and after
    /// the scroll that occur exactly once in both and were near the box. Nil unless at least
    /// three, and more than half of the words used, agree.
    public static func measuredShift(from before: [ScreenText], to after: [ScreenText], near area: CGRect) -> CGVector? {
        let old = unique(before), new = unique(after)
        let pairs = old.compactMap { key, frame in new[key].map { (from: frame, to: $0) } }
            .filter { TargetTracker.distance($0.from, area) <= neighborhoodRadius }
            .sorted { TargetTracker.distance($0.from, area) < TargetTracker.distance($1.from, area) }
            .prefix(neighborhood)
        guard pairs.count >= minimumAgreeing else { return nil }
        let moves = pairs.map { CGVector(dx: $0.to.minX - $0.from.minX, dy: $0.to.minY - $0.from.minY) }
        let shift = CGVector(dx: median(moves.map(\.dx)), dy: median(moves.map(\.dy)))
        let agreeing = moves.filter { hypot($0.dx - shift.dx, $0.dy - shift.dy) <= agreement }.count
        return agreeing >= max(minimumAgreeing, moves.count / 2 + 1) ? shift : nil
    }

    /// A precise scroll longer than this must be matched by the measured movement.
    static let crossCheckDistance: CGFloat = 40

    /// False when a precise scroll went much further than the measured movement: the words
    /// that matched were ones that didn't scroll. Compared by size only.
    public static func agrees(_ shift: CGVector, with change: ScrollChange) -> Bool {
        guard change.precise, !change.keysOnly, change.distance > crossCheckDistance else { return true }
        return hypot(shift.dx, shift.dy) >= 0.25 * change.distance
    }

    /// How far from its predicted place a found word may be: a little room for apps that
    /// snap to whole rows, growing with the scroll distance.
    public static func tolerance(forDistance distance: CGFloat) -> CGFloat {
        24 + 0.05 * distance
    }

    public enum Pick: Equatable {
        case accepted(CGRect, error: CGFloat)
        /// Two candidates nearly as close: spreadsheets repeat words and numbers, so
        /// guessing between them would point at the wrong cell.
        case ambiguous
        case notFound
    }

    /// The candidate nearest `predicted`, if it is within `tolerance` and the next nearest
    /// is at least twice as far away (or outside the tolerance).
    public static func pick(_ candidates: [CGRect], near predicted: CGPoint, tolerance: CGFloat) -> Pick {
        func distance(_ frame: CGRect) -> CGFloat { hypot(frame.minX - predicted.x, frame.minY - predicted.y) }
        let sorted = candidates.sorted { distance($0) < distance($1) }
        guard let best = sorted.first, distance(best) <= tolerance else { return .notFound }
        if sorted.count > 1 {
            let second = distance(sorted[1])
            if second <= tolerance, second < 2 * distance(best) { return .ambiguous }
        }
        return .accepted(best, error: distance(best))
    }

    /// Below both of these, a box cut by the edge of its scroll area is hidden.
    static let minimumVisibleShare: CGFloat = 0.5
    static let minimumVisibleSize = CGSize(width: 40, height: 20)

    /// The part of `frame` inside the visible `area`, or nil when too little of it shows.
    /// A nil area means the element isn't clipped, such as a menu item.
    public static func visiblePart(of frame: CGRect, in area: CGRect?) -> CGRect? {
        guard let area else { return frame }
        let visible = frame.intersection(area)
        guard !visible.isNull, visible.width > 0, visible.height > 0 else { return nil }
        let share = (visible.width * visible.height) / max(frame.width * frame.height, 1)
        let bigEnough = visible.width >= minimumVisibleSize.width && visible.height >= minimumVisibleSize.height
        return share >= minimumVisibleShare || bigEnough ? visible : nil
    }

    /// Below this, a precise scroll that came back counts as back where it started.
    static let backTolerance: CGFloat = 2

    private static func unique(_ words: [ScreenText]) -> [String: CGRect] {
        var seen: [String: CGRect] = [:], repeated: Set<String> = []
        for word in words {
            let key = TargetTracker.normalized(word.text)
            guard key.count >= 2 else { continue }
            if seen[key] != nil { repeated.insert(key) } else { seen[key] = word.frame }
        }
        return seen.filter { !repeated.contains($0.key) }
    }

    private static func median(_ values: [CGFloat]) -> CGFloat {
        let sorted = values.sorted()
        let middle = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
    }
}
