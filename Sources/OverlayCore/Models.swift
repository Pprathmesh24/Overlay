import CoreGraphics
import Foundation

/// One control or piece of text read from the target app. Frames are global
/// screen points with a top-left origin (the Accessibility coordinate space).
public struct UIElementInfo: Sendable, Equatable, Codable {
    public let id: String
    public let role: String
    public let label: String?
    public let frame: CGRect
    public let isEnabled: Bool
    public let isSecure: Bool
    /// For menu items: the menus above it, such as ["File", "Export"].
    public let menuPath: [String]?
    /// The nearest clickable control this element sits inside in the app's own structure,
    /// such as the button around its words. Nil when there is none or it isn't known.
    public let containerID: String?
    /// For a checkbox, radio button or switch: whether it's on. Nil for everything else.
    public let isOn: Bool?

    public init(
        id: String, role: String, label: String?, frame: CGRect, isEnabled: Bool = true, isSecure: Bool = false,
        menuPath: [String]? = nil, containerID: String? = nil, isOn: Bool? = nil
    ) {
        self.id = id
        self.role = role
        self.label = label
        self.frame = frame
        self.isEnabled = isEnabled
        self.isSecure = isSecure
        self.menuPath = menuPath
        self.containerID = containerID
        self.isOn = isOn
    }

    public var isActionable: Bool { Self.actionableRoles.contains(role) }

    /// Controls that are on or off. A switch is a checkbox with the AXSwitch subrole.
    public static let toggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch"]

    /// Whether a toggle is on, from its accessibility value (0 off, 1 on, 2 mixed, which counts
    /// as on). Nil for other roles, whose values may be typed text and are never read.
    public static func toggleState(role: String, value: Int?) -> Bool? {
        guard toggleRoles.contains(role), let value else { return nil }
        return value != 0
    }

    public static let actionableRoles: Set<String> = [
        "AXButton", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXLink",
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXMenuItem", "AXMenuBarItem",
        "AXTab", "AXTabButton", "AXDisclosureTriangle", "AXSlider", "AXSwitch", "AXRow", "AXCell",
    ]
}

/// JPEG of the target app, already redacted, and where it sits on screen.
public struct CapturedImage: Sendable, Equatable {
    public let jpeg: Data
    public let pixelSize: CGSize
    public let globalFrame: CGRect

    public init(jpeg: Data, pixelSize: CGSize, globalFrame: CGRect) {
        self.jpeg = jpeg
        self.pixelSize = pixelSize
        self.globalFrame = globalFrame
    }
}

public struct ScreenSnapshot: Sendable, Equatable {
    public let appName: String
    public let bundleID: String
    public let windowTitle: String?
    public let windowFrame: CGRect
    public let elements: [UIElementInfo]
    public let image: CapturedImage
    /// Hash of the screen's structure, used locally to notice navigation.
    public let fingerprint: Int
    /// The app's marketing version, used to notice updates.
    public let appVersion: String?
    /// The kinds of popup windows open at the capture (`ScreenChange.popupKind`); nil when unknown.
    public let popups: [String]?

    public init(
        appName: String, bundleID: String, windowTitle: String?, windowFrame: CGRect,
        elements: [UIElementInfo], image: CapturedImage, fingerprint: Int, appVersion: String? = nil, popups: [String]? = nil
    ) {
        self.appName = appName
        self.bundleID = bundleID
        self.windowTitle = windowTitle
        self.windowFrame = windowFrame
        self.elements = elements
        self.image = image
        self.fingerprint = fingerprint
        self.appVersion = appVersion
        self.popups = popups
    }
}

/// How long each part of a capture took, in milliseconds: reading the Accessibility tree, the
/// screenshot (with masking, scaling and JPEG), and text recognition (0 when it didn't run).
public struct CaptureTiming: Sendable, Equatable, Codable {
    public let treeMs: Int
    public let captureMs: Int
    public let ocrMs: Int
    /// The rest: finding the app and its window, waiting for the window to hold still (at least
    /// 80 ms), waking a Chromium or Electron app's Accessibility tree (600 ms, once per app), and
    /// reading focus and popups afterwards.
    public let waitMs: Int

    public init(treeMs: Int, captureMs: Int, ocrMs: Int, waitMs: Int = 0) {
        self.treeMs = treeMs
        self.captureMs = captureMs
        self.ocrMs = ocrMs
        self.waitMs = waitMs
    }
}

public enum GuidanceAction: String, Sendable, Codable, CaseIterable {
    case click, doubleClick = "double_click", rightClick = "right_click"
    case type, pressKeys = "press_keys", scroll
    /// Points at something and explains it; nothing for the person to do but read.
    case explain

    /// An explanation may be about the screen as a whole, so it may have no target.
    var needsTarget: Bool {
        switch self {
        case .pressKeys, .explain: false
        default: true
        }
    }
}

public struct TargetBox: Sendable, Equatable, Codable {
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
}

/// The model's structured answer for a single turn.
public struct GuidanceDecision: Sendable, Equatable, Codable {
    public enum Status: String, Sendable, Codable, CaseIterable {
        case step, done, askUser = "ask_user", cannotHelp = "cannot_help"
    }

    public let status: Status
    public let message: String
    public let action: GuidanceAction?
    public let targetElementID: String?
    public let targetBox: TargetBox?
    public let consequential: Bool
    /// For requests that cover several things: the full list, in order, given on the first step.
    public let outline: [String]?
    /// For explanations of several things visible now: the remaining items, shown one
    /// by one without asking the model again while the screen stays the same.
    public let tour: [TourItem]?
    /// What Overlay says aloud, as the person's assistant, written by the model alongside the
    /// on-screen message. Nil in answers from before 0.10.0.
    public let say: String?

    public init(
        status: Status, message: String, action: GuidanceAction? = nil,
        targetElementID: String? = nil, targetBox: TargetBox? = nil, consequential: Bool = false,
        outline: [String]? = nil, tour: [TourItem]? = nil, say: String? = nil
    ) {
        self.status = status
        self.message = message
        self.action = action
        self.targetElementID = targetElementID
        self.targetBox = targetBox
        self.consequential = consequential
        self.outline = outline
        self.tour = tour
        self.say = say
    }

    /// This step as a tour item, so it can be listed with the items still to explain.
    var asTourItem: TourItem { TourItem(message: message, targetElementID: targetElementID, targetBox: targetBox, say: say) }

    /// Removes stray formatting the model sometimes leaves on its text, such as an
    /// unmatched closing quotation mark.
    func tidied() -> GuidanceDecision {
        GuidanceDecision(
            status: status, message: Self.tidy(message), action: action, targetElementID: targetElementID,
            targetBox: targetBox, consequential: consequential, outline: outline,
            tour: tour?.map {
                TourItem(message: Self.tidy($0.message), targetElementID: $0.targetElementID, targetBox: $0.targetBox, say: $0.say.map(Self.tidy))
            },
            say: say.map(Self.tidy)
        )
    }

    static func tidy(_ message: String) -> String {
        var text = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.hasSuffix("\""), text.filter({ $0 == "\"" }).count % 2 == 1 { text.removeLast() }
        return text
    }

    enum CodingKeys: String, CodingKey {
        case status, message, action, consequential, outline, tour, say
        case targetElementID = "target_element_id"
        case targetBox = "target_box"
    }
}

/// One explanation in a tour: what to say and what to point at.
public struct TourItem: Sendable, Equatable, Codable {
    public let message: String
    public let targetElementID: String?
    public let targetBox: TargetBox?
    public let say: String?

    public init(message: String, targetElementID: String? = nil, targetBox: TargetBox? = nil, say: String? = nil) {
        self.message = message
        self.targetElementID = targetElementID
        self.targetBox = targetBox
        self.say = say
    }

    var asDecision: GuidanceDecision {
        GuidanceDecision(status: .step, message: message, action: .explain, targetElementID: targetElementID, targetBox: targetBox, say: say)
    }

    enum CodingKeys: String, CodingKey {
        case message, say
        case targetElementID = "target_element_id"
        case targetBox = "target_box"
    }
}

/// What has happened so far in a session. Text only: screenshots are never resent.
public enum HistoryEntry: Sendable, Equatable {
    case step(instruction: String, advance: AdvanceReason)
    case userReply(question: String, answer: String)
    case note(String)
    /// The plan for a multi-part request, kept so later steps follow it.
    case outline([String])
    /// A finished request from earlier in the same conversation.
    case earlierRequest(request: String, outcome: String)
    /// Something the person typed to Overlay during guidance, such as "skip connecting the board".
    case personSaid(String)
    /// What Overlay said aloud with the step before it, so the model doesn't repeat itself.
    case said(String)
}

extension [HistoryEntry] {
    /// Records a step that was shown, and what Overlay said aloud with it.
    mutating func appendStep(_ decision: GuidanceDecision, advance: AdvanceReason) {
        append(.step(instruction: decision.message, advance: advance))
        if let line = decision.say?.trimmingCharacters(in: .whitespacesAndNewlines), !line.isEmpty { append(.said(line)) }
    }
}

public enum AdvanceReason: String, Sendable, Equatable {
    case screenChanged = "the screen changed after the user acted"
    case userConfirmed = "the user pressed Next"
    case wrongSpot = "the person said the highlight was in the wrong place"
    case windowChanged = "the window was resized, so the highlight had to be placed again"
    case personSaid = "the person sent a message instead"
}

/// Where the person last pressed the mouse in another app, in global top-left points.
/// `number` increases with every press, so a step can tell which presses came after it.
/// Only the position is kept: never what was under it.
public struct UserClick: Sendable, Equatable {
    public let location: CGPoint
    public let number: UInt64

    public init(location: CGPoint, number: UInt64) {
        self.location = location
        self.number = number
    }
}

public protocol ScreenPerceiving: Sendable {
    /// Full capture for planning. Must throw `GuidanceError.appBlocked` for restricted apps.
    func capture() async throws -> ScreenSnapshot
    /// Cheap local structural hash; nothing leaves the machine.
    func currentFingerprint() async -> Int?
    /// Live frame of an element from the latest capture; nil if gone or not frontmost.
    func currentFrame(elementID: String) async -> CGRect?
    /// Live frame of the window the latest capture came from; nil if it closed or its app
    /// is no longer frontmost. Never another window that took focus meanwhile.
    func currentWindowFrame() async -> CGRect?
    /// Monotonic count of the user's clicks and key presses (never their content).
    func userInputCount() async -> UInt64
    /// The latest mouse press in another app, used to learn which highlights worked.
    func lastClick() async -> UserClick?
    /// Words read now with OCR from the captured window, on this Mac only. Used to find a
    /// highlighted area again after the window was resized.
    func recognizeText() async -> [ScreenText]
    /// The app's controls now, as `ScreenChange.controls` describes them. Used to tell a
    /// real change of screen from small live updates.
    func currentControls() async -> Set<String>?
    /// Everything used to tell a real change of screen, compared with the latest capture.
    func currentScreenState() async -> ScreenState?
    /// Running totals of the person's scrolling in the guided window (counts and distances only).
    func scrollState() async -> ScrollState
    /// Where an element from the latest capture can be seen: its window, narrowed to the
    /// scroll area around it. Nil when it isn't clipped, such as an item of an open menu.
    func visibleArea(elementID: String) async -> CGRect?
}

public extension ScreenPerceiving {
    func describeAncestors(of _: String) async -> [String] { [] }
    func lastClick() async -> UserClick? { nil }
    func recognizeText() async -> [ScreenText] { [] }
    func currentControls() async -> Set<String>? { nil }
    func scrollState() async -> ScrollState { ScrollState() }
    func visibleArea(elementID _: String) async -> CGRect? { nil }
    /// Controls and fingerprint only, for perceivers that can't read focus, popups or titles.
    func currentScreenState() async -> ScreenState? {
        let controls = await currentControls()
        let fingerprint = await currentFingerprint()
        guard controls != nil || fingerprint != nil else { return nil }
        return ScreenState(controls: controls, fingerprint: fingerprint)
    }
}

public struct PresentedStep: Sendable, Equatable {
    public let number: Int
    public let instruction: String
    public let action: GuidanceAction
    /// Where the highlight is first drawn, for the window as it is when the step appears.
    public let targetFrame: CGRect?
    public let consequential: Bool
    /// True when only the Next button can advance this step.
    public let requiresManualNext: Bool
    /// What Overlay says aloud for this step, when the model wrote it.
    public let spoken: String?

    public init(
        number: Int, instruction: String, action: GuidanceAction, targetFrame: CGRect?,
        consequential: Bool, requiresManualNext: Bool, spoken: String? = nil
    ) {
        self.number = number
        self.instruction = instruction
        self.action = action
        self.targetFrame = targetFrame
        self.consequential = consequential
        self.requiresManualNext = requiresManualNext
        self.spoken = spoken
    }
}

@MainActor
public protocol GuidancePresenter: AnyObject {
    func showWorking(_ status: String)
    func show(step: PresentedStep)
    func updateTarget(frame: CGRect?)
    func showQuestion(_ question: String)
    /// The person clicked the highlight but nothing has changed for a while: offer to
    /// show it again.
    func offerShowAgain()
    /// The highlighted spot scrolled out of view (true), or is back in view (false).
    func targetScrolledAway(_ away: Bool)
    func finish(message: String)
    func fail(message: String)
    /// With what Overlay says aloud. Requirements, so a presenter that speaks gets them even
    /// when called through the protocol; the defaults below ignore `spoken`.
    func showQuestion(_ question: String, spoken: String?)
    func finish(message: String, spoken: String?)
    func fail(message: String, spoken: String?)
}

public extension GuidancePresenter {
    func targetScrolledAway(_: Bool) {}

    func showQuestion(_ question: String, spoken: String?) { showQuestion(question) }
    func finish(message: String, spoken: String?) { finish(message: message) }
    func fail(message: String, spoken: String?) { fail(message: message) }
}

public enum GuidanceError: LocalizedError, Equatable, Sendable {
    case missingAPIKey
    case authenticationFailed
    case rateLimited
    case badRequest(String)
    case serviceUnavailable
    case network
    case refused
    case truncated
    case invalidResponse
    /// The app's name, for the person, and its bundle id, for the helper's answer.
    case appBlocked(String, bundleID: String)
    case noTargetApp
    case captureFailed
    /// A password is being typed in a field Overlay can't find, so no screenshot was taken.
    case passwordEntry

    public var errorDescription: String? {
        switch self {
        case .missingAPIKey: "No API key is set. Add one in Settings."
        case .authenticationFailed: "The API key was rejected. Check it in Settings."
        case .rateLimited: "The AI service is rate limiting requests. Try again shortly."
        case let .badRequest(detail): "The AI service rejected the request: \(detail)"
        case .serviceUnavailable: "The AI service is temporarily unavailable. Try again shortly."
        case .network: "Couldn't reach the AI service. Check your connection."
        case .refused: "The AI declined to help with this screen."
        case .truncated, .invalidResponse: "The AI returned an unusable answer. Try again."
        case let .appBlocked(name, _): "\(name) is restricted, so Overlay won't read it."
        case .noTargetApp: "Open the app you want help with, then try again."
        case .captureFailed: "Couldn't read the screen. Check Screen Recording and Accessibility in Settings."
        case .passwordEntry: "Finish typing your password, then ask again. Overlay doesn't look at the screen until then."
        }
    }
}
