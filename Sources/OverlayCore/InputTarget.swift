/// Which app a person's click, scroll or key press went to, as a global input monitor sees it.
///
/// The monitor's copy of an event names the watching process as its target, never the app the
/// event went to (measured on macOS 26 for clicks, scrolls and keys), so the window the event
/// went to decides: the app that owns it. A key press carries no window and goes to the app in
/// front. Overlay's panel is a non-activating panel, so keys typed there count for the app in
/// front; that is harmless, since a step only moves on when that app's screen changes.
public enum InputTarget {
    public static func pid(
        windowNumber: Int,
        isKey: Bool,
        windowOwner: (Int) -> Int32?,
        frontmost: () -> Int32?
    ) -> Int32? {
        if windowNumber > 0, let owner = windowOwner(windowNumber) { return owner }
        return isKey ? frontmost() : nil
    }
}

/// The apps owning windows seen so far. A window keeps its owner for life, and scroll events
/// arrive 60 to 120 times a second, so each window is looked up once.
public struct WindowOwners: Sendable {
    public static let capacity = 256
    private var known: [Int: Int32] = [:]

    public init() {}

    public func owner(of window: Int) -> Int32? { known[window] }

    /// Starts over when full: window numbers only grow, so old ones are rarely seen again.
    public mutating func remember(_ owner: Int32, of window: Int) {
        if known.count >= Self.capacity { known.removeAll() }
        known[window] = owner
    }
}
