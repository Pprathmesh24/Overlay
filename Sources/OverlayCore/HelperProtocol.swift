import Foundation

/// How the Electron app and the native helper talk: one JSON object per line over the helper's
/// stdin and stdout (`native/PROTOCOL.md`, the contract both sides build against). Pure types
/// only, so the shapes are unit-tested; the helper process itself is in `native/macos`.
public enum HelperProtocol {
    public static let version = 1
    public static let platform = "macos"
    /// The global shortcut's name in `hotkey` events.
    public static let hotKey = "ctrl+alt+space"
    /// Held, the person draws around what they mean (the Electron app's draw mode).
    public static let drawHotKey = "ctrl+alt+d"
    /// The environment variable in which the app may name its own process id.
    public static let appPIDVariable = "OVERLAY_APP_PID"
    /// A request line longer than this is dropped. No request needs as much, and it bounds memory.
    public static let maxRequestBytes = 1 << 20

    /// One message as one line: compact JSON, then a newline. JSON escapes line breaks inside
    /// strings, so a message never spans two lines.
    public static func line(_ message: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        var data = try encoder.encode(message)
        data.append(0x0A)
        return data
    }

    /// The answer to request `id`. A result that can't be encoded is answered with a `failed`
    /// error instead, so every request still gets exactly one answer.
    public static func response(id: Int, result: some Encodable) -> Data {
        do {
            return try line(HelperResult(id: id, result: result))
        } catch {
            return response(id: id, error: HelperError(.failed, "The result could not be encoded."))
        }
    }

    public static func response(id: Int, error: HelperError) -> Data {
        (try? line(HelperFailure(id: id, error: error)))
            ?? Data("{\"id\":\(id),\"error\":{\"code\":\"failed\",\"message\":\"\"}}\n".utf8)
    }

    public static func event(_ name: HelperEventName, data: some Encodable) throws -> Data {
        try line(HelperEvent(event: name.rawValue, data: data))
    }
}

private struct HelperResult<Result: Encodable>: Encodable {
    let id: Int
    let result: Result
}

private struct HelperFailure: Encodable {
    let id: Int
    let error: HelperError
}

private struct HelperEvent<Payload: Encodable>: Encodable {
    let event: String
    let data: Payload
}

/// An error answer. `message` is for developers: never screen content, labels or spoken text.
public struct HelperError: Error, Sendable, Equatable, Codable {
    public enum Code: String, Sendable, Codable, CaseIterable {
        case badRequest = "bad_request", unknownMethod = "unknown_method", noPermission = "no_permission"
        /// Nothing to read.
        case noTarget = "no_target"
        /// The app in front is one Overlay may not read, by policy; the message is its bundle id.
        case appBlocked = "app_blocked"
        /// A password is being typed in a field that can't be found, so nothing was captured.
        case passwordEntry = "password_entry"
        case busy, failed
    }

    public let code: Code
    public let message: String

    public init(_ code: Code, _ message: String) {
        self.code = code
        self.message = message
    }

    /// What a failed capture tells the app: never anything on screen; for a restricted app, its
    /// bundle id only.
    public init(capture error: any Error) {
        switch error as? GuidanceError {
        case .noTargetApp:
            self.init(.noTarget, "No app to read: only Overlay or nothing is in front, or its window can't be read.")
        case let .appBlocked(_, bundleID):
            self.init(.appBlocked, bundleID)
        case .passwordEntry:
            self.init(.passwordEntry, "A password is being typed.")
        case .captureFailed:
            self.init(.failed, "The screenshot failed.")
        default:
            self.init(.failed, error is CancellationError ? "The capture was cancelled." : "The capture failed.")
        }
    }
}

public enum HelperMethod: String, Sendable, CaseIterable {
    case hello
    case permissionsStatus = "permissions.status"
    case permissionsRequest = "permissions.request"
    case displaysList = "displays.list"
    case capture
    case elementFrame = "element.frame"
    case windowFrame = "window.frame"
    case inputState = "input.state"
    case screenCheck = "screen.check"
    case textRead = "text.read"
    case voiceSetWakeWord = "voice.setWakeWord"
    case voiceBeginHold = "voice.beginHold"
    case voiceEndHold = "voice.endHold"
    case voiceDrop = "voice.drop"
    case voiceSetEchoCancelling = "voice.setEchoCancelling"
    case speechSay = "speech.say"
    case speechPrepare = "speech.prepare"
    case speechStop = "speech.stop"
    case speechVoices = "speech.voices"
    case speechPreview = "speech.preview"
    case speechStopPreview = "speech.stopPreview"
    case settingsRead = "settings.read"
    case settingsApply = "settings.apply"
    case shutdown
}

public enum HelperEventName: String, Sendable, CaseIterable {
    case hotkey, voice, speech, permissions
}

/// A request from the app: `{"id": 7, "method": "capture", "params": {...}}`.
public struct HelperRequest: Sendable, Equatable {
    public enum Parsed: Sendable, Equatable {
        case request(HelperRequest)
        /// Has an id, so it's answered with this error.
        case invalid(id: Int, HelperError)
        /// Has no usable id, so it can't be answered: logged (the reason only) and dropped.
        case unanswerable(reason: String)
    }

    public let id: Int
    public let method: String
    /// The whole line, from which `params` decodes what the method needs.
    private let line: Data

    private struct Head: Decodable {
        let id: Int?
        let method: String?
    }

    private struct Envelope<Params: Decodable>: Decodable {
        let params: Params?
    }

    public static func parse(_ line: Data) -> Parsed {
        guard let head = try? JSONDecoder().decode(Head.self, from: line) else {
            return .unanswerable(reason: "not_a_request")
        }
        guard let id = head.id else { return .unanswerable(reason: "no_id") }
        guard id > 0 else { return .invalid(id: id, HelperError(.badRequest, "id must be a positive integer.")) }
        guard let method = head.method, !method.isEmpty else {
            return .invalid(id: id, HelperError(.badRequest, "method is missing."))
        }
        return .request(HelperRequest(id: id, method: method, line: line))
    }

    /// The request's `params` as the method expects them. Throws a `bad_request` `HelperError`
    /// that names the field, never its value.
    public func params<Params: Decodable>(_: Params.Type) throws -> Params {
        let envelope: Envelope<Params>
        do {
            envelope = try JSONDecoder().decode(Envelope<Params>.self, from: line)
        } catch let error as DecodingError {
            throw HelperError(.badRequest, Self.describe(error))
        } catch {
            throw HelperError(.badRequest, "params could not be read.")
        }
        guard let params = envelope.params else { throw HelperError(.badRequest, "params is missing.") }
        return params
    }

    /// Which field was wrong and how, without the decoder's own description, which can quote the
    /// value (such as text to be spoken).
    static func describe(_ error: DecodingError) -> String {
        func path(_ keys: [any CodingKey]) -> String { keys.map(\.stringValue).joined(separator: ".") }
        switch error {
        case let .keyNotFound(key, context): return "\(path(context.codingPath + [key])) is missing."
        case let .typeMismatch(_, context): return "\(path(context.codingPath)) has the wrong type."
        case let .valueNotFound(_, context): return "\(path(context.codingPath)) is null."
        case let .dataCorrupted(context): return "\(path(context.codingPath)) is not a valid value."
        @unknown default: return "params could not be read."
        }
    }
}

/// Splits what the app writes to stdin into lines, however the pipe delivers it: a line may
/// arrive in pieces, or several in one read.
public struct HelperLineReader: Sendable {
    public enum Line: Sendable, Equatable {
        case line(Data)
        /// Longer than allowed, and dropped whole.
        case tooLong
    }

    public let maxBytes: Int
    private var pending = Data()
    /// The current line is already too long: the rest of it is skipped up to its newline.
    private var skipping = false

    public init(maxBytes: Int = HelperProtocol.maxRequestBytes) {
        self.maxBytes = maxBytes
    }

    /// The lines completed by this chunk. Blank lines are skipped, and a `\r` before the
    /// newline is removed.
    public mutating func append(_ chunk: Data) -> [Line] {
        var lines: [Line] = []
        var start = chunk.startIndex
        while let newline = chunk[start...].firstIndex(of: 0x0A) {
            if let line = complete(chunk[start ..< newline]) { lines.append(line) }
            start = chunk.index(after: newline)
        }
        if !skipping {
            pending.append(chunk[start...])
            if pending.count > maxBytes {
                pending = Data()
                skipping = true
            }
        }
        return lines
    }

    /// The input ended: a last line without a newline still counts.
    public mutating func finish() -> [Line] {
        guard skipping || !pending.isEmpty else { return [] }
        return complete(Data()).map { [$0] } ?? []
    }

    private mutating func complete(_ piece: Data) -> Line? {
        defer {
            pending = Data()
            skipping = false
        }
        guard !skipping else { return .tooLong }
        var line = pending + piece
        guard line.count <= maxBytes else { return .tooLong }
        if line.last == 0x0D { line.removeLast() }
        guard line.contains(where: { ![0x20, 0x09, 0x0D].contains($0) }) else { return nil }
        return .line(line)
    }
}

/// Which processes are "Overlay itself": never chosen as the app to read and left out of
/// screenshots. In the Swift app that's its own process. The helper adds the app that started
/// it (its parent, the Electron app) and a process the app names in `OVERLAY_APP_PID`.
public enum OverlayProcesses {
    public static func helper(own: Int32, parent: Int32, environment: [String: String]) -> Set<Int32> {
        var ids: Set<Int32> = [own]
        // 1 is launchd: the helper was orphaned, and there is no app to leave out.
        if parent > 1 { ids.insert(parent) }
        if let named = environment[HelperProtocol.appPIDVariable].flatMap({ Int32($0.trimmingCharacters(in: .whitespaces)) }),
           named > 1 {
            ids.insert(named)
        }
        return ids
    }
}
