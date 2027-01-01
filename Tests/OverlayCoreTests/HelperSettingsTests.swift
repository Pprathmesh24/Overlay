import Foundation
import Testing
@testable import OverlayCore

/// The Settings part of `native/PROTOCOL.md`: which values are in effect, what `settings.apply`
/// accepts and stores, and the voice list.
@Suite struct HelperSettingsTests {
    private let voices: Set<String> = ["natural:af_heart", "natural:bm_fable", "com.apple.voice.premium.en-GB.Serena"]

    private func json(_ value: some Encodable) throws -> [String: Any] {
        try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
    }

    private func request(_ text: String) throws -> HelperRequest {
        guard case let .request(request) = HelperRequest.parse(Data(text.utf8)) else {
            Issue.record("not parsed as a request: \(text)")
            throw HelperError(.badRequest, "test")
        }
        return request
    }

    // MARK: The values in effect

    @Test func theSwiftAppsKeysAreTheOnesStored() {
        #expect(SpokenStepSettings.voiceKey == "SpeechVoice")
        #expect(MediaDucking.enabledKey == "LowerSoundWhileListening")
        #expect(OCRMode.defaultsKey == "OCRMode")
        #expect(HelperSettings.domain == "com.overlay.guide.helper")
        #expect(HelperSettings.swiftAppDomain == "com.overlay.guide")
    }

    @Test func withNothingStoredTheDefaultsApply() {
        let settings = HelperSettings.effective(domains: [[:], [:]], voices: voices)
        #expect(settings == HelperSettings(voice: "natural:af_heart", lowerSound: true, ocrMode: .auto))
    }

    @Test func theSwiftAppsSettingsApplyUntilTheHelperHasItsOwn() {
        let swift: [String: Any] = ["SpeechVoice": "natural:bm_fable", "LowerSoundWhileListening": false, "OCRMode": "always"]
        #expect(HelperSettings.effective(domains: [[:], swift], voices: voices)
            == HelperSettings(voice: "natural:bm_fable", lowerSound: false, ocrMode: .always))

        let helper: [String: Any] = ["SpeechVoice": "com.apple.voice.premium.en-GB.Serena", "OCRMode": "off"]
        #expect(HelperSettings.effective(domains: [helper, swift], voices: voices)
            == HelperSettings(voice: "com.apple.voice.premium.en-GB.Serena", lowerSound: false, ocrMode: .off))
    }

    @Test func aValueThatCantBeUsedIsPassedOver() {
        // A voice removed from the Mac, a mode from another version, a toggle of the wrong type.
        let helper: [String: Any] = ["SpeechVoice": "com.apple.voice.enhanced.en-US.Gone", "OCRMode": "sometimes", "LowerSoundWhileListening": "no"]
        let swift: [String: Any] = ["SpeechVoice": "natural:bm_fable", "LowerSoundWhileListening": false]
        #expect(HelperSettings.effective(domains: [helper, swift], voices: voices)
            == HelperSettings(voice: "natural:bm_fable", lowerSound: false, ocrMode: .auto))
        #expect(HelperSettings.effective(domains: [helper, [:]], voices: voices) == HelperSettings.defaults)
    }

    @Test func settingsReadHasTheContractsShape() throws {
        let object = try json(HelperSettings(voice: "natural:af_heart", lowerSound: true, ocrMode: .always))
        #expect(Set(object.keys) == ["voice", "lowerSound", "ocrMode"])
        #expect(object["voice"] as? String == "natural:af_heart")
        #expect(object["lowerSound"] as? Bool == true)
        #expect(object["ocrMode"] as? String == "always")
    }

    // MARK: settings.apply

    @Test func anySubsetCanBeApplied() throws {
        let none = try request(#"{"id":1,"method":"settings.apply","params":{}}"#).params(SettingsApplyParams.self)
        #expect(try none.changes(voices: voices).isEmpty)

        let one = try request(#"{"id":2,"method":"settings.apply","params":{"lowerSound":false}}"#).params(SettingsApplyParams.self)
        #expect(try one.changes(voices: voices) as NSDictionary == ["LowerSoundWhileListening": false])

        let all = try request(#"""
        {"id":3,"method":"settings.apply","params":{"voice":"natural:bm_fable","lowerSound":true,"ocrMode":"off"}}
        """#).params(SettingsApplyParams.self)
        #expect(try all.changes(voices: voices) as NSDictionary == [
            "SpeechVoice": "natural:bm_fable", "LowerSoundWhileListening": true, "OCRMode": "off",
        ])
    }

    @Test func anUnknownVoiceOrModeIsABadRequestAndNothingIsStored() {
        let voice = SettingsApplyParams(voice: "natural:nobody", lowerSound: false)
        #expect(throws: HelperError(.badRequest, "params.voice is not a voice on this Mac.")) { try voice.changes(voices: voices) }
        let mode = SettingsApplyParams(lowerSound: false, ocrMode: "Always")
        #expect(throws: HelperError(.badRequest, "params.ocrMode must be off, auto or always.")) { try mode.changes(voices: voices) }
    }

    @Test func aValueOfTheWrongTypeIsABadRequest() throws {
        let wrong = try request(#"{"id":4,"method":"settings.apply","params":{"lowerSound":"no"}}"#)
        #expect(throws: HelperError(.badRequest, "params.lowerSound has the wrong type.")) { try wrong.params(SettingsApplyParams.self) }
    }

    // MARK: Voices

    @Test func naturalVoicesComeFirstWithTheirKind() throws {
        let list = HelperSpeechVoices(
            natural: [HelperSpeechVoice(id: "natural:af_heart", name: "Heart", detail: "American English · Natural", kind: .natural)],
            system: [HelperSpeechVoice(id: "com.apple.voice.premium.en-GB.Serena", name: "Serena", detail: "British English · Premium", kind: .system)]
        )
        #expect(list.voices.map(\.kind) == [.natural, .system])
        #expect(list.ids == ["natural:af_heart", "com.apple.voice.premium.en-GB.Serena"])
        let first = try #require((try json(list)["voices"] as? [[String: Any]])?.first)
        #expect(first as NSDictionary == ["id": "natural:af_heart", "name": "Heart", "detail": "American English · Natural", "kind": "natural"])
    }

    @Test func aPreviewNeedsAVoice() throws {
        let preview = try request(#"{"id":5,"method":"speech.preview","params":{"voice":"natural:af_heart"}}"#)
        #expect(try preview.params(PreviewParams.self).voice == "natural:af_heart")
        let missing = try request(#"{"id":6,"method":"speech.preview","params":{}}"#)
        #expect(throws: HelperError(.badRequest, "params.voice is missing.")) { try missing.params(PreviewParams.self) }
    }
}
