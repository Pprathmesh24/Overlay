import Foundation

/// Everything heard in one utterance (0.12.2). Apple's on-device recognizer starts its
/// transcript over after a pause, and its final result holds only the last phrase: "Your
/// world is loading… Jarvis, stop" ended as just "Stop" in the spike. Phrases are kept here as
/// they end, so nothing said before a pause is lost.
public struct HeardPhrases: Equatable, Sendable {
    public private(set) var ended: [String] = []
    public private(set) var current = ""

    public init() {}

    /// `phraseEnded`: the recognizer timed the words or gave its final result, which it does
    /// once a phrase is over; the next result starts a new phrase.
    public mutating func update(_ text: String, phraseEnded: Bool) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The recognizer went on with the last phrase instead of starting over.
        if let last = ended.last, text.hasPrefix(last), text != last {
            ended.removeLast()
        }
        if phraseEnded {
            if !text.isEmpty, ended.last != text { ended.append(text) }
            current = ""
        } else {
            current = text
        }
    }

    public var phrases: [String] { current.isEmpty ? ended : ended + [current] }
    public var text: String { phrases.joined(separator: " ") }
}

/// Overlay's own voice coming back through the microphone. Echo cancellation removes it when
/// the Mac supports it; this is the second guard: Overlay knows exactly what it said, so a
/// phrase that starts with a run of its own words, in order, has that run taken off.
public enum OwnVoice {
    /// A shorter match is kept: a reply may repeat Overlay's words ("Creative", "the science one").
    static let minimumRun = 4

    /// The phrase without the run of Overlay's words at its start.
    public static func strip(_ phrase: String, lines: [String]) -> String {
        let words = phrase.split(whereSeparator: \.isWhitespace).map(String.init)
        let heard = words.map(WakeWord.normalized)
        var best = 0
        for line in lines {
            let said = line.split(whereSeparator: \.isWhitespace).map { WakeWord.normalized(String($0)) }.filter { !$0.isEmpty }
            // The first word may be a mishearing or a breath; Overlay may be partway through its line.
            for first in 0 ..< min(2, heard.count) {
                for start in said.indices where same(heard[first], said[start]) {
                    best = max(best, run(heard, from: first, in: said, at: start))
                }
            }
        }
        guard best >= minimumRun else { return phrase }
        return words[best...].joined(separator: " ")
    }

    /// Strips every phrase and drops the ones that were only Overlay talking.
    public static func strip(_ phrases: [String], lines: [String]) -> [String] {
        phrases.map { strip($0, lines: lines) }.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
    }

    /// How many heard words, from the start, follow the line in order. A word the recognizer
    /// misheard is passed over when the next one matches; a few of the line's words may be missed.
    private static func run(_ heard: [String], from first: Int, in said: [String], at start: Int) -> Int {
        var index = first + 1, position = start + 1
        while index < heard.count {
            if let found = match(heard[index], in: said, from: position) {
                index += 1
                position = found + 1
            } else if index + 1 < heard.count, let found = match(heard[index + 1], in: said, from: position) {
                index += 2
                position = found + 1
            } else {
                break
            }
        }
        return index
    }

    private static func match(_ word: String, in said: [String], from position: Int) -> Int? {
        (position ..< min(position + 3, said.count)).first { same(word, said[$0]) }
    }

    private static func same(_ heard: String, _ said: String) -> Bool {
        guard !heard.isEmpty else { return false }
        return heard == said || min(heard.count, said.count) >= 4 && WakeWord.editDistance(heard, said) <= 1
    }
}

extension WakeWord {
    /// What was said after the wake word, or nil when it wasn't said at the start of a phrase.
    /// A person addresses Overlay at the start of what they say, after a pause, or right after
    /// Overlay's own words when talking over it; a word in the middle of a sentence doesn't count.
    public static func request(in phrases: [String], wakeWord: String, ownLines: [String] = [],
                               soundPlaying: Bool = false) -> String? {
        let phrases = phrases.map { OwnVoice.strip($0, lines: ownLines) }
        for (index, phrase) in phrases.enumerated() {
            guard let after = request(in: phrase, wakeWord: wakeWord, soundPlaying: soundPlaying) else { continue }
            let rest = phrases[(index + 1)...].filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            return ([after] + rest).filter { !$0.isEmpty }.joined(separator: " ")
        }
        return nil
    }
}
