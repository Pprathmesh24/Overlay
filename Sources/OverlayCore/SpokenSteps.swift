import Foundation

/// Speaks text aloud on this Mac. Implemented with Apple's voices in `OverlayPlatform`.
@MainActor
public protocol SpeechOutput: AnyObject {
    func speak(_ text: String)
    /// Stops at once, mid-word if need be.
    func stop()
}

/// The settings for spoken steps, kept in user defaults.
public enum SpokenStepSettings {
    public static let enabledKey = "SpeakSteps"
    public static let voiceKey = "SpeechVoice"
    /// Natural voices (Paradee, run on this Mac) are stored as "natural:<voice>"; anything else
    /// is an Apple voice identifier.
    public static let naturalPrefix = "natural:"
    /// Picked by ear on 2026-11-25 from natural-sounding samples: Paradee's Heart (US English).
    public static let defaultVoice = naturalPrefix + "af_heart"
    /// The Apple voice used while the natural voice is downloading or can't load.
    public static let fallbackVoice = "com.apple.voice.compact.en-GB.Daniel"

    public static var chosenVoice: String {
        UserDefaults.standard.string(forKey: voiceKey) ?? defaultVoice
    }

    /// The natural voice's name for an id such as "natural:af_heart", or nil for an Apple voice.
    public static func naturalVoice(_ id: String) -> String? {
        id.hasPrefix(naturalPrefix) ? String(id.dropFirst(naturalPrefix.count)) : nil
    }

    /// Splits a line into sentences, so the first one can start playing while the rest are
    /// still being made. Short pieces stay with their neighbour, so "Okay." isn't said alone.
    public static func sentences(_ text: String) -> [String] {
        var parts: [String] = []
        var current = ""
        let characters = Array(text)
        for (index, character) in characters.enumerated() {
            current.append(character)
            // A sentence ends at . ! or ? followed by a space or the end, so "2.5" stays whole.
            let atEnd = index + 1 == characters.count || characters[index + 1].isWhitespace
            if ".!?".contains(character), atEnd, current.trimmingCharacters(in: .whitespaces).count >= 12 {
                parts.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            }
        }
        let rest = current.trimmingCharacters(in: .whitespaces)
        if !rest.isEmpty {
            if rest.count < 12, let last = parts.popLast() { parts.append(last + " " + rest) } else { parts.append(rest) }
        }
        return parts
    }

    public static var isEnabled: Bool {
        UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true
    }
}

/// Decides what Overlay says aloud: for each new step once, the question it asks, and the
/// answer when the task ends, it says the line the model wrote for Overlay to say. Anything already being said stops the moment the screen moves
/// on (a new step, Stop, or Overlay working again), so it never talks about a screen the
/// person already left. Text is spoken only, never logged.
@MainActor
public final class StepNarrator {
    /// A consequential step carries the same warning the panel shows.
    static let consequentialWarning = "Just so you know, this makes a real change, so check before you go on."

    private let speaker: SpeechOutput
    private let isEnabled: () -> Bool
    /// The step being said, so showing the same step again doesn't repeat it.
    private var current: PresentedStep?
    /// The person is talking to Overlay: a line that arrives now waits instead of playing into
    /// the open microphone, where it would be heard as their words (0.12.2).
    private var personTalking = false
    private var held: String?
    /// Each line as it starts playing, so what the microphone hears of it can be told apart.
    public var onLine: (String) -> Void = { _ in }

    public init(speaker: SpeechOutput, isEnabled: @escaping () -> Bool = { SpokenStepSettings.isEnabled }) {
        self.speaker = speaker
        self.isEnabled = isEnabled
    }

    /// Says what the model wrote for Overlay to say; an older answer without it falls back to
    /// the on-screen instruction. A consequential step always ends with the same warning.
    public func stepShown(_ step: PresentedStep) {
        // The same step placed again (its box moved with the window) isn't said twice.
        guard step.number != current?.number || step.instruction != current?.instruction else { return }
        current = step
        // The warning for a real change never depends on the model's wording.
        let line = Self.nonEmpty(step.spoken) ?? step.instruction
        say(step.consequential ? "\(line) \(Self.consequentialWarning)" : line)
    }

    public func questionAsked(_ question: String, spoken: String? = nil) {
        current = nil
        say(Self.nonEmpty(spoken) ?? question)
    }

    public func finished(_ message: String, spoken: String? = nil) {
        current = nil
        say(Self.nonEmpty(spoken) ?? message)
    }

    /// The task couldn't be done. Said only when the model wrote what to say (it tried and
    /// explains why); technical errors such as a lost connection stay on screen only.
    public func failed(spoken: String?) {
        current = nil
        guard let spoken = Self.nonEmpty(spoken) else { return speaker.stop() }
        say(spoken)
    }

    private static func nonEmpty(_ text: String?) -> String? {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        return text
    }

    /// The screen moved on, or the person stopped: say nothing more about it.
    public func silence() {
        current = nil
        held = nil
        speaker.stop()
    }

    /// The person started talking to Overlay (the wake word, or holding the shortcut): stop,
    /// and keep any new line until they're done.
    public func personStartedTalking() {
        silence()
        personTalking = true
    }

    /// The person finished. `sayHeld`: nothing they said replaced what Overlay was about to
    /// say, so it's said now; a command or new words make it stale.
    public func personDone(sayHeld: Bool) {
        personTalking = false
        defer { held = nil }
        guard sayHeld, let line = held else { return }
        play(line)
    }

    private func say(_ text: String) {
        speaker.stop()
        let text = Self.spokenText(text)
        guard isEnabled(), !text.isEmpty else { return }
        if personTalking { return held = text }
        play(text)
    }

    private func play(_ text: String) {
        speaker.speak(text)
        onLine(text)
    }

    /// Key symbols a voice would skip or read by their Unicode names, and how to say them.
    static let keyNames: [(String, String)] = [
        ("⌘", "Command"), ("⌥", "Option"), ("⇧", "Shift"), ("⌃", "Control"), ("↩", "Return"), ("⏎", "Return"),
        ("⎋", "Escape"), ("⌫", "Delete"), ("⇥", "Tab"), ("␣", "Space"), ("→", "Right Arrow"), ("←", "Left Arrow"),
        ("↑", "Up Arrow"), ("↓", "Down Arrow"),
    ]

    /// The text as it should sound: key symbols as words ("⌘S" → "Command S", "⌥-click" →
    /// "Option click"), and markdown and quote marks removed.
    public static func spokenText(_ text: String) -> String {
        // A menu path ("File → Save As", "File > Save") is read as "File, then Save As"; an
        // arrow is only a key next to a modifier or after "press", "use" or "hit".
        var spoken = text.replacingOccurrences(
            of: #"(?<![Pp]ress)(?<![Uu]se)(?<![Hh]it)\s+[→>›▸]\s+(?=\w)"#, with: ", then ", options: .regularExpression
        )
        for (symbol, name) in keyNames {
            // "⌘⇧S" → "Command Shift S"; a hyphen after a key ("⌥-click") becomes a space.
            spoken = spoken.replacingOccurrences(of: "\(symbol)-", with: " \(name) ")
            spoken = spoken.replacingOccurrences(of: symbol, with: " \(name) ")
        }
        for mark in ["**", "__", "`"] { spoken = spoken.replacingOccurrences(of: mark, with: "") }
        // Only a markdown heading's "#", so "#3" and "C#" are kept.
        spoken = spoken.replacingOccurrences(of: #"(?m)^#+\s*"#, with: "", options: .regularExpression)
        spoken = spoken.replacingOccurrences(of: #"[“”"]"#, with: "", options: .regularExpression)
        spoken = spoken.replacingOccurrences(of: "’", with: "'").replacingOccurrences(of: "‘", with: "'")
        // Quote marks go, apostrophes inside words ("don't", "student's") stay.
        spoken = spoken.replacingOccurrences(of: #"(?<!\w)'|'(?!\w)"#, with: "", options: .regularExpression)
        spoken = spoken.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        spoken = spoken.replacingOccurrences(of: #" ([.,;:!?])"#, with: "$1", options: .regularExpression)
        return spoken.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
