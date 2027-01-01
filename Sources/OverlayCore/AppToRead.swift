/// Which app a capture reads: the one in front, never Overlay itself (`OverlayProcesses`).
///
/// The Swift app's panel never takes focus, so when Overlay is in front there is nothing to
/// read. The Electron app's panel might, so the helper also remembers the last app in front
/// that wasn't Overlay (`FrontmostHistory`) and reads that one instead.
public enum AppToRead {
    /// `previous` is nil in the Swift app, which keeps its rule: Overlay in front, nothing to read.
    public static func choose(frontmost: Int32?, previous: Int32?, overlay: Set<Int32>) -> Int32? {
        guard let frontmost else { return nil }
        return overlay.contains(frontmost) ? previous : frontmost
    }
}

/// The last app in front that wasn't Overlay itself, from the system's notices of which app
/// became active and which quit. Process ids only.
public struct FrontmostHistory: Sendable, Equatable {
    public let overlay: Set<Int32>
    public private(set) var previous: Int32?

    public init(overlay: Set<Int32>) {
        self.overlay = overlay
    }

    public mutating func activated(_ pid: Int32) {
        if !overlay.contains(pid) { previous = pid }
    }

    /// An app that quit can't be read.
    public mutating func terminated(_ pid: Int32) {
        if previous == pid { previous = nil }
    }
}
