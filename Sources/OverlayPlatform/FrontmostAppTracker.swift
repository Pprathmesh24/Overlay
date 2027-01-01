import AppKit
import os
import OverlayCore

/// Remembers the last app in front that isn't Overlay itself, so the helper can still read it
/// when the Electron app comes in front (`AppToRead`). Keeps process ids only. The Swift app
/// doesn't use it.
public final class FrontmostAppTracker: Sendable {
    private let history: OSAllocatedUnfairLock<FrontmostHistory>
    @MainActor private var observers: [any NSObjectProtocol] = []

    public init(overlayPIDs: Set<pid_t>) {
        history = OSAllocatedUnfairLock(initialState: FrontmostHistory(overlay: overlayPIDs))
    }

    /// The last app in front that wasn't Overlay, unless it has quit since.
    public var previous: pid_t? { history.withLock { $0.previous } }

    @MainActor
    public func start() {
        guard observers.isEmpty else { return }
        let history = history
        if let front = NSWorkspace.shared.frontmostApplication?.processIdentifier {
            history.withLock { $0.activated(front) }
        }
        let center = NSWorkspace.shared.notificationCenter
        observers = [
            center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { notification in
                guard let activated = Self.pid(of: notification) else { return }
                history.withLock { $0.activated(activated) }
            },
            center.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { notification in
                guard let terminated = Self.pid(of: notification) else { return }
                history.withLock { $0.terminated(terminated) }
            },
        ]
    }

    private nonisolated static func pid(of notification: Notification) -> pid_t? {
        (notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.processIdentifier
    }
}
