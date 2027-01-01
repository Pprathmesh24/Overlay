import AppKit
import CoreGraphics
import os
import OverlayCore
import OverlayPlatform

/// Answers the Electron app's requests (`native/PROTOCOL.md`) with the Swift app's own classes:
/// `SystemPerceiver` reads the screen, `VoiceListener` hears, `NaturalSpeaker` speaks,
/// `MediaDucker` lowers other sound, `GlobalHotKey` reports ⌃⌥Space. Every request is answered
/// exactly once. Logs carry ids, counts, timings and bundle ids only.
@MainActor
final class Helper: NSObject, NSApplicationDelegate {
    /// The running helper, for what reaches it from outside the main actor (stdout closing, signals).
    private(set) static weak var current: Helper?
    private static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.20.0"

    private let logger = Logger(subsystem: "com.overlay.guide", category: "helper")
    private let output: HelperOutput
    private let overlayPIDs: Set<pid_t>
    /// The app in front before Overlay, read if the Electron app comes in front (`AppToRead`).
    private let behindOverlay: FrontmostAppTracker
    private let perceiver: SystemPerceiver
    /// Counts clicks and key presses in other apps (never which keys, never what was clicked),
    /// for `input.state`; Overlay's own processes don't count.
    private let input: InputMonitor
    /// The latest capture's screen, which `screen.check` compares with. In memory only.
    private var captured: ScreenState?
    /// The microphone and the voice are made on first use or after `hello` is answered
    /// (`warmUpAfterHello`): making them loads speech frameworks, which held up `hello`.
    private var voiceStorage: HelperVoice?
    private var speechStorage: HelperSpeech?
    private var hotKey: GlobalHotKey?
    private var drawKey: GlobalHotKey?
    private var keyDown = false
    private var drawKeyDown = false
    private var capturing = false
    /// The latest permissions seen, to tell the app when they change; read first 2 s after launch.
    private var permissions: HelperPermissions?
    private var finishing = false
    private let launched: ContinuousClock.Instant
    private var warmedUp = false

    init(launched: ContinuousClock.Instant) {
        self.launched = launched
        output = HelperOutput.claimStandardOutput(onClosed: {
            DispatchQueue.main.async { MainActor.assumeIsolated { Helper.current?.finish(reason: "stdout_closed") } }
        })
        overlayPIDs = OverlayProcesses.helper(own: getpid(), parent: getppid(), environment: ProcessInfo.processInfo.environment)
        behindOverlay = FrontmostAppTracker(overlayPIDs: overlayPIDs)
        input = InputMonitor(ignoring: overlayPIDs)
        perceiver = SystemPerceiver(
            policy: AppConfiguration.policy, input: input, overlayPIDs: overlayPIDs, behindOverlay: behindOverlay
        )
        super.init()
        Self.current = self
    }

    private var voice: HelperVoice {
        if let voiceStorage { return voiceStorage }
        let made = HelperVoice() // Also puts back sound left lowered by a crash.
        made.onEvent = { [weak self] event in self?.voiceEvent(event) }
        voiceStorage = made
        return made
    }

    private var speech: HelperSpeech {
        if let speechStorage { return speechStorage }
        let made = HelperSpeech(listener: voice.listener)
        made.onOutput = { [weak self] output in self?.speechOutput(output) }
        speechStorage = made
        return made
    }

    func applicationDidFinishLaunching(_: Notification) {
        HelperInput.start(
            onLine: { line, arrived in
                DispatchQueue.main.async { MainActor.assumeIsolated { Helper.current?.handle(line, arrived: arrived) } }
            },
            onEnd: { DispatchQueue.main.async { MainActor.assumeIsolated { Helper.current?.finish(reason: "stdin_closed") } } }
        )
        behindOverlay.start()
        input.start()
        hotKey = GlobalHotKey.controlOptionSpace(
            pressed: { [weak self] in self?.hotKeyChanged(.down) }, released: { [weak self] in self?.hotKeyChanged(.up) }
        )
        drawKey = GlobalHotKey.controlOptionD(
            pressed: { [weak self] in self?.drawKeyChanged(.down) }, released: { [weak self] in self?.drawKeyChanged(.up) }
        )
        watchPermissions()
        // The app sends `hello` first; if it doesn't come, warm up anyway.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { MainActor.assumeIsolated { Helper.current?.warmUpAfterHello() } }
        logger.info("""
        helper started version=\(Self.version, privacy: .public) protocol=\(HelperProtocol.version, privacy: .public) \
        overlay_processes=\(self.overlayPIDs.count, privacy: .public) hotkey_status=\(self.hotKey?.status ?? 0, privacy: .public) \
        draw_hotkey_status=\(self.drawKey?.status ?? 0, privacy: .public) \
        ready_ms=\(Stopwatch.milliseconds(since: self.launched), privacy: .public)
        """)
    }

    /// What the Swift app warms at launch (text recognition, Apple's voice, the microphone's
    /// objects), shortly after `hello` is answered. Each step in its own turn of the main queue, so
    /// requests arriving meanwhile are answered in between.
    private func warmUpAfterHello() {
        guard !warmedUp, !finishing else { return }
        warmedUp = true
        Task.detached(priority: .utility) { TextRecognizer.warmUp() }
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard let helper = Helper.current else { return }
                _ = helper.voice
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        guard let helper = Helper.current else { return }
                        helper.speech.warmUp()
                        helper.logger.info("helper warmed ms=\(Stopwatch.milliseconds(since: helper.launched), privacy: .public)")
                    }
                }
            }
        }
    }

    /// Puts the sound back and exits, after writing what was already answered.
    func finish(reason: String) {
        guard !finishing else { return }
        finishing = true
        logger.info("helper exiting reason=\(reason, privacy: .public)")
        speechStorage?.stop()
        voiceStorage?.restoreSound()
        output.flush()
        exit(0)
    }

    // MARK: Requests

    private func handle(_ line: HelperLineReader.Line, arrived: ContinuousClock.Instant) {
        guard !finishing else { return }
        guard case let .line(data) = line else { return logger.error("request dropped reason=too_long") }
        switch HelperRequest.parse(data) {
        case let .unanswerable(reason):
            logger.error("request dropped reason=\(reason, privacy: .public)")
        case let .invalid(id, error):
            fail(id, error)
        case let .request(request):
            dispatch(request, arrived: arrived)
        }
    }

    private func dispatch(_ request: HelperRequest, arrived: ContinuousClock.Instant) {
        let id = request.id
        guard let method = HelperMethod(rawValue: request.method) else {
            return fail(id, HelperError(.unknownMethod, "Unknown method."))
        }
        logger.debug("request id=\(id, privacy: .public) method=\(method.rawValue, privacy: .public)")
        switch method {
        case .hello:
            answer(id, HelperHello(helperVersion: Self.version))
            if !warmedUp { logger.info("helper hello ms=\(Stopwatch.milliseconds(since: self.launched), privacy: .public)") }
            // Half a second later, so the requests the app sends right after `hello` go first.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { MainActor.assumeIsolated { Helper.current?.warmUpAfterHello() } }
        case .permissionsStatus:
            answer(id, Permissions.status)
        case .permissionsRequest:
            guard let params = params(PermissionRequestParams.self, of: request) else { return }
            requestPermission(params.kind)
            answer(id, HelperEmpty())
        case .displaysList:
            answer(id, HelperDisplays(displays: Displays.current()))
        case .capture:
            capture(id, arrived: arrived)
        case .elementFrame:
            guard let params = params(ElementFrameParams.self, of: request) else { return }
            Task {
                let frame = await perceiver.currentFrame(elementID: params.id)
                let visible = frame == nil ? nil : await perceiver.visibleArea(elementID: params.id)
                answer(id, ElementFrameResult(frame: frame.map(HelperFrame.init), visible: visible.map(HelperFrame.init)))
            }
        case .windowFrame:
            Task {
                let frame = await perceiver.currentWindowFrame()
                answer(id, ElementFrameResult(frame: frame.map(HelperFrame.init)))
            }
        case .inputState:
            Task {
                let count = await perceiver.userInputCount()
                answer(id, InputStateResult(count: count, click: await perceiver.lastClick(), scroll: await perceiver.scrollState()))
            }
        case .textRead:
            readText(id)
        case .screenCheck:
            // Params are optional here: without them, the general rule.
            checkScreen(id, use: (try? request.params(ScreenCheckParams.self))?.changeUse ?? .general)
        case .voiceSetWakeWord, .voiceBeginHold, .voiceEndHold, .voiceDrop, .voiceSetEchoCancelling:
            dispatchVoice(method, request)
        case .speechSay:
            guard let params = params(SayParams.self, of: request) else { return }
            // Answered once the line is heard (`speechOutput`).
            if !speech.say(params.text, request: id) { fail(id, HelperError(.badRequest, "params.text is empty.")) }
        case .speechPrepare:
            speech.prepare()
            speech.keepWarm()
            answer(id, HelperEmpty())
        case .speechStop:
            speechStorage?.stop() // Not made yet: nothing is being said.
            answer(id, HelperEmpty())
        case .speechVoices, .speechPreview, .speechStopPreview, .settingsRead, .settingsApply:
            dispatchSettings(method, request)
        case .shutdown:
            answer(id, HelperEmpty())
            finish(reason: "shutdown")
        }
    }

    private func dispatchVoice(_ method: HelperMethod, _ request: HelperRequest) {
        let id = request.id
        let missing = HelperError(.noPermission, "Microphone and speech recognition are both needed.")
        switch method {
        case .voiceSetWakeWord:
            guard let params = params(WakeWordParams.self, of: request) else { return }
            let word = params.word.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !word.isEmpty || !params.enabled else { return fail(id, HelperError(.badRequest, "params.word is empty.")) }
            // Without permission the wish is kept, and listening starts once both are granted.
            let listening = voice.setWakeWord(enabled: params.enabled, word: word.isEmpty ? WakeWord.word : word)
            if listening { answer(id, HelperEmpty()) } else { fail(id, missing) }
        case .voiceBeginHold:
            guard VoiceListener.hasPermissions else { return fail(id, missing) }
            voice.listener.beginHold()
            answer(id, HelperEmpty())
        case .voiceEndHold:
            voice.listener.endHold()
            answer(id, HelperEmpty())
        case .voiceDrop:
            voice.drop()
            answer(id, HelperEmpty())
        case .voiceSetEchoCancelling:
            guard let params = params(EchoCancellingParams.self, of: request) else { return }
            voice.listener.setEchoCancelling(params.on)
            answer(id, HelperEmpty())
        default:
            fail(id, HelperError(.unknownMethod, "Unknown method."))
        }
    }

    /// The Settings requests (`native/PROTOCOL.md` → Settings).
    private func dispatchSettings(_ method: HelperMethod, _ request: HelperRequest) {
        let id = request.id
        switch method {
        case .speechVoices:
            answer(id, HelperSettingsStore.voices())
        case .speechPreview:
            guard let params = params(PreviewParams.self, of: request) else { return }
            guard HelperSettingsStore.voices().ids.contains(params.voice) else {
                return fail(id, HelperError(.badRequest, "params.voice is not a voice on this Mac."))
            }
            speech.preview(voice: params.voice)
            answer(id, HelperEmpty())
        case .speechStopPreview:
            speechStorage?.stopPreview() // Not made yet: no sample is playing.
            answer(id, HelperEmpty())
        case .settingsRead:
            answer(id, HelperSettingsStore.read())
        case .settingsApply:
            guard let params = params(SettingsApplyParams.self, of: request) else { return }
            do {
                let stored = try HelperSettingsStore.apply(params)
                logger.info("settings applied keys=\(stored.joined(separator: ","), privacy: .public)")
                answer(id, HelperEmpty())
            } catch {
                fail(id, error as? HelperError ?? HelperError(.failed, "The settings could not be stored."))
            }
        default:
            fail(id, HelperError(.unknownMethod, "Unknown method."))
        }
    }

    /// Runs off the main actor from start to finish, so other requests and events never wait
    /// for it, and it never waits for them.
    private func capture(_ id: Int, arrived: ContinuousClock.Instant) {
        guard !capturing else { return fail(id, HelperError(.busy, "A capture is already running.")) }
        guard Permissions.hasAccessibility else { return fail(id, HelperError(.noPermission, "Accessibility permission is missing.")) }
        guard Permissions.hasScreenRecording else { return fail(id, HelperError(.noPermission, "Screen Recording permission is missing.")) }
        capturing = true
        let perceiver = perceiver, output = output, logger = logger
        Task.detached(priority: .userInitiated) { [weak self] in
            do {
                let (snapshot, timing) = try await perceiver.captureTimed()
                // Kept before the answer goes, so a `screen.check` sent right after it has a baseline.
                await self?.keepBaseline(ScreenState(capture: snapshot))
                let (line, full) = HelperProtocol.captureLine(id: id, snapshot: snapshot, timing: timing, received: arrived)
                output.send(line)
                logger.info("""
                capture id=\(id, privacy: .public) bundle=\(snapshot.bundleID, privacy: .public) \
                elements=\(snapshot.elements.count, privacy: .public) bytes=\(line.count, privacy: .public) \
                wait_ms=\(timing.waitMs, privacy: .public) tree_ms=\(timing.treeMs, privacy: .public) \
                capture_ms=\(timing.captureMs, privacy: .public) ocr_ms=\(timing.ocrMs, privacy: .public) \
                encode_ms=\(full?.encodeMs ?? -1, privacy: .public) total_ms=\(full?.totalMs ?? -1, privacy: .public)
                """)
            } catch {
                let failure = HelperError(capture: error)
                logger.error("request failed id=\(id, privacy: .public) code=\(failure.code.rawValue, privacy: .public)")
                output.send(HelperProtocol.response(id: id, error: failure))
            }
            await self?.captureEnded()
        }
    }

    private func captureEnded() { capturing = false }

    private func keepBaseline(_ state: ScreenState) { captured = state }

    /// Compares the app's screen now with the latest capture's (`ScreenChange.compare`), as the
    /// Swift app's guidance session does. Logs the verdict only: counts and the rule.
    private func checkScreen(_ id: Int, use: ScreenChange.Use) {
        guard let baseline = captured else { return answer(id, ScreenCheckResult.unreadable) }
        let perceiver = perceiver
        Task {
            guard let current = await perceiver.currentScreenState() else { return answer(id, ScreenCheckResult.unreadable) }
            answer(id, ScreenCheckResult(ScreenChange.compare(baseline, current, use: use), fingerprint: current.fingerprint))
        }
    }

    /// Words on the captured window now (text recognition on this Mac), for placing a highlight
    /// again after a resize or a scroll. Empty when the app isn't in front. Logs the count only.
    private func readText(_ id: Int) {
        let perceiver = perceiver, logger = logger
        Task {
            let started = ContinuousClock.now
            let words = await perceiver.recognizeText()
            answer(id, TextReadResult(words: words))
            logger.info("text read words=\(words.count, privacy: .public) ms=\(Stopwatch.milliseconds(since: started), privacy: .public)")
        }
    }

    private func requestPermission(_ kind: PermissionKind) {
        logger.info("permission request kind=\(kind.rawValue, privacy: .public)")
        switch kind {
        case .accessibility: Permissions.requestAccessibility()
        case .screenRecording: Permissions.requestScreenRecording()
        case .microphone: Permissions.requestMicrophone()
        case .speechRecognition: Permissions.requestSpeechRecognition()
        }
    }

    private func params<Params: Decodable>(_ type: Params.Type, of request: HelperRequest) -> Params? {
        do {
            return try request.params(type)
        } catch {
            fail(request.id, error as? HelperError ?? HelperError(.badRequest, "params could not be read."))
            return nil
        }
    }

    private func answer(_ id: Int, _ result: some Encodable) {
        output.send(HelperProtocol.response(id: id, result: result))
    }

    private func fail(_ id: Int, _ error: HelperError) {
        logger.error("request failed id=\(id, privacy: .public) code=\(error.code.rawValue, privacy: .public)")
        output.send(HelperProtocol.response(id: id, error: error))
    }

    // MARK: Events

    private func send(event name: HelperEventName, _ data: some Encodable) {
        guard let line = try? HelperProtocol.event(name, data: data) else {
            return logger.error("event encode_failed name=\(name.rawValue, privacy: .public)")
        }
        output.send(line)
    }

    /// The app decides what a press means; the helper only says when it went down and up.
    private func hotKeyChanged(_ state: HotKeyEventData.State) {
        guard keyDown != (state == .down) else { return }
        keyDown = state == .down
        // A press opens the panel or starts talking: load the natural voice meanwhile, as the
        // Swift app does when its panel opens.
        if state == .down { speech.prepare() }
        send(event: .hotkey, HotKeyEventData(state: state))
    }

    /// ⌃⌥D down and up: the app draws while it's held.
    private func drawKeyChanged(_ state: HotKeyEventData.State) {
        guard drawKeyDown != (state == .down) else { return }
        drawKeyDown = state == .down
        send(event: .hotkey, HotKeyEventData(key: HelperProtocol.drawHotKey, state: state))
    }

    private func voiceEvent(_ event: VoiceEventData) {
        switch event.type {
        case .listening: speech.prepare()
        case .heard where !(event.text ?? "").isEmpty: speech.keepWarm() // The app is about to ask for an answer.
        default: break
        }
        send(event: .voice, event)
    }

    private func speechOutput(_ output: SpeechRequests.Output) {
        switch output {
        case let .answer(id, error?): fail(id, error)
        case let .answer(id, nil): answer(id, HelperEmpty())
        case let .event(kind): send(event: .speech, SpeechEventData(kind))
        }
    }

    /// Checked every 2 seconds (a few cheap system calls), so the app hears of a permission
    /// given in System Settings, and the wake word starts once the microphone is allowed.
    private func watchPermissions() {
        Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                self?.checkPermissions()
            }
        }
    }

    private func checkPermissions() {
        let now = Permissions.status
        guard let last = permissions else { return permissions = now }
        guard now != last else { return }
        let voiceChanged = now.voice != last.voice
        permissions = now
        logger.info("""
        permissions changed accessibility=\(now.accessibility, privacy: .public) screen=\(now.screenRecording, privacy: .public) \
        microphone=\(now.microphone.rawValue, privacy: .public) speech=\(now.speechRecognition.rawValue, privacy: .public)
        """)
        send(event: .permissions, now)
        if voiceChanged { voiceStorage?.permissionsChanged() } // Not made yet: no wake word was asked for.
    }
}

/// The displays, in global points with the main display's top-left at 0,0.
enum Displays {
    static func current() -> [HelperDisplay] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        let main = CGMainDisplayID()
        // A display mirroring another shows the same picture in the same place, so it's listed once.
        return ids.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.map { id in
            let mode = CGDisplayCopyDisplayMode(id)
            let scale = mode.map { $0.width > 0 ? Double($0.pixelWidth) / Double($0.width) : 1 } ?? 1
            return HelperDisplay(id: String(id), frame: HelperFrame(CGDisplayBounds(id)), scale: scale, isMain: id == main)
        }
    }
}
