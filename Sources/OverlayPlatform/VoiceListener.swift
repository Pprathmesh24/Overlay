@preconcurrency import AVFoundation
import OverlayCore
import os
import Speech

/// Hears the person, on this Mac only: while ⌃⌥Space is held, and, when turned on, after the
/// wake word. Audio is kept in memory for half a second at most and is never sent or saved;
/// what's heard goes to `onEvent` and is never logged.
///
/// The wake word works as measured in the spike: a loudness gate with a noise floor that
/// follows the room opens Apple's on-device recognizer only while someone speaks (about 0.3%
/// CPU in a quiet room), with the last half second kept so the word's start isn't lost.
public final class VoiceListener: @unchecked Sendable {
    public enum Event: Sendable {
        /// The wake word was heard, or holding started: stop talking and show it's listening.
        case listening
        /// What's been heard so far of the request.
        case partial(String)
        /// The request as finally heard; empty when nothing was said.
        case heard(String)
        /// Stopped listening without a request, such as the wake word alone and then silence.
        case nothing
    }

    /// Called from the audio and recognition threads.
    public var onEvent: @Sendable (Event) -> Void = { _ in }

    private enum Mode { case off, wake, hold }

    private struct Utterance {
        let id: Int
        let request: SFSpeechAudioBufferRecognitionRequest
        var task: SFSpeechRecognitionTask?
        /// Hold, or a command right after the wake word alone: no wake word needed.
        let direct: Bool
        var woke = false
        var lastVoice = ContinuousClock.now
        let started = ContinuousClock.now
        /// When the wake word was heard: the request gets its full time from then.
        var wokeAt: ContinuousClock.Instant?
        var ending = false
        /// Every phrase heard so far; the recognizer forgets them after a pause.
        var heard = HeardPhrases()
        /// The request: what was said after the wake word, without Overlay's own words.
        var latest = ""
        var delivered = false
        var peak: Float = 0
        /// Another app was playing sound when it started: the wake word must be heard almost
        /// exactly, so a show's dialogue doesn't wake Overlay (0.12.9).
        var soundPlaying = false
    }

    private struct State {
        var mode = Mode.off
        var wakeEnabled = false
        var wakeWord = WakeWord.word
        var engine: AVAudioEngine?
        var preRoll: [AVAudioPCMBuffer] = []
        var preRollFrames: AVAudioFrameCount = 0
        var noiseFloor: Float = 0.005
        var utterance: Utterance?
        var nextID = 0
        /// After the wake word alone, the next thing said is the request.
        var awaitingUntil: ContinuousClock.Instant?
        /// Overlay's last lines, to tell its own voice apart if the microphone hears it.
        var ownLines: [String] = []
        /// Apple's echo cancellation is on: what the Mac plays is taken out of the microphone.
        var echoCancelling = false
        /// Wanted while Overlay guides and may talk; it costs about 13% CPU on an M1, so the
        /// wake word alone listens with the plain microphone (under 1%).
        var wantEchoCancelling = false
        /// This Mac's microphone couldn't do it once: don't keep trying.
        var echoCancellingFailed = false
        var switching = false
        /// Watches the engine for a new microphone or headset.
        var observer: (any NSObjectProtocol)?
    }

    private static let preRollSeconds = 0.5
    private static let quietToEnd: Duration = .seconds(1)
    private static let longestUtterance: Duration = .seconds(12)
    private static let awaitAfterWake: Duration = .seconds(6)

    private let state = OSAllocatedUnfairLock(uncheckedState: State())
    private let recognizer: SFSpeechRecognizer?
    private let logger = Logger(subsystem: "com.overlay.guide", category: "voice")

    public init() {
        let local = SFSpeechRecognizer(locale: Locale.current)
        recognizer = local?.supportsOnDeviceRecognition == true ? local : SFSpeechRecognizer(locale: Locale(identifier: "en-US"))
        recognizer?.defaultTaskHint = .dictation
    }

    // MARK: Permissions

    public static var hasPermissions: Bool {
        AVCaptureDevice.authorizationStatus(for: .audio) == .authorized && SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    /// Asks for the microphone, then speech recognition. Calls back on any thread.
    public static func requestPermissions(_ done: @escaping @Sendable (Bool) -> Void) {
        AVCaptureDevice.requestAccess(for: .audio) { @Sendable microphone in
            SFSpeechRecognizer.requestAuthorization { @Sendable speech in
                done(microphone && speech == .authorized)
            }
        }
    }

    public var isAvailable: Bool { recognizer?.supportsOnDeviceRecognition == true }

    /// Echo cancellation on while Overlay guides, off when idle. The microphone switches only
    /// between utterances, never while the person is talking.
    public func setEchoCancelling(_ on: Bool) {
        state.withLockUnchecked { $0.wantEchoCancelling = on }
    }

    /// Overlay started saying this line. Kept in memory only, never logged.
    public func overlaySaid(_ line: String) {
        state.withLockUnchecked { state in
            state.ownLines = Array((state.ownLines + [line]).suffix(2))
        }
    }

    // MARK: Control

    /// Turns listening for the wake word on or off; the microphone is open only while it's
    /// on or while holding.
    public func setWakeWord(enabled: Bool, word: String) {
        let mode = state.withLockUnchecked { state -> Mode in
            state.wakeEnabled = enabled
            state.wakeWord = word
            if state.mode != .hold { state.mode = enabled ? .wake : .off }
            return state.mode
        }
        if mode == .off { stopEngine() } else { startEngine() }
    }

    /// The person closed or stopped Overlay (0.12.6): what's being heard now, and the request
    /// awaited after the wake word alone, are dropped, so nothing said afterwards starts a
    /// task. On 2026-12-01 a request heard 3 seconds after closing did, and its spoken answer
    /// ended up in what the person was dictating to another app. Only the wake word or the
    /// shortcut starts listening again.
    public func dropListening() {
        let dropped = state.withLockUnchecked { state -> Utterance? in
            state.awaitingUntil = nil
            guard state.mode != .hold, let utterance = state.utterance else { return nil }
            state.utterance = nil
            return utterance
        }
        guard let dropped else { return }
        dropped.task?.cancel()
        dropped.request.endAudio()
        logger.info("voice dropped reason=closed")
    }

    /// The shortcut is held: everything said until `endHold` is the request.
    public func beginHold() {
        guard Self.hasPermissions, isAvailable else {
            logger.error("voice unavailable permissions=\(Self.hasPermissions, privacy: .public) on_device=\(self.isAvailable, privacy: .public)")
            return onEvent(.nothing)
        }
        let previous = state.withLockUnchecked { state -> Utterance? in
            state.mode = .hold
            state.awaitingUntil = nil
            defer { state.utterance = nil }
            return state.utterance
        }
        previous?.task?.cancel()
        startEngine()
        startUtterance(direct: true)
        logger.info("voice hold started")
        onEvent(.listening)
    }

    /// The shortcut was released: finish hearing and deliver what was said.
    public func endHold() {
        let utterance = state.withLockUnchecked { state -> Utterance? in
            state.mode = state.wakeEnabled ? .wake : .off
            state.utterance?.ending = true
            return state.utterance
        }
        utterance?.request.endAudio()
        // The final result normally follows within a second; never leave the person waiting.
        if let id = utterance?.id {
            Task.detached { [self] in
                try? await Task.sleep(for: .seconds(2))
                finish(id: id)
            }
        }
        if state.withLockUnchecked({ $0.mode }) == .off, utterance == nil { stopEngine() }
    }

    // MARK: Audio

    /// Opens the microphone with Apple's echo cancellation (as FaceTime uses), which takes
    /// everything the Mac plays out of what it hears: Overlay's own voice, a video, a game. In
    /// the spike it cut Overlay's line from 24 recognized words to none. When a microphone
    /// can't do it, the plain microphone is used, and Overlay's own words are recognized by text.
    private func startEngine(echoCancelling wanted: Bool? = nil) {
        let (engine, echoCancelling) = state.withLockUnchecked { state -> (AVAudioEngine?, Bool) in
            guard state.engine == nil else { return (nil, false) }
            let engine = AVAudioEngine()
            state.engine = engine
            return (engine, wanted ?? (state.wantEchoCancelling && !state.echoCancellingFailed))
        }
        guard let engine else { return }
        let input = engine.inputNode
        if echoCancelling {
            _ = engine.outputNode // Echo cancellation pairs the microphone with the output.
            do {
                try input.setVoiceProcessingEnabled(true)
                // Leave other apps' sound (a game, a video) as loud as it was.
                input.voiceProcessingOtherAudioDuckingConfiguration =
                    AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
            } catch {
                return retryWithoutEchoCancelling(engine, reason: "enable")
            }
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            if echoCancelling { return retryWithoutEchoCancelling(engine, reason: "format") }
            logger.error("voice no_input_device")
            state.withLockUnchecked { $0.engine = nil }
            return
        }
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { @Sendable [weak self] buffer, _ in
            self?.process(buffer)
        }
        // Another microphone or headset was connected: start again with its format. Starting
        // echo cancellation can report a change too, while the engine keeps running.
        let center = NotificationCenter.default
        let observer = center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { @Sendable [weak self] _ in
            guard let self, state.withLockUnchecked({ $0.engine?.isRunning == false }) else { return }
            stopEngine()
            if state.withLockUnchecked({ $0.mode != .off }) { startEngine() }
        }
        state.withLockUnchecked { $0.observer = observer }
        do {
            engine.prepare()
            try engine.start()
            state.withLockUnchecked { $0.echoCancelling = echoCancelling }
            logger.info("voice microphone on echo_cancel=\(echoCancelling, privacy: .public) channels=\(format.channelCount, privacy: .public)")
        } catch {
            input.removeTap(onBus: 0)
            if echoCancelling { return retryWithoutEchoCancelling(engine, reason: "start") }
            logger.error("voice engine_failed type=\(String(describing: type(of: error)), privacy: .public)")
            state.withLockUnchecked { $0.engine = nil }
        }
    }

    private func retryWithoutEchoCancelling(_ engine: AVAudioEngine, reason: String) {
        logger.error("voice echo_cancel_failed step=\(reason, privacy: .public)")
        state.withLockUnchecked { $0.echoCancellingFailed = true }
        if let observer = state.withLockUnchecked({ state in defer { state.observer = nil }; return state.observer }) {
            NotificationCenter.default.removeObserver(observer)
        }
        engine.stop()
        try? engine.inputNode.setVoiceProcessingEnabled(false)
        state.withLockUnchecked { $0.engine = nil }
        startEngine(echoCancelling: false)
    }

    private func stopEngine() {
        let (engine, observer) = state.withLockUnchecked { state -> (AVAudioEngine?, (any NSObjectProtocol)?) in
            defer {
                state.engine = nil
                state.observer = nil
                state.preRoll = []
                state.preRollFrames = 0
            }
            return (state.engine, state.observer)
        }
        if let observer { NotificationCenter.default.removeObserver(observer) }
        guard let engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        logger.info("voice microphone off")
    }

    /// Runs on the audio thread for every ~20 ms of sound.
    private func process(_ buffer: AVAudioPCMBuffer) {
        guard let copy = Self.copy(buffer) else { return }
        let level = Self.loudness(copy)
        switchEchoCancellingIfIdle()
        enum Next { case none, open(direct: Bool), end(SFSpeechAudioBufferRecognitionRequest) }
        let (request, next) = state.withLockUnchecked { state -> (SFSpeechAudioBufferRecognitionRequest?, Next) in
            // The last half second, so a request opened now still hears the word's start.
            state.preRoll.append(copy)
            state.preRollFrames += copy.frameLength
            let keep = AVAudioFrameCount(copy.format.sampleRate * Self.preRollSeconds)
            while state.preRollFrames > keep, let first = state.preRoll.first {
                state.preRoll.removeFirst()
                state.preRollFrames -= first.frameLength
            }
            let speaking = level > max(state.noiseFloor * 3, 0.008)
            if !speaking { state.noiseFloor = state.noiseFloor * 0.995 + level * 0.005 }
            guard var utterance = state.utterance else {
                guard state.mode == .wake, speaking else { return (nil, .none) }
                let awaiting = state.awaitingUntil.map { ContinuousClock.now < $0 } ?? false
                state.awaitingUntil = nil
                return (nil, .open(direct: awaiting))
            }
            if speaking { utterance.lastVoice = .now }
            utterance.peak = max(utterance.peak, level)
            let quiet = ContinuousClock.now - utterance.lastVoice > Self.quietToEnd
            let tooLong = ContinuousClock.now - (utterance.wokeAt ?? utterance.started) > Self.longestUtterance
            // A held shortcut ends when it's released; otherwise a second of quiet ends it.
            if !utterance.ending, state.mode != .hold || !utterance.direct, quiet || tooLong {
                utterance.ending = true
                state.utterance = utterance
                return (nil, .end(utterance.request))
            }
            state.utterance = utterance
            return (utterance.ending ? nil : utterance.request, .none)
        }
        request?.append(copy)
        switch next {
        case .none: break
        case let .open(direct): startUtterance(direct: direct)
        case let .end(request): request.endAudio()
        }
        if case .none = next, state.withLockUnchecked({ $0.mode == .wake && $0.awaitingUntil.map { ContinuousClock.now > $0 } ?? false }) {
            state.withLockUnchecked { $0.awaitingUntil = nil }
            onEvent(.nothing)
        }
    }

    /// Restarts the microphone with or without echo cancellation, as wanted, once nobody is
    /// talking to Overlay. Off the audio thread: an engine can't be stopped from its own tap.
    private func switchEchoCancellingIfIdle() {
        let needed = state.withLockUnchecked { state -> Bool in
            let wanted = state.wantEchoCancelling && !state.echoCancellingFailed
            guard !state.switching, state.engine != nil, state.utterance == nil, state.awaitingUntil == nil,
                  state.echoCancelling != wanted else { return false }
            state.switching = true
            return true
        }
        guard needed else { return }
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            stopEngine()
            if state.withLockUnchecked({ $0.mode != .off }) { startEngine() }
            state.withLockUnchecked { $0.switching = false }
        }
    }

    /// Opens a recognition request, fed first with the half second before now.
    private func startUtterance(direct: Bool) {
        guard let recognizer, recognizer.isAvailable else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true // Never sent anywhere.
        request.shouldReportPartialResults = true
        request.addsPunctuation = false
        let soundPlaying = !direct && OtherSound.isPlaying()
        let (id, preRoll, word) = state.withLockUnchecked { state -> (Int, [AVAudioPCMBuffer], String) in
            state.nextID += 1
            state.utterance = Utterance(id: state.nextID, request: request, direct: direct, soundPlaying: soundPlaying)
            return (state.nextID, state.preRoll, state.wakeWord)
        }
        request.contextualStrings = [word, "next", "show me again", "wrong spot"]
        preRoll.forEach(request.append)
        let task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
            // The recognizer times the words once a phrase is over; the next result starts a new one.
            let ended = result.map { $0.isFinal || $0.bestTranscription.segments.contains { $0.duration > 0 } } ?? false
            self?.recognized(id: id, text: result?.bestTranscription.formattedString, phraseEnded: ended,
                             isFinal: result?.isFinal ?? false, failed: error != nil)
        }
        state.withLockUnchecked { state in
            if state.utterance?.id == id { state.utterance?.task = task } else { task.cancel() }
        }
    }

    private func recognized(id: Int, text: String?, phraseEnded: Bool, isFinal: Bool, failed: Bool) {
        enum Out { case none, wake(String, soundPlaying: Bool), partial(String) }
        let out = state.withLockUnchecked { state -> Out in
            guard var utterance = state.utterance, utterance.id == id, !utterance.delivered, let text else { return .none }
            utterance.heard.update(text, phraseEnded: phraseEnded)
            let phrases = utterance.heard.phrases
            let request: String
            if utterance.direct {
                request = OwnVoice.strip(phrases, lines: state.ownLines).joined(separator: " ")
            } else {
                guard let after = WakeWord.request(in: phrases, wakeWord: state.wakeWord, ownLines: state.ownLines,
                                                   soundPlaying: utterance.soundPlaying) else {
                    state.utterance = utterance
                    return .none
                }
                request = after
            }
            utterance.latest = request
            let firstWake = !utterance.direct && !utterance.woke
            if firstWake { utterance.wokeAt = .now }
            utterance.woke = utterance.woke || !utterance.direct
            state.utterance = utterance
            return firstWake ? .wake(request, soundPlaying: utterance.soundPlaying) : .partial(request)
        }
        switch out {
        case .none: break
        case let .wake(request, soundPlaying):
            logger.info("voice wake heard sound_playing=\(soundPlaying, privacy: .public)")
            onEvent(.listening)
            if !request.isEmpty { onEvent(.partial(request)) }
        case let .partial(request): onEvent(.partial(request))
        }
        if isFinal || failed { finish(id: id) }
    }

    /// Delivers the request once, or nothing when the wake word wasn't said.
    private func finish(id: Int) {
        let done = state.withLockUnchecked { state -> Utterance? in
            guard var utterance = state.utterance, utterance.id == id, !utterance.delivered else { return nil }
            utterance.delivered = true
            state.utterance = nil
            // The wake word alone: the next thing said is the request.
            if !utterance.direct, utterance.woke, utterance.latest.isEmpty {
                state.awaitingUntil = .now + Self.awaitAfterWake
            }
            return utterance
        }
        guard let done else { return }
        done.task?.cancel()
        if state.withLockUnchecked({ $0.mode == .off }) { stopEngine() }
        let elapsed = (ContinuousClock.now - done.started).components
        let heardMs = Int(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000)
        if done.direct || done.woke {
            let words = done.latest.split(separator: " ").count
            logger.info("""
            voice heard words=\(words, privacy: .public) phrases=\(done.heard.phrases.count, privacy: .public) \
            ms=\(heardMs, privacy: .public) direct=\(done.direct, privacy: .public) peak=\(done.peak, format: .fixed(precision: 3), privacy: .public)
            """)
            if !done.latest.isEmpty || done.direct { onEvent(.heard(done.latest)) }
        } else {
            // Numbers only, never the words: whether the wake word was nearly heard.
            let phrases = done.heard.phrases
            let words = phrases.reduce(0) { $0 + $1.split(separator: " ").count }
            let closest = WakeWord.closestDistance(in: phrases, wakeWord: state.withLockUnchecked { $0.wakeWord }) ?? -1
            logger.info("""
            voice not_woken words=\(words, privacy: .public) ms=\(heardMs, privacy: .public) \
            closest=\(closest, privacy: .public) peak=\(done.peak, format: .fixed(precision: 3), privacy: .public) \
            sound_playing=\(done.soundPlaying, privacy: .public)
            """)
        }
    }

    private static func loudness(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for index in 0 ..< Int(buffer.frameLength) { sum += samples[index] * samples[index] }
        return (sum / Float(buffer.frameLength)).squareRoot()
    }

    /// A mono copy of the first channel. With echo cancellation the microphone reports every
    /// microphone of the array (7 on a MacBook Pro); the cleaned voice is the first.
    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let mono = AVAudioFormat(standardFormatWithSampleRate: buffer.format.sampleRate, channels: 1),
              let copy = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength),
              let from = buffer.floatChannelData?[0], let to = copy.floatChannelData?[0]
        else { return nil }
        copy.frameLength = buffer.frameLength
        to.update(from: from, count: Int(buffer.frameLength))
        return copy
    }
}
