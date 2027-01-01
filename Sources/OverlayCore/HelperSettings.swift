import Foundation

/// The settings the Electron app shows and sends to the helper (`native/PROTOCOL.md` →
/// Settings). The helper keeps them in its own defaults domain, which comes before the Swift
/// app's, and never writes the Swift app's: trying the Electron app never changes the Swift app.
public struct HelperSettings: Codable, Sendable, Equatable {
    /// The helper's own domain: its bundle identifier, so `UserDefaults.standard` writes here.
    public static let domain = "com.overlay.guide.helper"
    /// The Swift app's domain, read only.
    public static let swiftAppDomain = "com.overlay.guide"

    /// A `speech.voices` id.
    public var voice: String
    public var lowerSound: Bool
    public var ocrMode: OCRMode

    public init(voice: String, lowerSound: Bool, ocrMode: OCRMode) {
        self.voice = voice
        self.lowerSound = lowerSound
        self.ocrMode = ocrMode
    }

    public static let defaults = HelperSettings(voice: SpokenStepSettings.defaultVoice, lowerSound: true, ocrMode: .default)

    /// The values in effect. `domains` in order of priority: the helper's, then the Swift app's.
    /// Each setting comes from the first domain holding a valid value for it, else the default.
    /// A voice no longer on this Mac isn't valid, so the voice is always one `speech.voices`
    /// lists (the Swift Settings shows such a voice as "Default").
    public static func effective(domains: [[String: Any]], voices: Set<String>) -> HelperSettings {
        func first<Value>(_ key: String, _ valid: (Any) -> Value?) -> Value? {
            for domain in domains {
                if let stored = domain[key], let value = valid(stored) { return value }
            }
            return nil
        }
        return HelperSettings(
            voice: first(SpokenStepSettings.voiceKey) { ($0 as? String).flatMap { voices.contains($0) ? $0 : nil } }
                ?? defaults.voice,
            lowerSound: first(MediaDucking.enabledKey) { $0 as? Bool } ?? defaults.lowerSound,
            ocrMode: first(OCRMode.defaultsKey) { ($0 as? String).flatMap(OCRMode.init(rawValue:)) } ?? defaults.ocrMode
        )
    }
}

extension OCRMode: Codable {}

/// `settings.apply`: any subset of the `settings.read` fields.
public struct SettingsApplyParams: Decodable, Sendable, Equatable {
    public var voice: String?
    public var lowerSound: Bool?
    public var ocrMode: String?

    public init(voice: String? = nil, lowerSound: Bool? = nil, ocrMode: String? = nil) {
        self.voice = voice
        self.lowerSound = lowerSound
        self.ocrMode = ocrMode
    }

    /// What to store, by the keys the Swift app's code reads, once every value is checked.
    /// Throws `bad_request` naming the field, never quoting its value; nothing is stored then.
    public func changes(voices: Set<String>) throws -> [String: Any] {
        var changes: [String: Any] = [:]
        if let voice {
            guard voices.contains(voice) else { throw HelperError(.badRequest, "params.voice is not a voice on this Mac.") }
            changes[SpokenStepSettings.voiceKey] = voice
        }
        if let lowerSound { changes[MediaDucking.enabledKey] = lowerSound }
        if let ocrMode {
            guard let mode = OCRMode(rawValue: ocrMode) else {
                throw HelperError(.badRequest, "params.ocrMode must be off, auto or always.")
            }
            changes[OCRMode.defaultsKey] = mode.rawValue
        }
        return changes
    }
}

/// One voice for the picker, from `NaturalSpeaker.voices` or `SystemSpeaker.englishVoices()`.
public struct HelperSpeechVoice: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable { case natural, system }

    public let id: String
    public let name: String
    public let detail: String
    public let kind: Kind

    public init(id: String, name: String, detail: String, kind: Kind) {
        self.id = id
        self.name = name
        self.detail = detail
        self.kind = kind
    }
}

/// `speech.voices`: natural voices first, then the Mac's English voices, as the Swift Settings
/// lists them.
public struct HelperSpeechVoices: Codable, Sendable, Equatable {
    public let voices: [HelperSpeechVoice]

    public init(natural: [HelperSpeechVoice], system: [HelperSpeechVoice]) {
        voices = natural + system
    }

    public var ids: Set<String> { Set(voices.map(\.id)) }
}

public struct PreviewParams: Decodable, Sendable {
    public let voice: String
}
