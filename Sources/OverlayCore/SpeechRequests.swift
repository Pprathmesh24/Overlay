import Foundation

/// How a spoken line went, reported by the speaker with the line's number.
public enum SpeechProgress: Sendable, Equatable {
    /// Its first sound is playing.
    case started
    /// It ended: played out, stopped, or replaced by another line. Also for a line that never
    /// started because it was stopped first.
    case finished
    /// No sound could be made for it.
    case failed
}

/// Matches the helper's `speech.say` requests with the speaker's progress (`native/PROTOCOL.md`).
/// Each request is answered once: when its line starts, or when it ends or fails before it
/// started. `speech` events are sent only for lines that were heard, a `started` then a
/// `finished`.
public struct SpeechRequests: Sendable {
    public enum Output: Sendable, Equatable {
        /// Answer request `id`: `{}`, or the error.
        case answer(id: Int, error: HelperError?)
        case event(SpeechEventData.Kind)
    }

    /// Lines not yet started, with the request waiting on each.
    private var waiting: [Int: Int] = [:]
    private var started: Set<Int> = []

    public init() {}

    public mutating func said(line: Int, request id: Int) {
        waiting[line] = id
    }

    public mutating func progress(line: Int, _ progress: SpeechProgress) -> [Output] {
        let request = waiting.removeValue(forKey: line)
        switch progress {
        case .started:
            guard started.insert(line).inserted else { return request.map { [.answer(id: $0, error: nil)] } ?? [] }
            return (request.map { [.answer(id: $0, error: nil)] } ?? []) + [.event(.started)]
        case .finished:
            if let request { return [.answer(id: request, error: nil)] } // Stopped before it was heard.
            return started.remove(line) != nil ? [.event(.finished)] : []
        case .failed:
            let answer = request.map { [Output.answer(id: $0, error: HelperError(.failed, "Speech could not be made."))] } ?? []
            return answer + (started.remove(line) != nil ? [.event(.finished)] : [])
        }
    }

    /// The line hasn't started in time: its request is answered with an error, and the line may
    /// still play (with its events) if it starts later.
    public mutating func timedOut(line: Int) -> [Output] {
        guard let request = waiting.removeValue(forKey: line) else { return [] }
        return [.answer(id: request, error: HelperError(.failed, "Speech did not start in time."))]
    }
}
