import CoreAudio
import Foundation
import OSLog
import OverlayCore

/// Lowers the Mac's sound while the person talks to Overlay and puts it back afterwards
/// (0.12.3). Works on the default output device's volume, through CoreAudio; a device
/// without a volume control (some HDMI and DisplayPort monitors) is left as it is.
@MainActor
public final class MediaDucker {
    private let logger = Logger(subsystem: "com.overlay.guide", category: "voice")
    private let defaults: UserDefaults
    private var current: MediaDucking?
    private var fading: Task<Void, Never>?
    private var limit: Task<Void, Never>?

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        recoverAfterCrash()
    }

    /// Lowers the sound now. Called again while lowered, it keeps it lowered.
    public func lower() {
        guard MediaDucking.isEnabled else { return }
        fading?.cancel()
        armLimit()
        if let current {
            // Lowered already, maybe partway through fading back in.
            if let device = OutputVolume.device(uid: current.device) { OutputVolume.set(current.lowered, on: device) }
            return
        }
        guard let device = OutputVolume.defaultDevice(), let uid = OutputVolume.uid(of: device) else { return }
        guard let volume = OutputVolume.volume(of: device) else {
            logger.info("media lower unsupported")
            return
        }
        guard let ducking = MediaDucking.lowering(device: uid, volume: volume) else { return }
        // Kept first, so a crash right after lowering still puts it back.
        defaults.set(ducking.saved(), forKey: MediaDucking.pendingKey)
        current = ducking
        OutputVolume.set(ducking.lowered, on: device)
        logger.info("media lowered from=\(volume, format: .fixed(precision: 2), privacy: .public)")
    }

    /// Fades the sound back in, unless the person changed the volume meanwhile.
    public func restore() {
        limit?.cancel()
        guard let ducking = current, fading == nil || fading?.isCancelled == true else { return }
        fading = Task { [weak self] in
            guard let device = OutputVolume.device(uid: ducking.device),
                  let volume = OutputVolume.volume(of: device), ducking.restoring(current: volume) != nil else {
                self?.logger.info("media restore skipped reason=changed")
                self?.finish()
                return
            }
            for level in ducking.fadeIn(steps: 8) {
                try? await Task.sleep(for: .milliseconds(40))
                guard !Task.isCancelled else { return } // Lowered again.
                OutputVolume.set(level, on: device)
            }
            self?.logger.info("media restored")
            self?.finish()
        }
    }

    /// Puts the sound back at once, when Overlay quits.
    public func restoreNow() {
        let wasFadingIn = fading.map { !$0.isCancelled } ?? false
        fading?.cancel()
        limit?.cancel()
        if let current {
            if wasFadingIn, let device = OutputVolume.device(uid: current.device) {
                OutputVolume.set(current.original, on: device)
            } else {
                put(back: current)
            }
        }
        finish()
    }

    private func finish() {
        current = nil
        fading = nil
        defaults.removeObject(forKey: MediaDucking.pendingKey)
    }

    private func armLimit() {
        limit?.cancel()
        limit = Task { [weak self] in
            try? await Task.sleep(for: MediaDucking.longest)
            guard !Task.isCancelled else { return }
            self?.logger.info("media restore reason=limit")
            self?.restore()
        }
    }

    /// Overlay quit or crashed while the sound was lowered.
    private func recoverAfterCrash() {
        guard let pending = MediaDucking.restored(from: defaults.data(forKey: MediaDucking.pendingKey)) else { return }
        put(back: pending)
        defaults.removeObject(forKey: MediaDucking.pendingKey)
        logger.info("media restored reason=relaunch")
    }

    private func put(back ducking: MediaDucking) {
        guard let device = OutputVolume.device(uid: ducking.device), let volume = OutputVolume.volume(of: device),
              let original = ducking.restoring(current: volume) else { return }
        OutputVolume.set(original, on: device)
    }
}

/// The output device's volume, through CoreAudio. Some devices have one main volume,
/// others only a volume per channel; both are handled.
enum OutputVolume {
    static func defaultDevice() -> AudioObjectID? {
        var device = AudioObjectID(kAudioObjectUnknown)
        var address = address(kAudioHardwarePropertyDefaultOutputDevice, scope: kAudioObjectPropertyScopeGlobal)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    static func uid(of device: AudioObjectID) -> String? {
        var address = address(kAudioDevicePropertyDeviceUID, scope: kAudioObjectPropertyScopeGlobal)
        var uid: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr else { return nil }
        return uid?.takeRetainedValue() as String?
    }

    static func device(uid: String) -> AudioObjectID? {
        var address = address(kAudioHardwarePropertyTranslateUIDToDevice, scope: kAudioObjectPropertyScopeGlobal)
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        var name = uid as CFString
        let status = withUnsafeMutablePointer(to: &name) { pointer in
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                                       UInt32(MemoryLayout<CFString>.size), pointer, &size, &device)
        }
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    /// The main volume, or the average of the channels' volumes; nil without a volume control.
    static func volume(of device: AudioObjectID) -> Float? {
        let levels = channels(of: device).compactMap { channel -> Float? in
            var address = address(kAudioDevicePropertyVolumeScalar, scope: kAudioDevicePropertyScopeOutput, element: channel)
            var level: Float32 = 0
            var size = UInt32(MemoryLayout<Float32>.size)
            return AudioObjectGetPropertyData(device, &address, 0, nil, &size, &level) == noErr ? level : nil
        }
        return levels.isEmpty ? nil : levels.reduce(0, +) / Float(levels.count)
    }

    static func set(_ level: Float, on device: AudioObjectID) {
        for channel in channels(of: device) {
            var address = address(kAudioDevicePropertyVolumeScalar, scope: kAudioDevicePropertyScopeOutput, element: channel)
            var value = Float32(min(max(level, 0), 1))
            AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<Float32>.size), &value)
        }
    }

    /// The main element if its volume can be set, otherwise the left and right channels.
    private static func channels(of device: AudioObjectID) -> [UInt32] {
        func settable(_ element: UInt32) -> Bool {
            var address = address(kAudioDevicePropertyVolumeScalar, scope: kAudioDevicePropertyScopeOutput, element: element)
            var isSettable: DarwinBoolean = false
            return AudioObjectHasProperty(device, &address)
                && AudioObjectIsPropertySettable(device, &address, &isSettable) == noErr && isSettable.boolValue
        }
        if settable(kAudioObjectPropertyElementMain) { return [kAudioObjectPropertyElementMain] }
        return [1, 2].filter(settable)
    }

    private static func address(_ selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope,
                                element: UInt32 = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
    }
}
