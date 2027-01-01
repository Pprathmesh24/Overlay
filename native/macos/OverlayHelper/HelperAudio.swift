import AppKit
import os
import OverlayCore
import OverlayPlatform

/// The microphone side of the one audio path: the wake word, holding the shortcut, and lowering
/// other sound while the person talks, as `AppController` does in the Swift app. What's heard
/// goes to the app as `voice` events and is never logged.
@MainActor
final class HelperVoice {
    let listener = VoiceListener()
    var onEvent: (VoiceEventData) -> Void = { _ in }
    private let ducker = MediaDucker()
    private var lowering: Task<Void, Never>?
    /// Never leaves the sound lowered if the end of what the person said is somehow missed.
    private var talkingTimeout: Task<Void, Never>?
    /// What the app asked for; the microphone opens only once voice permissions are granted.
    private var wakeWord = (enabled: false, word: WakeWord.word)
    private let logger = Logger(subsystem: "com.overlay.guide", category: "helper")

    init() {
        // In order on the main queue: a request's words never arrive after its end.
        listener.onEvent = { [weak self] event in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.handle(event) } }
        }
    }

    /// False when it's wanted on but the microphone or speech recognition isn't allowed yet; it
    /// starts by itself once they are (`permissionsChanged`).
    func setWakeWord(enabled: Bool, word: String) -> Bool {
        wakeWord = (enabled, word)
        applyWakeWord()
        return !enabled || VoiceListener.hasPermissions
    }

    func permissionsChanged() { applyWakeWord() }

    private func applyWakeWord() {
        listener.setWakeWord(enabled: wakeWord.enabled && VoiceListener.hasPermissions, word: wakeWord.word)
    }

    /// The panel closed: what's being heard is dropped, so nothing said afterwards starts a task
    /// (0.12.6), and the sound comes back, as when the Swift app's panel closes. The wake word
    /// keeps listening if it's on.
    func drop() {
        listener.dropListening()
        stopLowering()
    }

    /// Puts the sound back at once, when the helper exits.
    func restoreSound() {
        lowering?.cancel()
        talkingTimeout?.cancel()
        ducker.restoreNow()
    }

    private func handle(_ event: VoiceListener.Event) {
        switch event {
        case .listening:
            NSSound(named: "Tink")?.play()
            // After the Tink, so the person still hears that Overlay is listening.
            lowering?.cancel()
            lowering = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(300))
                guard !Task.isCancelled else { return }
                self?.ducker.lower()
            }
            talkingTimeout?.cancel()
            talkingTimeout = Task { [weak self] in
                try? await Task.sleep(for: .seconds(20))
                guard !Task.isCancelled else { return }
                self?.stopLowering()
            }
            onEvent(VoiceEventData(.listening))
        case let .partial(text):
            onEvent(VoiceEventData(.partial, text: text))
        case let .heard(text):
            stopLowering()
            onEvent(VoiceEventData(.heard, text: text))
        case .nothing:
            stopLowering()
            onEvent(VoiceEventData(.nothing))
        }
    }

    private func stopLowering() {
        talkingTimeout?.cancel()
        lowering?.cancel()
        ducker.restore()
    }
}

/// Overlay's voice: says the app's lines, tells the listener each one (so the microphone doesn't
/// take Overlay's own voice for a request), and answers each `speech.say` once its line is heard.
@MainActor
final class HelperSpeech {
    /// A line that hasn't started by then is answered with an error; it may still play later.
    private static let startLimit: Duration = .seconds(20)

    private let speaker = NaturalSpeaker()
    private let listener: VoiceListener
    private var requests = SpeechRequests()
    private let logger = Logger(subsystem: "com.overlay.guide", category: "helper")
    var onOutput: (SpeechRequests.Output) -> Void = { _ in }
    /// The voice picker's sample, kept out of `speech` events: those are for the app's lines.
    private var previewLine: Int?

    init(listener: VoiceListener) {
        self.listener = listener
        speaker.onProgress = { [weak self] line, progress in self?.progress(line, progress) }
    }

    /// Apple's voice, the fallback, at launch, as the Swift app does. The natural voice loads in
    /// `prepare`, since it holds about 400 MB while loaded.
    func warmUp() { speaker.warmUp() }

    /// The person is about to ask something: load the natural voice while they talk or type.
    func prepare() { speaker.prepare() }

    /// An answer is being worked out: keep the voice quick for the line that follows (a short
    /// unplayed line every 2 s, about 2% of one core, until the next line or for a minute).
    func keepWarm() { speaker.keepWarm() }

    /// Says the line, with key symbols as words ("⌘S" → "Command S"), as the Swift app does.
    /// Returns false when there's nothing to say.
    func say(_ text: String, request id: Int) -> Bool {
        let spoken = StepNarrator.spokenText(text).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !spoken.isEmpty else { return false }
        let line = speaker.say(spoken) // Ends the line before it, which may answer its request.
        listener.overlaySaid(spoken)
        requests.said(line: line, request: id)
        logger.info("speech say id=\(id, privacy: .public) line=\(line, privacy: .public) chars=\(spoken.count, privacy: .public)")
        Task { [weak self] in
            try? await Task.sleep(for: Self.startLimit)
            guard let self else { return }
            let outputs = requests.timedOut(line: line)
            if !outputs.isEmpty { logger.error("speech start_timeout line=\(line, privacy: .public)") }
            outputs.forEach(onOutput)
        }
        return true
    }

    func stop() { speaker.stop() }

    /// Plays the sample line in that voice, as the Swift Settings' Preview button does: it stops
    /// whatever is being said.
    func preview(voice id: String) {
        previewLine = speaker.preview(voice: id)
        logger.info("speech preview natural=\(SpokenStepSettings.naturalVoice(id) != nil, privacy: .public)")
    }

    /// Stops the sample, never a line the app asked for.
    func stopPreview() { speaker.stopPreview() }

    private func progress(_ line: Int, _ progress: SpeechProgress) {
        if line == previewLine {
            if progress != .started { previewLine = nil }
            if progress == .failed { logger.error("speech preview_failed") }
            return
        }
        if progress == .failed { logger.error("speech failed line=\(line, privacy: .public)") }
        requests.progress(line: line, progress).forEach(onOutput)
    }
}
