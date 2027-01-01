import Foundation

/// Apps Overlay must never read or send to the AI service.
public struct AppPolicy: Sendable {
    public static let defaultBlocked: Set<String> = [
        "com.apple.keychainaccess", "com.apple.Passwords",
        "com.1password.1password", "com.agilebits.onepassword7",
        "com.bitwarden.desktop", "com.lastpass.LastPass", "com.dashlane.dashlanephonefinal",
    ]

    private let blocked: Set<String>

    /// `additionalBlocked` adds to the built-in list; it can never remove from it.
    public init(additionalBlocked: [String] = []) {
        blocked = Set((Self.defaultBlocked.union(additionalBlocked)).map { $0.lowercased() })
    }

    public func isBlocked(bundleID: String) -> Bool {
        blocked.contains(bundleID.lowercased())
    }
}
