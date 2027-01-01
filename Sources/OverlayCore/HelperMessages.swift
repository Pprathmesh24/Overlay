import CoreGraphics
import Foundation

// The params, results and events of `native/PROTOCOL.md`, in the shapes the app expects.

/// `{"x", "y", "width", "height"}` in global points, top-left origin, y downward: the space of
/// CoreGraphics, the Accessibility API and Electron's `screen` API.
public struct HelperFrame: Codable, Sendable, Equatable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }

    /// JSON has no infinity: a frame without a real position (`CGRect.null`) becomes an empty
    /// one at 0,0 rather than failing the whole message.
    public init(_ rect: CGRect) {
        func finite(_ value: CGFloat) -> Double { value.isFinite ? Double(value) : 0 }
        self.init(x: finite(rect.minX), y: finite(rect.minY), width: finite(rect.width), height: finite(rect.height))
    }

    public var rect: CGRect { CGRect(x: x, y: y, width: width, height: height) }
}

/// `{}`: the answer of methods that only do something.
public struct HelperEmpty: Codable, Sendable, Equatable {
    public init() {}
}

public struct HelperHello: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let platform: String
    public let helperVersion: String

    public init(helperVersion: String) {
        protocolVersion = HelperProtocol.version
        platform = HelperProtocol.platform
        self.helperVersion = helperVersion
    }

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol", platform, helperVersion
    }
}

// MARK: Permissions

public enum PermissionState: String, Codable, Sendable, Equatable {
    case granted, denied, notDetermined
}

public enum PermissionKind: String, Codable, Sendable, CaseIterable {
    case accessibility, screenRecording, microphone, speechRecognition
}

public struct HelperPermissions: Codable, Sendable, Equatable {
    public let accessibility: Bool
    public let screenRecording: Bool
    public let microphone: PermissionState
    public let speechRecognition: PermissionState

    public init(accessibility: Bool, screenRecording: Bool, microphone: PermissionState, speechRecognition: PermissionState) {
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.microphone = microphone
        self.speechRecognition = speechRecognition
    }

    /// Both voice permissions are granted, so the microphone may open.
    public var voice: Bool { microphone == .granted && speechRecognition == .granted }
}

public struct PermissionRequestParams: Decodable, Sendable {
    public let kind: PermissionKind
}

// MARK: Displays

public struct HelperDisplay: Codable, Sendable, Equatable {
    /// The system's display id as a string, such as "69733382".
    public let id: String
    public let frame: HelperFrame
    public let scale: Double
    public let isMain: Bool

    public init(id: String, frame: HelperFrame, scale: Double, isMain: Bool) {
        self.id = id
        self.frame = frame
        self.scale = scale
        self.isMain = isMain
    }
}

public struct HelperDisplays: Codable, Sendable, Equatable {
    public let displays: [HelperDisplay]

    public init(displays: [HelperDisplay]) { self.displays = displays }
}

// MARK: Capture

/// The answer to `capture`, without its `timing`, which `HelperProtocol.captureLine` adds last.
/// Optional fields are written as `null`, never left out.
public struct HelperCapture: Encodable, Sendable {
    public struct App: Encodable, Sendable {
        public let name: String
        public let bundleId: String
        public let version: String?

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(name, forKey: .name)
            try container.encode(bundleId, forKey: .bundleId)
            try container.encode(version, forKey: .version)
        }

        enum CodingKeys: String, CodingKey { case name, bundleId, version }
    }

    /// Held in memory only: never written to disk, never logged.
    public struct Image: Encodable, Sendable {
        public let jpegBase64: String
        public let pixelWidth: Int
        public let pixelHeight: Int
        /// The screen area the image covers, in global points.
        public let frame: HelperFrame
    }

    public let app: App
    public let windowTitle: String?
    public let windowFrame: HelperFrame
    public let elements: [HelperElement]
    public let image: Image
    public let fingerprint: Int

    /// `jpegBase64` is left empty by `captureLine`, which writes the image's bytes in directly.
    public init(snapshot: ScreenSnapshot, jpegBase64: String) {
        app = App(name: snapshot.appName, bundleId: snapshot.bundleID, version: snapshot.appVersion)
        windowTitle = snapshot.windowTitle
        windowFrame = HelperFrame(snapshot.windowFrame)
        elements = snapshot.elements.map(HelperElement.init)
        image = Image(
            jpegBase64: jpegBase64,
            pixelWidth: Int(snapshot.image.pixelSize.width.rounded()), pixelHeight: Int(snapshot.image.pixelSize.height.rounded()),
            frame: HelperFrame(snapshot.image.globalFrame)
        )
        fingerprint = Self.fingerprint(snapshot.fingerprint)
    }

    /// JavaScript numbers hold integers exactly only up to 2^53, so the fingerprint is cut to
    /// 53 bits. It's only compared for equality, which this keeps.
    public static func fingerprint(_ value: Int) -> Int { value & ((1 << 53) - 1) }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(app, forKey: .app)
        try container.encode(windowTitle, forKey: .windowTitle)
        try container.encode(windowFrame, forKey: .windowFrame)
        try container.encode(elements, forKey: .elements)
        try container.encode(image, forKey: .image)
        try container.encode(fingerprint, forKey: .fingerprint)
    }

    enum CodingKeys: String, CodingKey { case app, windowTitle, windowFrame, elements, image, fingerprint }
}

/// `capture`'s `timing`: the capture's parts (`CaptureTiming`), then `encodeMs` (base64 and JSON
/// of the answer; the JPEG is made within `captureMs`, as in the Swift app) and `totalMs` (from
/// the request's arrival to the answer ready to write).
public struct HelperCaptureTiming: Codable, Sendable, Equatable {
    public let treeMs: Int
    public let captureMs: Int
    public let ocrMs: Int
    public let waitMs: Int
    public let encodeMs: Int
    public let totalMs: Int

    public init(_ capture: CaptureTiming, encodeMs: Int, totalMs: Int) {
        treeMs = capture.treeMs
        captureMs = capture.captureMs
        ocrMs = capture.ocrMs
        waitMs = capture.waitMs
        self.encodeMs = encodeMs
        self.totalMs = totalMs
    }
}

public extension HelperProtocol {
    /// The whole `capture` answer as one line. The image's base64 is written straight into the
    /// JSON instead of going through the encoder as a string (it never needs escaping, and that
    /// saved about 5 to 15 ms on a 1 MB image), and `timing` comes last, so it can include the
    /// encoding itself. `received`: when the request's line arrived.
    static func captureLine(
        id: Int, snapshot: ScreenSnapshot, timing: CaptureTiming, received: ContinuousClock.Instant
    ) -> (line: Data, timing: HelperCaptureTiming?) {
        let started = ContinuousClock.now
        // Escaped quotes inside strings are written \", so this can only be the image's own field.
        let marker = Data(#""jpegBase64":"""#.utf8)
        guard let body = try? line(HelperCapture(snapshot: snapshot, jpegBase64: "")).dropLast(), // Without its newline.
              body.last == UInt8(ascii: "}"), let found = body.range(of: marker)
        else {
            return (response(id: id, error: HelperError(.failed, "The result could not be encoded.")), nil)
        }
        let base64 = snapshot.image.jpeg.base64EncodedData()
        var result = Data(capacity: body.count + base64.count + 256)
        result.append(contentsOf: #"{"id":\#(id),"result":"#.utf8)
        result.append(body[body.startIndex ..< found.upperBound - 1]) // Up to the image's closing quote.
        result.append(base64)
        result.append(body[(found.upperBound - 1) ..< (body.endIndex - 1)]) // The rest, without the last brace.
        let full = HelperCaptureTiming(
            timing, encodeMs: Stopwatch.milliseconds(since: started), totalMs: Stopwatch.milliseconds(since: received)
        )
        guard let timingJSON = try? line(full).dropLast() else {
            return (response(id: id, error: HelperError(.failed, "The result could not be encoded.")), nil)
        }
        result.append(contentsOf: #","timing":"#.utf8)
        result.append(timingJSON)
        result.append(contentsOf: "}}\n".utf8)
        return (result, full)
    }
}

public struct HelperElement: Encodable, Sendable, Equatable {
    public let id: String
    public let role: String
    public let label: String?
    public let frame: HelperFrame
    public let enabled: Bool
    public let secure: Bool
    public let menuPath: [String]?
    public let containerId: String?
    /// Only for checkboxes, radio buttons and switches; left out for everything else.
    public let on: Bool?

    public init(_ element: UIElementInfo) {
        id = element.id
        role = element.role
        label = element.label
        frame = HelperFrame(element.frame)
        enabled = element.isEnabled
        secure = element.isSecure
        menuPath = element.menuPath
        containerId = element.containerID
        on = element.isOn
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(role, forKey: .role)
        try container.encode(label, forKey: .label)
        try container.encode(frame, forKey: .frame)
        try container.encode(enabled, forKey: .enabled)
        try container.encode(secure, forKey: .secure)
        try container.encode(menuPath, forKey: .menuPath)
        try container.encode(containerId, forKey: .containerId)
        try container.encodeIfPresent(on, forKey: .on)
    }

    enum CodingKeys: String, CodingKey { case id, role, label, frame, enabled, secure, menuPath, containerId, on }
}

public struct ElementFrameParams: Decodable, Sendable {
    public let id: String
}

/// `{"frame": {...}}`, or `{"frame": null}` when the element is gone. `element.frame` also
/// says which part of the screen the element can be seen in (`visible`): its window cut to its
/// nearest scroll area, or null when nothing clips it (a menu) or that isn't known.
/// `window.frame` uses the same shape without `visible`.
public struct ElementFrameResult: Encodable, Sendable, Equatable {
    public let frame: HelperFrame?
    public let visible: HelperFrame?
    private let reportsVisible: Bool

    public init(frame: HelperFrame?) {
        self.frame = frame
        visible = nil
        reportsVisible = false
    }

    public init(frame: HelperFrame?, visible: HelperFrame?) {
        self.frame = frame
        self.visible = visible
        reportsVisible = true
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(frame, forKey: .frame)
        if reportsVisible { try container.encode(visible, forKey: .visible) }
    }

    enum CodingKeys: String, CodingKey { case frame, visible }
}

/// `text.read`: the words read on the latest capture's window now, in global points, to place
/// a highlight again after a resize or a scroll. Held in memory only, never logged.
public struct TextReadResult: Encodable, Sendable, Equatable {
    public struct Word: Encodable, Sendable, Equatable {
        public let text: String
        public let frame: HelperFrame
    }

    public let words: [Word]

    public init(words: [ScreenText]) {
        self.words = words.map { Word(text: $0.text, frame: HelperFrame($0.frame)) }
    }
}

/// `input.state`: how many clicks and key presses there were in other apps, and where the
/// latest mouse press was. Never which keys, never what was under the click.
public struct InputStateResult: Encodable, Sendable, Equatable {
    public struct Click: Encodable, Sendable, Equatable {
        public let x: Double
        public let y: Double
        /// Increases with every press, so a step can tell which presses came after it.
        public let number: UInt64
    }

    /// Running totals of the person's scrolling in the guided app's window (`ScrollState`):
    /// counts and summed distances only.
    public struct Scroll: Encodable, Sendable, Equatable {
        public let events: UInt64
        public let keyEvents: UInt64
        public let impreciseEvents: UInt64
        public let dx: Double
        public let dy: Double
        /// Milliseconds since the latest scroll event, null before the first.
        public let msSinceLast: Int?

        public init(_ state: ScrollState, now: ContinuousClock.Instant) {
            events = state.events
            keyEvents = state.keyEvents
            impreciseEvents = state.impreciseEvents
            dx = Double(state.delta.dx)
            dy = Double(state.delta.dy)
            msSinceLast = state.lastAt.map { last in
                let elapsed = (now - last).components
                return max(0, Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000))
            }
        }

        public func encode(to encoder: any Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(events, forKey: .events)
            try container.encode(keyEvents, forKey: .keyEvents)
            try container.encode(impreciseEvents, forKey: .impreciseEvents)
            try container.encode(dx, forKey: .dx)
            try container.encode(dy, forKey: .dy)
            try container.encode(msSinceLast, forKey: .msSinceLast)
        }

        enum CodingKeys: String, CodingKey { case events, keyEvents, impreciseEvents, dx, dy, msSinceLast }
    }

    public let count: UInt64
    public let click: Click?
    public let scroll: Scroll

    public init(count: UInt64, click: UserClick?, scroll: ScrollState = ScrollState(), now: ContinuousClock.Instant = .now) {
        self.count = count
        self.click = click.map { Click(x: Double($0.location.x), y: Double($0.location.y), number: $0.number) }
        self.scroll = Scroll(scroll, now: now)
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(count, forKey: .count)
        try container.encode(click, forKey: .click)
        try container.encode(scroll, forKey: .scroll)
    }

    enum CodingKeys: String, CodingKey { case count, click, scroll }
}

/// `screen.check` params: `{"use": "general"|"typing"}`; general when left out.
public struct ScreenCheckParams: Decodable, Sendable {
    public let use: String?

    public var changeUse: ScreenChange.Use { use.flatMap(ScreenChange.Use.init(rawValue:)) ?? .general }
}

/// `screen.check`: whether the app's screen really changed since the latest capture
/// (`ScreenChange.compare`), and which rule decided. Counts only, never screen content.
public struct ScreenCheckResult: Encodable, Sendable, Equatable {
    public let major: Bool
    /// A `ScreenChange.Reason`, or "unreadable" when there's no capture to compare with or the
    /// app can't be read now (another app in front).
    public let reason: String
    public let shared: Int
    public let total: Int
    /// The screen's fingerprint now, cut as the capture's is (`HelperCapture.fingerprint`),
    /// so any change at all can be told, such as a checkbox ticked; null when unreadable.
    public let fingerprint: Int?

    public init(_ verdict: ScreenChange.Verdict, fingerprint: Int?) {
        major = verdict.isMajor
        reason = verdict.reason.rawValue
        shared = verdict.shared
        total = verdict.total
        self.fingerprint = fingerprint.map(HelperCapture.fingerprint)
    }

    public static let unreadable = ScreenCheckResult(major: false, reason: "unreadable", shared: 0, total: 0, fingerprint: nil)

    private init(major: Bool, reason: String, shared: Int, total: Int, fingerprint: Int?) {
        self.major = major
        self.reason = reason
        self.shared = shared
        self.total = total
        self.fingerprint = fingerprint
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(major, forKey: .major)
        try container.encode(reason, forKey: .reason)
        try container.encode(shared, forKey: .shared)
        try container.encode(total, forKey: .total)
        try container.encode(fingerprint, forKey: .fingerprint)
    }

    enum CodingKeys: String, CodingKey { case major, reason, shared, total, fingerprint }
}

// MARK: Voice and speech

public struct WakeWordParams: Decodable, Sendable {
    public let enabled: Bool
    public let word: String
}

public struct EchoCancellingParams: Decodable, Sendable {
    public let on: Bool
}

public struct SayParams: Decodable, Sendable {
    public let text: String
}

public struct HotKeyEventData: Codable, Sendable, Equatable {
    public enum State: String, Codable, Sendable { case down, up }

    public let key: String
    public let state: State

    public init(key: String = HelperProtocol.hotKey, state: State) {
        self.key = key
        self.state = state
    }
}

/// What the listener heard, as `VoiceListener.Event`. Text travels in memory only, never logged.
public struct VoiceEventData: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable { case listening, partial, heard, nothing }

    public let type: Kind
    /// Only for `partial` and `heard`; left out otherwise.
    public let text: String?

    public init(_ type: Kind, text: String? = nil) {
        self.type = type
        self.text = text
    }
}

public struct SpeechEventData: Codable, Sendable, Equatable {
    public enum Kind: String, Codable, Sendable { case started, finished }

    public let type: Kind

    public init(_ type: Kind) { self.type = type }
}
