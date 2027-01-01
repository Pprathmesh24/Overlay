import AppKit
import os
import OverlayCore

/// Watches the person's input in other apps, never in Overlay itself, so using
/// Overlay's own panel never looks like activity in the app being guided.
///
/// It keeps only a count of clicks and key presses, where the latest mouse press was, and
/// running totals of scrolling over the guided window, in memory. It never records which
/// keys were pressed; a key only counts as scrolling by its key code (Page Up, Page Down,
/// Home, End). A global monitor only observes: it can't block, delay or change input.
public final class InputMonitor: Sendable {
    private struct State {
        var lastClick: UserClick?
        var inputCount: UInt64 = 0
        var scroll = ScrollState()
        /// Only scrolls over this area count: the guided window, in global top-left points.
        var watchArea: CGRect?
        /// Only scrolls aimed at this app count, so Page Down in another app doesn't.
        var watchPID: pid_t?
        var owners = WindowOwners()
    }

    /// Page Up, Page Down, Home and End (also fn with the arrow keys).
    private static let scrollKeys: Set<UInt16> = [116, 121, 115, 119]

    private let state = OSAllocatedUnfairLock(initialState: State())
    @MainActor private var token: Any?
    /// Processes whose input never counts: Overlay's own, when it runs as more than one
    /// process (the Electron app's panel is another process than the helper watching).
    private let ignoring: Set<pid_t>

    public init(ignoring: Set<pid_t> = []) {
        self.ignoring = ignoring
    }

    public var lastClick: UserClick? { state.withLock { $0.lastClick } }
    public var inputCount: UInt64 { state.withLock { $0.inputCount } }
    public var scrollState: ScrollState { state.withLock { $0.scroll } }

    /// Sets the window whose scrolling counts; nil counts scrolling anywhere.
    public func watch(_ area: CGRect?) {
        state.withLock { $0.watchArea = area }
    }

    /// Sets the app whose scrolling counts; nil counts any app.
    public func watchApp(_ pid: pid_t?) {
        state.withLock { $0.watchPID = pid }
    }

    /// The app an event went to: the owner of its window, or for a key press the app in front
    /// (`InputTarget`; the event's own target field names this process).
    private static func targetPID(_ event: NSEvent, _ state: OSAllocatedUnfairLock<State>) -> pid_t? {
        InputTarget.pid(
            windowNumber: event.windowNumber,
            isKey: event.type == .keyDown,
            windowOwner: { window in
                if let known = state.withLock({ $0.owners.owner(of: window) }) { return known }
                guard let owner = windowOwner(window) else { return nil }
                state.withLock { $0.owners.remember(owner, of: window) }
                return owner
            },
            frontmost: { NSWorkspace.shared.frontmostApplication?.processIdentifier }
        )
    }

    private static func windowOwner(_ window: Int) -> pid_t? {
        guard let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window)) as? [[String: Any]],
              let owner = info.first?[kCGWindowOwnerPID as String] as? NSNumber else { return nil }
        return owner.int32Value
    }

    @MainActor
    public func start() {
        guard token == nil else { return }
        let state = state, ignoring = ignoring
        // Scroll events arrive 60 to 120 times a second, so the handler only adds up.
        token = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { event in
            let now = ContinuousClock.now
            let pid = Self.targetPID(event, state)
            // Using Overlay's own panel is never activity in the app being guided.
            if !ignoring.isEmpty, let pid, ignoring.contains(pid) { return }
            if event.type == .scrollWheel {
                Self.addScroll(event, pid: pid, at: now, to: state)
                return // Scrolling isn't acting on the app, so it isn't counted as input.
            }
            if event.type == .keyDown, Self.scrollKeys.contains(event.keyCode) {
                state.withLock {
                    if let watched = $0.watchPID, pid != watched { return }
                    $0.scroll.events += 1
                    $0.scroll.keyEvents += 1
                    $0.scroll.impreciseEvents += 1
                    $0.scroll.lastAt = now
                }
            }
            let isClick = event.type != .keyDown
            // CGEvent locations are global points with a top-left origin, the same space
            // as Accessibility frames.
            let location = isClick ? event.cgEvent?.location : nil
            state.withLock {
                $0.inputCount += 1
                if let location { $0.lastClick = UserClick(location: location, number: ($0.lastClick?.number ?? 0) + 1) }
            }
        }
    }

    /// Adds one scroll event over the watched window. Precise events (trackpads, Magic
    /// Mouse) carry how far the content moves in points; others only count.
    private static func addScroll(
        _ event: NSEvent, pid: pid_t?, at now: ContinuousClock.Instant, to state: OSAllocatedUnfairLock<State>
    ) {
        let dx = event.scrollingDeltaX, dy = event.scrollingDeltaY
        guard dx != 0 || dy != 0 else { return } // Fingers resting on the trackpad.
        // CGEvent locations are global points with a top-left origin, the same space as
        // Accessibility frames, on every display.
        let location = event.cgEvent?.location
        let precise = event.hasPreciseScrollingDeltas
        state.withLock {
            if let area = $0.watchArea, let location, !area.contains(location) { return }
            if let watched = $0.watchPID, let pid, pid != watched { return }
            $0.scroll.events += 1
            if precise {
                $0.scroll.delta.dx += dx
                $0.scroll.delta.dy += dy
            } else {
                $0.scroll.impreciseEvents += 1
            }
            $0.scroll.lastAt = now
        }
    }
}
