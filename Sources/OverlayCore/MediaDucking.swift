import Foundation

/// Lowering what the Mac plays while the person talks to Overlay (0.12.3), as Siri and Alexa
/// do. A video playing aloud reaches the microphone louder than the person and drowns out
/// their request: on 2026-12-01, with an anime playing, requests ran on to the 12-second cap
/// because the recognizer never heard a pause. Only this Mac's output is lowered; a phone or
/// TV in the room is out of reach.
///
/// The output device's volume is lowered, then put back when the person is done, unless
/// they changed it themselves meanwhile. The volume before lowering is kept in UserDefaults
/// until it is put back, so a crash never leaves the Mac quiet.
public struct MediaDucking: Codable, Equatable, Sendable {
    public static let enabledKey = "LowerSoundWhileListening"
    /// Where the volume to put back is kept while it's lowered.
    public static let pendingKey = "LoweredVolume"
    /// The lowered volume, as a share of what it was: quiet enough for the microphone to hear
    /// the person over it, loud enough to still notice it's playing.
    public static let loweredShare: Float = 0.1
    /// Below this the sound is already too quiet to get in the way.
    public static let quietEnough: Float = 0.05
    /// The person moved the volume themselves if it's further than this from where it was put.
    static let changedBy: Float = 0.03
    /// Never lowered longer than this, whatever happens to the listening.
    public static let longest: Duration = .seconds(30)

    /// On unless turned off in Settings.
    public static var isEnabled: Bool { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true }

    /// The output device's UID, which stays the same across restarts and reconnects.
    public let device: String
    public let original: Float
    public let lowered: Float

    public init(device: String, original: Float, lowered: Float) {
        self.device = device
        self.original = original
        self.lowered = lowered
    }

    /// The ducking for a device at `volume`, or nil when it's already quiet.
    public static func lowering(device: String, volume: Float) -> MediaDucking? {
        guard volume > quietEnough else { return nil }
        return MediaDucking(device: device, original: volume, lowered: volume * loweredShare)
    }

    /// The volume to put back, or nil when the person set the volume themselves while it was
    /// lowered: their choice wins.
    public func restoring(current: Float) -> Float? {
        abs(current - lowered) <= Self.changedBy ? original : nil
    }

    /// Volumes to step through when putting the sound back, so it fades in instead of jumping.
    public func fadeIn(steps: Int) -> [Float] {
        guard steps > 1 else { return [original] }
        return (1 ... steps).map { lowered + (original - lowered) * Float($0) / Float(steps) }
    }

    public func saved() -> Data? { try? JSONEncoder().encode(self) }
    public static func restored(from data: Data?) -> MediaDucking? {
        data.flatMap { try? JSONDecoder().decode(MediaDucking.self, from: $0) }
    }
}
