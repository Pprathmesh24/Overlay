import Foundation

/// Talking to Overlay (0.12.0): hold ⌃⌥Space, or say the wake word. What's heard is turned
/// into a command or passed on as words. Recognition runs on this Mac; nothing heard is
/// stored or logged.
public enum WakeWord {
    public static let enabledKey = "ListenForWakeWord"
    /// One word for everyone, as with "Alexa". Jarvis
    /// was heard 9 times in 10 when measured. "Overlay" was often missed, and "Polaris" never
    /// woke Overlay in a day, as Apple writes it close to "Paris".
    public static let word = "Jarvis"

    /// Off until turned on in Settings: it keeps the microphone open.
    public static var isEnabled: Bool { UserDefaults.standard.bool(forKey: enabledKey) }

    /// What was said after the wake word, or nil when it wasn't said. The wake word counts
    /// only near the start ("Overlay, next", "hey Overlay show me again"), so a sentence that
    /// merely mentions it doesn't wake Overlay. Recognition often mishears a name slightly
    /// ("Jarvi", "Travis", "over lay"), so close spellings count, less loosely for short words.
    ///
    /// While the Mac is playing sound (`soundPlaying`), only one letter off counts (0.12.9):
    /// on 2026-12-04 an anime's dialogue had a word two letters from "Jarvis" near the start
    /// of a line, and Overlay answered the show. Names like "Travis", "Harris", "Davis" and
    /// "Paris" are two letters off and common in shows; the person saying "Jarvis" rarely is.
    public static func request(in transcript: String, wakeWord: String, soundPlaying: Bool = false) -> String? {
        let words = transcript.split(whereSeparator: \.isWhitespace).map(String.init)
        let target = normalized(wakeWord)
        let allowed = allowedEdits(for: target, soundPlaying: soundPlaying)
        for start in 0 ..< min(words.count, 3) {
            // One word, or two heard as one ("over lay").
            for length in 1 ... 2 where start + length <= words.count {
                let heard = normalized(words[start ..< start + length].joined())
                // Within one letter of its length too: two edits would turn "Polaris" into
                // "Paris" or "by Polaris" (a mention mid-sentence) otherwise.
                guard !heard.isEmpty, abs(heard.count - target.count) <= 1,
                      editDistance(heard, target) <= allowed else { continue }
                let rest = words[(start + length)...].joined(separator: " ")
                return rest.trimmingCharacters(in: CharacterSet.punctuationCharacters.union(.whitespaces))
            }
        }
        return nil
    }

    /// How near the wake word came to being heard, for the log (0.12.6): the fewest edits
    /// from it to a word, or two words heard as one, where it would count. Nil when nothing
    /// was heard. Never the words themselves.
    public static func closestDistance(in phrases: [String], wakeWord: String) -> Int? {
        let target = normalized(wakeWord)
        var closest: Int?
        for phrase in phrases {
            let words = phrase.split(whereSeparator: \.isWhitespace).map(String.init)
            for start in 0 ..< min(words.count, 3) {
                for length in 1 ... 2 where start + length <= words.count {
                    let heard = normalized(words[start ..< start + length].joined())
                    guard !heard.isEmpty else { continue }
                    closest = min(closest ?? .max, editDistance(heard, target))
                }
            }
        }
        return closest
    }

    /// How many letters a heard word may be off and still count as the wake word.
    static func allowedEdits(for target: String, soundPlaying: Bool) -> Int {
        let loose = target.count <= 5 ? 1 : 2
        return soundPlaying ? loose - 1 : loose
    }

    static func normalized(_ word: String) -> String {
        word.lowercased().filter(\.isLetter)
    }

    /// Edits between two words, a swap of two neighbouring letters counting as one
    /// ("Travis" is two from "Jarvis", as in the spike).
    static func editDistance(_ lhs: String, _ rhs: String) -> Int {
        let a = Array(lhs), b = Array(rhs)
        guard !a.isEmpty else { return b.count }
        guard !b.isEmpty else { return a.count }
        var table = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in 0 ... a.count { table[i][0] = i }
        for j in 0 ... b.count { table[0][j] = j }
        for i in 1 ... a.count {
            for j in 1 ... b.count {
                let cost = a[i - 1] == b[j - 1] ? 0 : 1
                table[i][j] = min(table[i - 1][j] + 1, table[i][j - 1] + 1, table[i - 1][j - 1] + cost)
                if i > 1, j > 1, a[i - 1] == b[j - 2], a[i - 2] == b[j - 1] {
                    table[i][j] = min(table[i][j], table[i - 2][j - 2] + 1)
                }
            }
        }
        return table[a.count][b.count]
    }
}

/// What the person meant by what they said.
public enum VoiceIntent: Hashable, Sendable {
    case next, showAgain, stop, wrongSpot
    /// Anything else, passed on as words: a message, an answer or a new task.
    case say(String)
}

public enum VoiceCommand {
    /// Short phrases only: "next" is a command, "next I want to open the settings" is words.
    static let phrases: [VoiceIntent: Set<String>] = [
        .next: ["next", "next step", "go next", "done", "im done", "i am done", "did it", "i did it", "go on", "continue",
                "carry on", "move on", "got it", "done next", "whats next"],
        .showAgain: ["show again", "show me again", "show it again", "show me", "again", "where", "where is it", "repeat"],
        .stop: ["stop", "cancel", "never mind", "nevermind", "stop guiding", "quit", "exit", "thats all", "close"],
        .wrongSpot: ["wrong spot", "wrong place", "thats wrong", "wrong", "not there", "wrong button", "thats not it"],
    ]
    static let fillers: Set<String> = ["please", "ok", "okay", "now", "um", "uh", "hmm", "so", "the", "and", "yeah", "overlay"]

    public static func intent(for text: String) -> VoiceIntent {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let words = trimmed.lowercased().split(whereSeparator: \.isWhitespace)
            .map { $0.filter { $0.isLetter } }
            .filter { !$0.isEmpty && !fillers.contains($0) }
        let phrase = words.joined(separator: " ")
        for (intent, options) in phrases where options.contains(phrase) { return intent }
        return .say(trimmed)
    }
}

/// What the panel is showing, as far as voice cares.
public enum VoicePanelState: Sendable {
    case asking, working, step, question, ended
}

public enum VoiceAction: Equatable, Sendable {
    case next, showAgain, stop, wrongSpot
    /// A message during guidance ("skip this, I don't have the board").
    case tell(String)
    /// The answer to Overlay's question.
    case reply(String)
    /// A new task, or a follow-up once one ended.
    case ask(String)
    case ignore

    /// For the log: the kind only, never the words.
    public var kind: String {
        switch self {
        case .next: "next"
        case .showAgain: "show_again"
        case .stop: "stop"
        case .wrongSpot: "wrong_spot"
        case .tell: "tell"
        case .reply: "reply"
        case .ask: "ask"
        case .ignore: "ignore"
        }
    }
}

public enum VoiceRouting {
    /// Commands do what the panel's buttons do, only where that button exists; words go
    /// where typing would go.
    public static func action(for intent: VoiceIntent, in state: VoicePanelState) -> VoiceAction {
        switch (intent, state) {
        case (.stop, _): .stop
        case (.next, .step): .next
        case (.showAgain, .step): .showAgain
        case (.wrongSpot, .step): .wrongSpot
        case let (.say(text), .step), let (.say(text), .working): text.isEmpty ? .ignore : .tell(text)
        case let (.say(text), .question): text.isEmpty ? .ignore : .reply(text)
        case let (.say(text), .asking), let (.say(text), .ended): text.isEmpty ? .ignore : .ask(text)
        default: .ignore
        }
    }
}
