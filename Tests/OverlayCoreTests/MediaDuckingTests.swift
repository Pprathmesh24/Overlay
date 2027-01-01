import Foundation
import Testing
@testable import OverlayCore

/// The Mac's sound goes quiet while the person talks to Overlay and comes back after (0.12.3).
@Suite struct MediaDuckingTests {
    @Test func theSoundIsLoweredToATenth() throws {
        let ducking = try #require(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0.6))
        #expect(ducking.original == 0.6)
        #expect(abs(ducking.lowered - 0.06) < 0.0001)
    }

    @Test func soundThatIsAlreadyQuietIsLeftAlone() {
        #expect(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0.04) == nil)
        #expect(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0) == nil)
    }

    @Test func theVolumeComesBackWhenNobodyTouchedIt() throws {
        let ducking = try #require(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0.8))
        #expect(ducking.restoring(current: ducking.lowered) == 0.8)
        #expect(ducking.restoring(current: ducking.lowered + 0.01) == 0.8) // Device rounding.
    }

    @Test func aVolumeThePersonSetThemselvesIsKept() throws {
        let ducking = try #require(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0.8))
        #expect(ducking.restoring(current: 0.5) == nil) // Turned up while Overlay listened.
        #expect(ducking.restoring(current: 0) == nil) // Muted.
    }

    @Test func theSoundFadesBackIn() throws {
        let ducking = try #require(MediaDucking.lowering(device: "BuiltInSpeakerDevice", volume: 0.5))
        let steps = ducking.fadeIn(steps: 5)
        #expect(steps.count == 5)
        #expect(steps == steps.sorted())
        #expect(steps.first! > ducking.lowered)
        #expect(steps.last == 0.5)
    }

    @Test func theVolumeToPutBackSurvivesACrash() throws {
        let ducking = try #require(MediaDucking.lowering(device: "AppleUSBAudioEngine:1", volume: 0.7))
        #expect(MediaDucking.restored(from: ducking.saved()) == ducking)
        #expect(MediaDucking.restored(from: nil) == nil)
        #expect(MediaDucking.restored(from: Data("not json".utf8)) == nil)
    }

    @Test func onUnlessTurnedOff() {
        let defaults = UserDefaults.standard
        let saved = defaults.object(forKey: MediaDucking.enabledKey)
        defer { defaults.set(saved, forKey: MediaDucking.enabledKey) }
        defaults.removeObject(forKey: MediaDucking.enabledKey)
        #expect(MediaDucking.isEnabled)
        defaults.set(false, forKey: MediaDucking.enabledKey)
        #expect(!MediaDucking.isEnabled)
    }
}
