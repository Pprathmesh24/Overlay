import CoreAudio
import Foundation

/// Whether another app is playing sound right now (0.12.9), through CoreAudio's list of the
/// processes using audio. Overlay's own speech doesn't count. Used to make the wake word
/// stricter while a video or music plays, since the microphone hears it too.
enum OtherSound {
    static func isPlaying() -> Bool {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return false }
        var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return false }
        let own = getpid()
        return processes.contains { process in
            value(of: process, kAudioProcessPropertyPID, initial: pid_t(0)) != own
                && value(of: process, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0)) ?? 0 != 0
        }
    }

    private static func value<T>(of object: AudioObjectID, _ selector: AudioObjectPropertySelector, initial: T) -> T? {
        var address = address(selector)
        var result = initial
        var size = UInt32(MemoryLayout<T>.size)
        return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &result) == noErr ? result : nil
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }
}
