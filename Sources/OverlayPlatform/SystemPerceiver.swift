import AppKit
import ApplicationServices
import Carbon
import os
import OverlayCore

/// Reads whichever app is frontmost. Being an actor keeps slow Accessibility
/// calls off the main thread, so a hung target app can't freeze the overlay.
public actor SystemPerceiver: ScreenPerceiving {
    private struct Target {
        let pid: pid_t
        let name: String
        let bundleID: String
        let version: String?
        let application: AXHandle
    }

    private static let messagingTimeout: Float = 0.5
    private static let stillInterval: Duration = .milliseconds(80)
    private static let stillChecks = 12
    private static let logger = Logger(subsystem: "com.overlay.guide", category: "perception")

    private let policy: AppPolicy
    private let input: InputMonitor?
    /// "Overlay itself": never read, and its windows never in a screenshot. The Swift app's own
    /// process; the helper adds the Electron app that started it (`OverlayProcesses.helper`).
    private let overlayPIDs: Set<pid_t>
    /// The helper's memory of the app in front before Overlay, read when Overlay is in front
    /// (`AppToRead`). Nil in the Swift app, where Overlay in front means nothing to read.
    private let behindOverlay: FrontmostAppTracker?
    private let walker = AXTreeWalker()
    private var handles: [String: AXHandle] = [:]
    /// What each element of the latest capture was, to find it again if the app rebuilds
    /// its Accessibility tree (Electron apps such as Slack do this often), which makes the
    /// old handle stop answering.
    private var captured: [String: UIElementInfo] = [:]
    private var lastRefind: [String: ContinuousClock.Instant] = [:]
    private var recentWords: (at: ContinuousClock.Instant, words: Set<String>)?
    private static let refindInterval: Duration = .milliseconds(500)
    private var handlesPID: pid_t?
    /// The window the latest capture came from, followed while a step is shown.
    private var capturedWindow: AXHandle?
    /// Where the captured window was at capture, and when last read.
    private var captureWindowFrame: CGRect?
    private var lastWindowFrame: CGRect?
    /// A found-again element must be this close to where it was, after window movement.
    private static let refindReach: CGFloat = 60
    /// Password fields in the latest capture, blacked out again when text is re-read.
    private var secureIDs: [String] = []
    /// The element with keyboard focus at the capture, and every element read then, to tell
    /// where focus went since (`FocusChange`).
    private var capturedFocus: AXHandle?
    private var capturedFocusControl: FocusChange.Control?
    private var capturedElements: [AXHandle] = []
    /// For each followed element: its window and nearest scroll area, or whether it sits in
    /// a menu, popover or sheet, which can extend past the window and isn't clipped.
    private var surroundings: [String: Surroundings] = [:]
    private struct Surroundings {
        var window: AXHandle?
        var scrollArea: AXHandle?
        var unclipped = false
    }
    private var enabledAccessibilityFor: Set<pid_t> = []

    public init(
        policy: AppPolicy, input: InputMonitor? = nil, overlayPIDs: Set<pid_t> = [], behindOverlay: FrontmostAppTracker? = nil
    ) {
        self.policy = policy
        self.input = input
        self.overlayPIDs = overlayPIDs.union([ProcessInfo.processInfo.processIdentifier])
        self.behindOverlay = behindOverlay
    }

    public func capture() async throws -> ScreenSnapshot {
        try await captureTimed().snapshot
    }

    /// A capture, with how long its parts took (for the helper, which reports them to the app).
    public func captureTimed() async throws -> (snapshot: ScreenSnapshot, timing: CaptureTiming) {
        let began = ContinuousClock.now
        let target = try frontmostTarget()
        guard !policy.isBlocked(bundleID: target.bundleID) else {
            throw GuidanceError.appBlocked(target.name, bundleID: target.bundleID)
        }
        await enableWebAccessibilityIfNeeded(target)

        guard let window = focusedWindow(of: target), var windowFrame = AXReader.frame(window) else {
            throw GuidanceError.noTargetApp
        }
        // A screenshot taken while the window is being moved or resized would describe a
        // layout that no longer exists by the time the step appears, so wait until it holds still.
        for _ in 0 ..< Self.stillChecks {
            try await Task.sleep(for: Self.stillInterval) // Throws when the session is stopped.
            guard let now = AXReader.frame(window), now != windowFrame else { break }
            windowFrame = now
        }
        let walkStarted = ContinuousClock.now
        var result = walk(target: target, window: window, windowFrame: windowFrame)
        result.fingerprint.combine(AXReader.string(window, "AXTitle"))
        let treeMs = Stopwatch.milliseconds(since: walkStarted)

        // Each step re-reads the setting, so switching OCR in Settings applies immediately.
        let mode = OCRMode(rawValue: UserDefaults.standard.string(forKey: OCRMode.defaultsKey) ?? "") ?? .default
        let runOCR = TextRecognitionPolicy.shouldRun(mode, treeElements: result.elements)

        let captureStarted = ContinuousClock.now
        let secure = try passwordFrames(target: target, marked: result.elements.filter(\.isSecure).map(\.frame), windowFrame: windowFrame)
        var (image, detail) = try await ScreenCapturer.capture(
            pid: target.pid, windowFrame: windowFrame, redacting: secure, fullResolution: runOCR, excluding: overlayPIDs
        )
        let captureMs = Stopwatch.milliseconds(since: captureStarted)

        var elements = result.elements
        var ocrMs = 0
        if let sharp = detail {
            let ocrStarted = ContinuousClock.now
            let text = TextRecognizer.recognize(sharp, globalFrame: image.globalFrame)
            let exposed = PasswordGuard.exposed(in: text)
            if !exposed.isEmpty {
                (image, detail) = try ScreenCapturer.hide(exposed, image: image, detail: sharp)
                Self.logger.info("passwords hidden_by_text=\(exposed.count, privacy: .public)")
            }
            elements = TextRecognitionPolicy.merge(tree: elements, text: PasswordGuard.visible(text, hiding: exposed))
            ocrMs = Stopwatch.milliseconds(since: ocrStarted)
        }
        Self.logger.info("""
        timing tree_ms=\(treeMs, privacy: .public) capture_ms=\(captureMs, privacy: .public) \
        ocr_ms=\(ocrMs, privacy: .public) ocr_mode=\(mode.rawValue, privacy: .public) ocr_ran=\(runOCR, privacy: .public)
        """)

        handles = result.handles
        captured = Dictionary(result.elements.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        lastRefind = [:]
        handlesPID = target.pid
        capturedWindow = AXHandle(element: window)
        captureWindowFrame = windowFrame
        lastWindowFrame = windowFrame
        secureIDs = result.elements.filter(\.isSecure).map(\.id)
        capturedFocus = AXReader.element(target.application.element, "AXFocusedUIElement").map(AXHandle.init)
        capturedFocusControl = capturedFocus.flatMap { AXTreeWalker.control(of: $0.element) }
        capturedElements = Array(result.handles.values)
        surroundings = [:]
        input?.watch(windowFrame)
        input?.watchApp(target.pid)
        let snapshot = ScreenSnapshot(
            appName: target.name, bundleID: target.bundleID, windowTitle: AXReader.string(window, "AXTitle"),
            windowFrame: windowFrame, elements: elements, image: image, fingerprint: result.fingerprint.finalize(),
            appVersion: target.version, popups: popupKinds(target: target, window: window)
        )
        let waitMs = max(0, Stopwatch.milliseconds(since: began) - treeMs - captureMs - ocrMs)
        return (snapshot, CaptureTiming(treeMs: treeMs, captureMs: captureMs, ocrMs: ocrMs, waitMs: waitMs))
    }

    public func currentFingerprint() async -> Int? {
        guard let target = try? frontmostTarget(), let window = focusedWindow(of: target),
              let frame = AXReader.frame(window)
        else { return nil }
        var result = walk(target: target, window: window, windowFrame: frame)
        result.fingerprint.combine(AXReader.string(window, "AXTitle"))
        return result.fingerprint.finalize()
    }

    public func currentScreenState() async -> ScreenState? {
        guard let target = try? frontmostTarget(), target.pid == handlesPID, let window = focusedWindow(of: target),
              let frame = AXReader.frame(window)
        else { return nil }
        var result = walk(target: target, window: window, windowFrame: frame)
        let title = AXReader.string(window, "AXTitle")
        result.fingerprint.combine(title)
        let controls = ScreenChange.controls(of: result.elements)
        return ScreenState(
            controls: controls, popups: popupKinds(target: target, window: window),
            title: title, focus: focusChange(target: target, current: result.elements, windowFrame: frame),
            fingerprint: result.fingerprint.finalize(), words: ScreenChange.isSparse(controls) ? await screenWords() : nil
        )
    }

    /// The words on screen now, for apps with too few controls (`ScreenChange.isSparse`).
    /// Reading takes 0.1-0.4 s, so a reading is reused for a moment. Nil with OCR turned off.
    private func screenWords() async -> Set<String>? {
        let mode = OCRMode(rawValue: UserDefaults.standard.string(forKey: OCRMode.defaultsKey) ?? "") ?? .default
        guard mode != .off else { return nil }
        if let recent = recentWords, ContinuousClock.now - recent.at < .milliseconds(400) { return recent.words }
        let words = ScreenChange.words(of: await recognizeText().map(\.text))
        recentWords = (.now, words)
        return words
    }

    /// The app's open popups: other windows, and sheets and popovers inside the window, of
    /// the kinds `ScreenChange.popupKind` counts. Context menus are children of the app.
    private func popupKinds(target: Target, window: AXUIElement) -> [String] {
        let app = target.application.element
        let candidates = AXReader.elements(app, "AXWindows").filter { !CFEqual($0, window) }
            + AXReader.elements(window, "AXChildren")
            + AXReader.elements(app, "AXChildren").filter { AXReader.string($0, "AXRole") == "AXMenu" }
        return candidates.compactMap {
            ScreenChange.popupKind(role: AXReader.string($0, "AXRole"), subrole: AXReader.string($0, "AXSubrole"))
        }.sorted()
    }

    /// Decided by the elements themselves, not their labels: a control that renamed itself
    /// is the same element, and only one the app destroyed is gone. When the app rebuilt its
    /// tree, the controls are matched by role, label and position (`FocusChange.decide`).
    private func focusChange(target: Target, current: [UIElementInfo], windowFrame: CGRect) -> FocusChange {
        var evidence = FocusChange.Evidence()
        var role: CFTypeRef?
        evidence.captured = capturedFocusControl
        evidence.capturedAlive = capturedFocus.map {
            AXUIElementCopyAttributeValue($0.element, "AXRole" as CFString, &role) != .invalidUIElement
        }
        let now = AXReader.element(target.application.element, "AXFocusedUIElement")
        evidence.now = now.flatMap(AXTreeWalker.control(of:))
        evidence.nowIsCaptured = now.flatMap { now in capturedFocus.map { CFEqual(now, $0.element) } } ?? false
        evidence.nowExisted = now.map { now in capturedElements.contains { CFEqual(now, $0.element) } } ?? false
        evidence.nowIsControl = now.flatMap { AXReader.string($0, "AXRole") }
            .map { UIElementInfo.actionableRoles.contains($0) || $0 == "AXSecureTextField" } ?? false
        evidence.capturedElements = captured.values.map(FocusChange.Control.init)
        evidence.currentElements = current.map(FocusChange.Control.init)
        if let before = captureWindowFrame {
            evidence.windowMoved = CGPoint(x: windowFrame.minX - before.minX, y: windowFrame.minY - before.minY)
        }
        return FocusChange.decide(evidence)
    }

    public func scrollState() async -> ScrollState { input?.scrollState ?? ScrollState() }

    public func visibleArea(elementID: String) async -> CGRect? {
        guard let handle = handles[elementID] else { return nil }
        let found = surroundings[elementID] ?? Self.surroundings(of: handle.element)
        guard !found.unclipped else {
            surroundings[elementID] = found
            return nil
        }
        guard let window = found.window.flatMap({ AXReader.frame($0.element) }) else {
            surroundings[elementID] = nil // Rebuilt or gone: look again next time.
            return nil
        }
        surroundings[elementID] = found
        guard let scroll = found.scrollArea.flatMap({ AXReader.frame($0.element) }) else { return window }
        let area = window.intersection(scroll)
        return area.isNull ? window : area
    }

    /// The element's own window and its nearest scroll area, found once by walking up.
    private static func surroundings(of element: AXUIElement) -> Surroundings {
        var found = Surroundings()
        var current = element
        for _ in 0 ..< 40 {
            guard let parent = AXReader.element(current, "AXParent") else { break }
            switch AXReader.string(parent, "AXRole") {
            case "AXMenu", "AXPopover", "AXSheet":
                found.unclipped = true
                return found
            case "AXScrollArea" where found.scrollArea == nil:
                found.scrollArea = AXHandle(element: parent)
            case "AXWindow":
                found.window = AXHandle(element: parent)
                return found
            case "AXApplication":
                found.unclipped = true
                return found
            default:
                break
            }
            current = parent
        }
        found.unclipped = true // No window found above it, so nothing to clip to.
        return found
    }

    public func currentControls() async -> Set<String>? {
        guard let target = try? frontmostTarget(), target.pid == handlesPID, let window = focusedWindow(of: target),
              let frame = AXReader.frame(window)
        else { return nil }
        return ScreenChange.controls(of: walk(target: target, window: window, windowFrame: frame).elements)
    }

    public func currentFrame(elementID: String) async -> CGRect? {
        guard let handle = handles[elementID], isGuidedAppInFront else { return nil }
        if let frame = AXReader.frame(handle.element) { return frame }
        return refind(elementID)
    }

    public func currentWindowFrame() async -> CGRect? {
        guard let window = capturedWindow, isGuidedAppInFront else { return nil }
        if let frame = AXReader.frame(window.element) {
            if frame != lastWindowFrame { input?.watch(frame) }
            lastWindowFrame = frame
            return frame
        }
        // The app may have replaced its window object (Electron does this): follow the
        // current one only if it is the same size. A different window means the captured
        // one closed, such as a dialog after Return, so the highlight has nothing to show.
        guard let target = try? frontmostTarget(), target.pid == handlesPID, let replacement = focusedWindow(of: target),
              let frame = AXReader.frame(replacement), let last = lastWindowFrame,
              abs(frame.width - last.width) <= 2, abs(frame.height - last.height) <= 2
        else { return nil }
        lastWindowFrame = frame
        input?.watch(frame)
        capturedWindow = AXHandle(element: replacement)
        Self.logger.info("tracking refound=window")
        return frame
    }

    /// Finds an element again after its handle stopped answering: the same role and label,
    /// nearest to where it was. Limited to twice a second, since it reads the whole tree.
    private func refind(_ elementID: String) -> CGRect? {
        guard let old = captured[elementID], ContinuousClock.now - (lastRefind[elementID] ?? .now - .seconds(1)) >= Self.refindInterval,
              let target = try? frontmostTarget(), target.pid == handlesPID,
              let window = capturedWindow.map(\.element) ?? focusedWindow(of: target), let windowFrame = AXReader.frame(window)
        else { return nil }
        lastRefind[elementID] = .now
        let result = walk(target: target, window: window, windowFrame: windowFrame)
        // Where it should be now: its old place, moved as much as the window moved.
        let moved = captureWindowFrame.map { CGPoint(x: windowFrame.minX - $0.minX, y: windowFrame.minY - $0.minY) } ?? .zero
        let expected = CGPoint(x: old.frame.midX + moved.x, y: old.frame.midY + moved.y)
        func distance(_ element: UIElementInfo) -> CGFloat { hypot(element.frame.midX - expected.x, element.frame.midY - expected.y) }
        let match = result.elements
            .filter { $0.role == old.role && $0.label == old.label && distance($0) <= Self.refindReach }
            .min { distance($0) < distance($1) }
        guard let match, let handle = result.handles[match.id] else { return nil }
        handles[elementID] = handle
        Self.logger.info("tracking refound=element")
        return match.frame
    }

    /// The guided app is frontmost, or Overlay is, because the person is using its panel.
    /// Highlights stay up in both cases, and hide when another app comes forward.
    private var isGuidedAppInFront: Bool {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier, let handlesPID else { return false }
        return pid == handlesPID || overlayPIDs.contains(pid)
    }

    public func recognizeText() async -> [ScreenText] {
        guard let window = capturedWindow, let target = try? frontmostTarget(), target.pid == handlesPID,
              !policy.isBlocked(bundleID: target.bundleID), let frame = AXReader.frame(window.element)
        else { return [] }
        let marked = secureIDs.compactMap { handles[$0].flatMap { AXReader.frame($0.element) } }
        guard let secure = try? passwordFrames(target: target, marked: marked, windowFrame: frame) else { return [] }
        guard let (image, detail) = try? await ScreenCapturer.capture(
            pid: target.pid, windowFrame: frame, redacting: secure, fullResolution: true, excluding: overlayPIDs
        ), let detail else { return [] }
        let text = TextRecognizer.recognize(detail, globalFrame: image.globalFrame)
        return PasswordGuard.visible(text, hiding: PasswordGuard.exposed(in: text))
    }

    /// What to black out before the screenshot is used: the fields the app marks, and the one being
    /// typed in when macOS says secure typing is on. Throws when that field can't be found.
    private func passwordFrames(target: Target, marked: [CGRect], windowFrame: CGRect) throws -> [CGRect] {
        guard IsSecureEventInputEnabled() else { return marked }
        let owner = (CGSessionCopyCurrentDictionary() as? [String: Any])?["kCGSSessionSecureInputPID"] as? Int32
        let focused = AXReader.element(target.application.element, "AXFocusedUIElement").flatMap { element in
            AXReader.string(element, "AXRole").flatMap { role in AXReader.frame(element).map { (role: role, frame: $0) } }
        }
        switch PasswordGuard.secureTyping(
            owner: owner, app: target.pid, bundleID: target.bundleID, marked: marked, focused: focused, window: windowFrame
        ) {
        case .covered: return marked
        case let .hide(frame): return marked + [frame]
        case .stop:
            Self.logger.info("passwords capture_stopped=secure_typing")
            throw GuidanceError.passwordEntry
        }
    }

    public func userInputCount() async -> UInt64 {
        // Input in other apps only, so using Overlay's own panel never counts.
        if let input { return input.inputCount }
        // Counts only: this API can't see which keys or what was clicked.
        let types: [CGEventType] = [.leftMouseDown, .rightMouseDown, .keyDown]
        return types.reduce(0) { $0 + UInt64(CGEventSource.counterForEventType(.combinedSessionState, eventType: $1)) }
    }

    public func lastClick() async -> UserClick? { input?.lastClick }

    private func frontmostTarget() throws -> Target {
        let front = NSWorkspace.shared.frontmostApplication
        guard let pid = AppToRead.choose(frontmost: front?.processIdentifier, previous: behindOverlay?.previous, overlay: overlayPIDs),
              let app = pid == front?.processIdentifier ? front : NSRunningApplication(processIdentifier: pid)
        else {
            throw GuidanceError.noTargetApp
        }
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, Self.messagingTimeout)
        let version = app.bundleURL.flatMap { Bundle(url: $0) }?
            .object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
        return Target(
            pid: app.processIdentifier, name: app.localizedName ?? "this app",
            bundleID: app.bundleIdentifier ?? "", version: version, application: AXHandle(element: element)
        )
    }

    private func focusedWindow(of target: Target) -> AXUIElement? {
        AXReader.element(target.application.element, "AXFocusedWindow")
            ?? AXReader.element(target.application.element, "AXMainWindow")
    }

    private func walk(target: Target, window: AXUIElement, windowFrame: CGRect) -> AXTreeWalker.Result {
        let app = target.application.element
        var roots: [(element: AXUIElement, clip: CGRect?)] = [(window, windowFrame)]
        if let menuBar = AXReader.element(app, "AXMenuBar") { roots.append((menuBar, nil)) }
        // Popovers and context menus are separate from the focused window.
        for extra in AXReader.elements(app, "AXWindows") where AXReader.string(extra, "AXSubrole") != "AXStandardWindow" {
            if !CFEqual(extra, window) { roots.append((extra, AXReader.frame(extra))) }
        }
        for child in AXReader.elements(app, "AXChildren") where AXReader.string(child, "AXRole") == "AXMenu" {
            roots.append((child, nil))
        }
        return walker.walk(roots: roots)
    }

    /// Electron and Chromium apps (Slack, VS Code, Chrome) build their
    /// accessibility tree only when asked, and it arrives shortly after.
    private func enableWebAccessibilityIfNeeded(_ target: Target) async {
        guard enabledAccessibilityFor.insert(target.pid).inserted else { return }
        let app = target.application.element
        if AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
            try? await Task.sleep(for: .milliseconds(600))
        } else if AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue) == .success {
            try? await Task.sleep(for: .milliseconds(600))
        }
    }
}
