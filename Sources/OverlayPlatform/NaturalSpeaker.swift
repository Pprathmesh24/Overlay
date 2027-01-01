@preconcurrency import AVFoundation
import FluidAudio
import OverlayCore
import os

/// Says steps aloud in a natural voice made on this Mac (Paradee, about 400 MB while loaded).
/// The model is loaded only when guidance starts and released after a while without speech.
/// Apple's voice is used while it downloads on first use, or if it can't load. Text is only
/// spoken, never logged or stored.
///
/// Making and playing the audio runs off the main thread (`SpeechPipeline`): when a step
/// appears the main thread is busy drawing the highlight and laying out the panel, and waiting
/// for it delayed the first word by about half a second.
@MainActor
public final class NaturalSpeaker: SpeechOutput {
    static let sample = "Okay, that's open now. The one you want is the Save button, just next to Print."

    public struct Voice: Identifiable, Hashable, Sendable {
        public let id: String
        public let name: String
        public let detail: String
    }

    /// The natural English voices, in the order shown in Settings.
    public static let voices: [Voice] = [
        Voice(id: SpokenStepSettings.naturalPrefix + "af_heart", name: "Heart", detail: "American English · Natural"),
        Voice(id: SpokenStepSettings.naturalPrefix + "bf_isabella", name: "Isabella", detail: "British English · Natural"),
        Voice(id: SpokenStepSettings.naturalPrefix + "am_puck", name: "Puck", detail: "American English · Natural"),
        Voice(id: SpokenStepSettings.naturalPrefix + "bm_fable", name: "Fable", detail: "British English · Natural"),
    ]

    private let fallback = SystemSpeaker()
    private let pipeline = SpeechPipeline()
    private var previewing = false
    /// Each line's progress, by the number `say` returned: `started` once it's heard, then
    /// `finished` (played out, stopped or replaced) or `failed`. For the helper, which tells the
    /// app; the Swift app doesn't need it.
    public var onProgress: (Int, SpeechProgress) -> Void = { _, _ in }
    private var lines = 0
    /// The line being made or said, and whether it has been heard yet.
    private var active: (line: Int, started: Bool)?

    public init() {
        // In order on the main queue, so a line's end never overtakes its start.
        pipeline.onUnavailable = { [weak self] text, line in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.speakWithFallback(text, line: line) } }
        }
        pipeline.onProgress = { [weak self] line, progress in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.progress(line, progress) } }
        }
        fallback.onProgress = { [weak self] line, progress in self?.progress(line, progress) }
    }

    /// The helper's stderr is for crashes only, so FluidAudio's warnings go to the system log alone.
    public static func keepLibraryLogsOffConsole() {
        AppLogger.mirrorsToConsole = false
    }

    /// Warms Apple's voice, the fallback, at launch. The natural voice loads in `prepare`.
    public func warmUp() { fallback.warmUp() }

    /// Starts loading the natural voice when guidance is about to start: the AI takes several
    /// seconds to answer, which hides the load and the first, slower line.
    public func prepare() {
        guard SpokenStepSettings.isEnabled, SpokenStepSettings.naturalVoice(SpokenStepSettings.chosenVoice) != nil else { return }
        pipeline.prepare()
    }

    public func speak(_ text: String) {
        say(text)
    }

    /// Says a line and returns its number, which `onProgress` reports with.
    @discardableResult
    public func say(_ text: String) -> Int {
        let line = speak(text, voice: SpokenStepSettings.chosenVoice)
        previewing = false
        return line
    }

    public func stop() {
        pipeline.stop()
        fallback.stop()
        if let active {
            self.active = nil
            onProgress(active.line, .finished)
        }
    }

    /// Overlay is waiting for the AI's next answer: keeps the voice quick for the line that
    /// follows. Ends at the next `speak` or `stop`.
    public func keepWarm() {
        guard SpokenStepSettings.isEnabled, SpokenStepSettings.naturalVoice(SpokenStepSettings.chosenVoice) != nil else { return }
        pipeline.keepWarm()
    }

    /// Plays a sample in the given voice, for the picker in Settings. Returns its line number,
    /// which `onProgress` reports with.
    @discardableResult
    public func preview(voice id: String) -> Int {
        let line = speak(Self.sample, voice: id)
        previewing = true
        return line
    }

    /// Settings closed: stop the sample, but never a step being said.
    public func stopPreview() {
        if previewing { stop() }
        previewing = false
    }

    @discardableResult
    private func speak(_ text: String, voice id: String) -> Int {
        stop()
        lines += 1
        active = (lines, false)
        if let name = SpokenStepSettings.naturalVoice(id), let voice = ParadeeVoice(rawValue: name) {
            pipeline.say(text, voice: voice, line: lines)
        } else {
            fallback.speak(text, voice: id, line: lines)
        }
        return lines
    }

    /// The natural voice can't be used: Apple's says the line, unless another line replaced it.
    private func speakWithFallback(_ text: String, line: Int) {
        guard active?.line == line else { return }
        fallback.speak(text, voice: SpokenStepSettings.fallbackVoice, line: line)
    }

    /// Progress of an older line, stopped or replaced, is ignored: its end was reported then.
    private func progress(_ line: Int, _ progress: SpeechProgress) {
        guard let current = active, current.line == line else { return }
        switch progress {
        case .started:
            guard !current.started else { return }
            active?.started = true
        case .finished, .failed:
            active = nil
        }
        onProgress(line, progress)
    }
}

/// Makes and plays natural speech away from the main thread. Each line gets a number; `stop`
/// and every new line move it on, so audio made for an older line is never played.
final class SpeechPipeline: @unchecked Sendable {
    /// Released after this long without speaking, to give the memory back.
    static let idleUnload: Duration = .seconds(120)

    /// Called with the text and the line's number when the natural voice can't be used, to say
    /// it another way.
    var onUnavailable: @Sendable (String, Int) -> Void = { _, _ in }
    /// Each line's progress, by the number given to `say`. From any thread; never for a line
    /// that was stopped or replaced.
    var onProgress: @Sendable (Int, SpeechProgress) -> Void = { _, _ in }

    private struct State {
        var line = 0
        var manager: ParadeeManager?
        var loading: Task<ParadeeManager?, Never>?
        var unload: Task<Void, Never>?
        var warming: Task<Void, Never>?
        var engine: AVAudioEngine?
        var player: AVAudioPlayerNode?
        var playing = Playing()
    }

    /// The current line: the caller's number for it, and how much of it is scheduled and played.
    private struct Playing {
        var line = 0
        var number = 0
        var scheduled = 0
        var played = 0
        var allScheduled = false
    }

    /// AVAudioEngine and its player aren't Sendable; every use goes through this lock.
    private let state = OSAllocatedUnfairLock(uncheckedState: State())
    private let logger = Logger(subsystem: "com.overlay.guide", category: "speech")

    func prepare() { _ = loadTask() }

    /// After about 6 s without speaking, the next line took 0.3–0.4 s to make instead of about
    /// 0.06 s (measured on an M1, the same on CPU only, so it's the Mac saving power between
    /// lines). While the AI works on the next step, a short line that isn't played is made every
    /// 2 s, about 2% of one core, so the step's line is quick. Stops after a minute regardless.
    static let warmEvery: Duration = .seconds(2)
    static let warmAtMost: Duration = .seconds(60)

    func keepWarm() {
        let task = Task.detached(priority: .utility) { [self] in
            guard let manager = await loadTask().value else { return }
            let until = ContinuousClock.now + Self.warmAtMost
            while ContinuousClock.now < until {
                try? await Task.sleep(for: Self.warmEvery)
                guard !Task.isCancelled else { return }
                _ = try? await manager.synthesize(text: "Okay.", voice: .afHeart)
            }
            scheduleUnload()
        }
        let old = state.withLockUnchecked { state in
            defer { state.warming = task }
            return state.warming
        }
        old?.cancel()
    }

    private func stopWarming() {
        state.withLockUnchecked { state in
            state.warming?.cancel()
            state.warming = nil
        }
    }

    func say(_ text: String, voice: ParadeeVoice, line number: Int = 0) {
        stopWarming()
        let line = state.withLockUnchecked { state in
            state.line += 1
            state.playing = Playing(line: state.line, number: number)
            return state.line
        }
        let requested = ContinuousClock.now
        Task.detached(priority: .userInitiated) { [self] in
            guard let manager = await loadTask().value else {
                if isCurrent(line) { onUnavailable(text, number) }
                return
            }
            let waited = ContinuousClock.now
            // Overlay is a background app, and macOS slows background work down (App Nap):
            // speaking is urgent work the person is waiting for, so say so while it's made.
            let activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .latencyCritical], reason: "Speaking a step"
            )
            defer { ProcessInfo.processInfo.endActivity(activity) }
            var first = true
            var whole = true
            for sentence in SpokenStepSettings.sentences(text) {
                let made = ContinuousClock.now
                guard let phonemes = try? await manager.phonemes(for: sentence, voice: voice), isCurrent(line) else {
                    whole = false
                    break
                }
                let pronounced = ContinuousClock.now
                guard let samples = try? await manager.synthesize(phonemes: phonemes, voice: voice), isCurrent(line) else {
                    whole = false
                    break
                }
                let g2pMs = Self.ms(pronounced - made), audioMs = Self.ms(.now - pronounced)
                guard play(samples, rate: Double(manager.sampleRate), line: line) else {
                    whole = false
                    break
                }
                if first {
                    first = false
                    logger.info("""
                    speech started natural=true first_audio_ms=\(Self.ms(.now - requested), privacy: .public) \
                    load_wait_ms=\(Self.ms(waited - requested), privacy: .public) g2p_ms=\(g2pMs, privacy: .public) \
                    audio_ms=\(audioMs, privacy: .public) \
                    chars=\(text.count, privacy: .public)
                    """)
                }
            }
            allScheduled(line: line)
            // As before progress was reported: only a line made whole schedules the idle unload.
            if whole { scheduleUnload() }
        }
    }

    /// Everything that could be made of the line is playing: it finishes when the last part
    /// has been heard, and fails if nothing could be made.
    private func allScheduled(line: Int) {
        let outcome = state.withLockUnchecked { state -> (Int, SpeechProgress)? in
            guard state.line == line, state.playing.line == line else { return nil }
            state.playing.allScheduled = true
            if state.playing.scheduled == 0 { return (state.playing.number, .failed) }
            return state.playing.played == state.playing.scheduled ? (state.playing.number, .finished) : nil
        }
        if let outcome { onProgress(outcome.0, outcome.1) }
    }

    /// A part of the line has been heard (from the audio thread).
    private func played(line: Int) {
        let number = state.withLockUnchecked { state -> Int? in
            guard state.line == line, state.playing.line == line else { return nil }
            state.playing.played += 1
            let done = state.playing.allScheduled && state.playing.played == state.playing.scheduled
            return done ? state.playing.number : nil
        }
        if let number { onProgress(number, .finished) }
    }

    func stop() {
        let player = state.withLockUnchecked { state in
            state.line += 1
            state.warming?.cancel()
            state.warming = nil
            return state.player
        }
        player?.stop()
    }

    private func isCurrent(_ line: Int) -> Bool { state.withLockUnchecked { $0.line == line } }

    /// Loads the natural voice once (downloading about 15 MB on first use), starts the audio
    /// output, and warms the voice with a line that isn't played, since the first line after
    /// loading takes 1–2 s.
    private func loadTask() -> Task<ParadeeManager?, Never> {
        state.withLockUnchecked { current in
            current.unload?.cancel()
            if let loading = current.loading { return loading }
            let logger = logger
            let task = Task.detached(priority: .userInitiated) { [self] () -> ParadeeManager? in
                let start = ContinuousClock.now
                let manager = ParadeeManager()
                do {
                    try await manager.initialize(voices: [.afHeart, .bfIsabella, .amPuck, .bmFable])
                    _ = try await manager.synthesize(text: "Ready to help.", voice: .afHeart)
                    _ = startOutput(rate: Double(manager.sampleRate))
                    logger.info("speech natural loaded ms=\(Self.ms(.now - start), privacy: .public)")
                    state.withLockUnchecked { $0.manager = manager }
                    scheduleUnload()
                    return manager
                } catch {
                    logger.error("speech natural load_failed type=\(String(describing: type(of: error)), privacy: .public)")
                    state.withLockUnchecked { $0.loading = nil } // Try again next time.
                    return nil
                }
            }
            current.loading = task
            return task
        }
    }

    /// The audio output, started once per load so the first word doesn't wait for it.
    private func startOutput(rate: Double) -> AVAudioPlayerNode? {
        state.withLockUnchecked { state in
            if let player = state.player, state.engine?.isRunning == true { return player }
            guard let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else { return nil }
            let engine = AVAudioEngine(), player = AVAudioPlayerNode()
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
            do { try engine.start() } catch { return nil }
            state.engine = engine
            state.player = player
            return player
        }
    }

    private func play(_ samples: [Float], rate: Double, line: Int) -> Bool {
        guard !samples.isEmpty, let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let player = startOutput(rate: rate)
        else {
            logger.error("speech natural audio_failed")
            return false
        }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { buffer.floatChannelData?[0].update(from: $0.baseAddress!, count: samples.count) }
        guard isCurrent(line) else { return false }
        let first = state.withLockUnchecked { state -> Int? in
            guard state.playing.line == line else { return nil }
            state.playing.scheduled += 1
            return state.playing.scheduled == 1 ? state.playing.number : nil
        }
        // Reported before the first part is scheduled, so its end can never be reported first.
        if let first { onProgress(first, .started) }
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            self?.played(line: line)
        }
        if !player.isPlaying { player.play() }
        return true
    }

    /// Releases the model and the audio output after a while without speech.
    private func scheduleUnload() {
        let task = Task.detached(priority: .utility) { [self] in
            try? await Task.sleep(for: Self.idleUnload)
            guard !Task.isCancelled else { return }
            let released = state.withLockUnchecked { state -> (ParadeeManager?, AVAudioEngine?)? in
                if state.player?.isPlaying == true { return nil }
                defer {
                    state.manager = nil
                    state.loading = nil
                    state.engine = nil
                    state.player = nil
                }
                return (state.manager, state.engine)
            }
            guard let released else { return scheduleUnload() }
            released.1?.stop()
            await released.0?.cleanup()
            logger.info("speech natural unloaded")
        }
        state.withLockUnchecked { state in
            state.unload?.cancel()
            state.unload = task
        }
    }

    private static func ms(_ duration: Duration) -> Int {
        let parts = duration.components
        return Int(parts.seconds * 1000 + parts.attoseconds / 1_000_000_000_000_000)
    }
}
