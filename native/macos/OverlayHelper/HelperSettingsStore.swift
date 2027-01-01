import Foundation
import OverlayCore
import OverlayPlatform

/// The Electron app's settings, kept in the helper's own defaults domain (its bundle identifier,
/// `com.overlay.guide.helper`). `main.swift` adds the Swift app's domain after it, so the Swift
/// app's code, which reads `UserDefaults.standard` (the voice, lowering other sound, OCR), uses
/// the helper's value first, then the Swift app's, then its default. Nothing here writes the
/// Swift app's domain.
@MainActor
enum HelperSettingsStore {
    /// The voices to pick from, as the Swift Settings lists them.
    static func voices() -> HelperSpeechVoices {
        HelperSpeechVoices(
            natural: NaturalSpeaker.voices.map { HelperSpeechVoice(id: $0.id, name: $0.name, detail: $0.detail, kind: .natural) },
            system: SystemSpeaker.englishVoices().map { HelperSpeechVoice(id: $0.id, name: $0.name, detail: $0.detail, kind: .system) }
        )
    }

    /// The values in effect (`HelperSettings.effective`).
    static func read() -> HelperSettings {
        let domains = [HelperSettings.domain, HelperSettings.swiftAppDomain].map { UserDefaults.standard.persistentDomain(forName: $0) ?? [:] }
        return HelperSettings.effective(domains: domains, voices: voices().ids)
    }

    /// Stores what was sent, in the helper's domain only, and returns the keys stored. Throws
    /// `bad_request` for a value that can't be used (nothing is stored then), and `failed` when
    /// the helper isn't running with its own bundle identifier, since its writes would land in
    /// another domain.
    static func apply(_ params: SettingsApplyParams) throws -> [String] {
        let changes = try params.changes(voices: params.voice == nil ? [] : voices().ids)
        guard Bundle.main.bundleIdentifier == HelperSettings.domain else {
            throw HelperError(.failed, "The helper has no settings domain of its own.")
        }
        for (key, value) in changes {
            UserDefaults.standard.set(value, forKey: key)
        }
        return changes.keys.sorted()
    }
}
