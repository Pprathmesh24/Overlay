import AVFoundation
import OverlayCore
import os

/// Says steps aloud with Apple's voices: nothing to download, about 10 MB of memory.
@MainActor
public final class SystemSpeaker: SpeechOutput {
    public struct Voice: Identifiable, Hashable, Sendable {
        public let id: String
        public let name: String
        /// Region and quality, such as "British English · Premium".
        public let detail: String
    }

    private let synthesizer = AVSpeechSynthesizer()
    private let logger = Logger(subsystem: "com.overlay.guide", category: "speech")
    /// The sample from Settings is playing, not a step.
    private var previewing = false
    private let progress = SpeechProgressDelegate()
    /// Progress of the lines given a number in `speak(_:voice:line:)`.
    public var onProgress: (Int, SpeechProgress) -> Void = { _, _ in }

    public init() {
        synthesizer.delegate = progress
        progress.onProgress = { [weak self] line, progress in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.onProgress(line, progress) } }
        }
    }

    public func speak(_ text: String) {
        speak(text, voice: SpokenStepSettings.chosenVoice)
    }

    /// Speaks in the given Apple voice; a natural voice's id falls back to the default Apple one.
    /// With `line`, its start and end are reported to `onProgress`.
    public func speak(_ text: String, voice id: String, line: Int? = nil) {
        previewing = false
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.voice(id)
        if let line { progress.track(utterance, line: line) }
        synthesizer.speak(utterance)
        logger.info("speech started chars=\(text.count, privacy: .public)")
    }

    public func stop() {
        guard synthesizer.isSpeaking else { return }
        synthesizer.stopSpeaking(at: .immediate)
        logger.info("speech stopped")
    }

    /// The first utterance in a process takes about 4 s to start (measured in the voice
    /// spike); rendering a short one silently at launch moves that cost out of the first step.
    public func warmUp() {
        let utterance = AVSpeechUtterance(string: "Ready.")
        utterance.voice = Self.chosenVoice()
        let start = ContinuousClock.now
        let logger = logger
        synthesizer.write(utterance) { @Sendable buffer in
            guard let pcm = buffer as? AVAudioPCMBuffer, pcm.frameLength == 0 else { return }
            let elapsed = (ContinuousClock.now - start).components
            logger.info("speech warmed ms=\(elapsed.seconds * 1000 + elapsed.attoseconds / 1_000_000_000_000_000, privacy: .public)")
        }
    }

    /// Plays a short sample in the given voice, for the picker in Settings.
    public func preview(voice id: String) {
        stop()
        let utterance = AVSpeechUtterance(string: "Click the blue Save button at the top right to keep your changes.")
        utterance.voice = Self.voice(id)
        synthesizer.speak(utterance)
        previewing = true
    }

    /// Settings closed: stop the sample, but never a step being said.
    public func stopPreview() {
        if previewing { stop() }
        previewing = false
    }

    /// The voice picked in Settings, or the default; falls back to the system's English voice
    /// when the chosen one was removed.
    static func chosenVoice() -> AVSpeechSynthesisVoice? { voice(SpokenStepSettings.chosenVoice) }

    static func voice(_ id: String) -> AVSpeechSynthesisVoice? {
        AVSpeechSynthesisVoice(identifier: id)
            ?? AVSpeechSynthesisVoice(identifier: SpokenStepSettings.fallbackVoice)
            ?? AVSpeechSynthesisVoice(language: "en-GB")
    }

    /// Installed English voices, best quality first. Premium and Enhanced voices appear once
    /// downloaded in System Settings → Accessibility → Spoken Content.
    public static func englishVoices() -> [Voice] {
        let regions = Locale(identifier: "en")
        return AVSpeechSynthesisVoice.speechVoices()
            .filter { $0.language.hasPrefix("en") && !$0.identifier.contains("eloquence") && !$0.voiceTraits.contains(.isNoveltyVoice) }
            .sorted { ($0.quality.rawValue, $1.name) > ($1.quality.rawValue, $0.name) }
            .map { voice in
                let region = regions.localizedString(forIdentifier: voice.language) ?? voice.language
                let quality = switch voice.quality {
                case .premium: "Premium"
                case .enhanced: "Enhanced"
                default: "Standard"
                }
                return Voice(id: voice.identifier, name: voice.name, detail: "\(region) · \(quality)")
            }
    }
}

/// Tells when Apple's voice starts and ends each numbered line. Called on the synthesizer's
/// thread; utterances without a number (the warm-up, samples) are ignored.
private final class SpeechProgressDelegate: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
    private let lines = OSAllocatedUnfairLock<[ObjectIdentifier: Int]>(initialState: [:])
    /// Set once, before the first line.
    var onProgress: @Sendable (Int, SpeechProgress) -> Void = { _, _ in }

    func track(_ utterance: AVSpeechUtterance, line: Int) {
        let key = ObjectIdentifier(utterance)
        lines.withLock { $0[key] = line }
    }

    func speechSynthesizer(_: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        report(utterance, .started, ended: false)
    }

    func speechSynthesizer(_: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        report(utterance, .finished, ended: true)
    }

    func speechSynthesizer(_: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        report(utterance, .finished, ended: true)
    }

    private func report(_ utterance: AVSpeechUtterance, _ progress: SpeechProgress, ended: Bool) {
        let key = ObjectIdentifier(utterance)
        guard let line = lines.withLock({ ended ? $0.removeValue(forKey: key) : $0[key] }) else { return }
        onProgress(line, progress)
    }
}
