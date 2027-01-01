import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

/// The helper's side of `native/PROTOCOL.md`: the shapes the Electron app builds against.
@Suite struct HelperProtocolTests {
    private func json(_ line: Data) throws -> [String: Any] {
        #expect(line.last == 0x0A)
        #expect(line.dropLast().contains(0x0A) == false) // One message, one line.
        return try #require(try JSONSerialization.jsonObject(with: line.dropLast()) as? [String: Any])
    }

    private func request(_ text: String) throws -> HelperRequest {
        guard case let .request(request) = HelperRequest.parse(Data(text.utf8)) else {
            Issue.record("not parsed as a request: \(text)")
            throw HelperError(.badRequest, "test")
        }
        return request
    }

    // MARK: Framing

    @Test func aLineCanArriveInPiecesOrSeveralAtOnce() {
        var reader = HelperLineReader()
        #expect(reader.append(Data(#"{"id":1,"met"#.utf8)).isEmpty)
        let lines = reader.append(Data("hod\":\"hello\"}\n{\"id\":2}\n{\"id\":".utf8))
        #expect(lines == [.line(Data(#"{"id":1,"method":"hello"}"#.utf8)), .line(Data(#"{"id":2}"#.utf8))])
        #expect(reader.append(Data("3}\n".utf8)) == [.line(Data(#"{"id":3}"#.utf8))])
    }

    @Test func blankLinesAndCarriageReturnsAreIgnored() {
        var reader = HelperLineReader()
        let lines = reader.append(Data("\n  \r\n{\"id\":1}\r\n".utf8))
        #expect(lines == [.line(Data(#"{"id":1}"#.utf8))])
    }

    @Test func aLastLineWithoutNewlineStillCountsWhenInputEnds() {
        var reader = HelperLineReader()
        #expect(reader.append(Data(#"{"id":9}"#.utf8)).isEmpty)
        #expect(reader.finish() == [.line(Data(#"{"id":9}"#.utf8))])
        #expect(reader.finish().isEmpty)
    }

    @Test func aTooLongLineIsDroppedWholeAndTheNextOneStillReads() {
        var reader = HelperLineReader(maxBytes: 8)
        #expect(reader.append(Data("0123456789".utf8)).isEmpty) // Over the limit already: skipped.
        #expect(reader.append(Data("abc\n{\"a\":1}\n".utf8)) == [.tooLong, .line(Data(#"{"a":1}"#.utf8))])
        #expect(reader.append(Data("123456789\n".utf8)) == [.tooLong]) // Whole line in one piece.
    }

    // MARK: Requests

    @Test func aRequestIsReadWithOrWithoutParams() throws {
        let hello = try request(#"{"id":1,"method":"hello"}"#)
        #expect(hello.id == 1)
        #expect(HelperMethod(rawValue: hello.method) == .hello)
        let frame = try request(#"{"id":7,"method":"element.frame","params":{"id":"e22"}}"#)
        #expect(HelperMethod(rawValue: frame.method) == .elementFrame)
        #expect(try frame.params(ElementFrameParams.self).id == "e22")
    }

    @Test func everyMethodInTheContractIsKnown() {
        let methods = [
            "hello", "permissions.status", "permissions.request", "displays.list", "capture", "element.frame",
            "voice.setWakeWord", "voice.beginHold", "voice.endHold", "voice.drop", "voice.setEchoCancelling",
            "speech.say", "speech.prepare", "speech.stop", "shutdown",
            // Settings (added 2026-12-10).
            "settings.read", "settings.apply", "speech.voices", "speech.preview", "speech.stopPreview",
            // Following a highlight with the window (added 2026-12-11).
            "window.frame",
            // Steps that move on when the person acts (added 2026-12-11).
            "input.state", "screen.check",
            // Placing a highlight again after a resize or a scroll (added 2026-12-11).
            "text.read",
        ]
        #expect(Set(methods.compactMap(HelperMethod.init(rawValue:))) == Set(HelperMethod.allCases))
        #expect(methods.count == HelperMethod.allCases.count)
    }

    @Test func theNewMethodsNeedNoParams() throws {
        let drop = try request(#"{"id":20,"method":"voice.drop"}"#)
        #expect(drop.id == 20)
        #expect(HelperMethod(rawValue: drop.method) == .voiceDrop)
        let prepare = try request(#"{"id":21,"method":"speech.prepare","params":{}}"#)
        #expect(HelperMethod(rawValue: prepare.method) == .speechPrepare)
        #expect(throws: (any Error).self) { try drop.params(SayParams.self) } // Params are never read for them.
    }

    @Test func aLineWithoutAUsableIdCantBeAnswered() {
        #expect(HelperRequest.parse(Data("garbage".utf8)) == .unanswerable(reason: "not_a_request"))
        #expect(HelperRequest.parse(Data("[1,2]".utf8)) == .unanswerable(reason: "not_a_request"))
        #expect(HelperRequest.parse(Data(#"{"method":"hello"}"#.utf8)) == .unanswerable(reason: "no_id"))
        #expect(HelperRequest.parse(Data(#"{"id":"7","method":"hello"}"#.utf8)) == .unanswerable(reason: "not_a_request"))
    }

    @Test func aRequestWithAnIdButNoMethodIsAnsweredAsBad() {
        guard case let .invalid(id, error) = HelperRequest.parse(Data(#"{"id":4}"#.utf8)) else {
            Issue.record("expected invalid")
            return
        }
        #expect(id == 4)
        #expect(error.code == .badRequest)
    }

    @Test func wrongParamsNameTheFieldButNeverItsValue() throws {
        let missing = try request(#"{"id":2,"method":"speech.say"}"#)
        #expect(throws: HelperError(.badRequest, "params is missing.")) { try missing.params(SayParams.self) }
        let wrongType = try request(#"{"id":3,"method":"speech.say","params":{"text":42}}"#)
        #expect(throws: HelperError(.badRequest, "params.text has the wrong type.")) { try wrongType.params(SayParams.self) }
        let noKey = try request(#"{"id":4,"method":"voice.setWakeWord","params":{"enabled":true}}"#)
        #expect(throws: HelperError(.badRequest, "params.word is missing.")) { try noKey.params(WakeWordParams.self) }
        let badKind = try request(#"{"id":5,"method":"permissions.request","params":{"kind":"secret words"}}"#)
        do {
            _ = try badKind.params(PermissionRequestParams.self)
            Issue.record("expected an error")
        } catch let error as HelperError {
            #expect(error.code == .badRequest)
            #expect(!error.message.contains("secret"))
        }
    }

    @Test func permissionKindsAreTheContractsNames() throws {
        for kind in PermissionKind.allCases {
            let line = #"{"id":1,"method":"permissions.request","params":{"kind":"\#(kind.rawValue)"}}"#
            #expect(try request(line).params(PermissionRequestParams.self).kind == kind)
        }
        #expect(PermissionKind.allCases.map(\.rawValue) == ["accessibility", "screenRecording", "microphone", "speechRecognition"])
    }

    // MARK: Responses and events

    @Test func aResultIsAnsweredWithItsId() throws {
        let hello = try json(HelperProtocol.response(id: 1, result: HelperHello(helperVersion: "0.20.0")))
        #expect(hello["id"] as? Int == 1)
        let result = try #require(hello["result"] as? [String: Any])
        #expect(result["protocol"] as? Int == 1)
        #expect(result["platform"] as? String == "macos")
        #expect(result["helperVersion"] as? String == "0.20.0")
        let empty = try json(HelperProtocol.response(id: 2, result: HelperEmpty()))
        #expect((empty["result"] as? [String: Any])?.isEmpty == true)
    }

    @Test func anErrorCarriesTheContractsCode() throws {
        let line = try json(HelperProtocol.response(id: 3, error: HelperError(.noPermission, "Accessibility permission is missing.")))
        #expect(line["id"] as? Int == 3)
        let error = try #require(line["error"] as? [String: Any])
        #expect(error["code"] as? String == "no_permission")
        #expect(HelperError.Code.allCases.map(\.rawValue) == [
            "bad_request", "unknown_method", "no_permission", "no_target", "app_blocked", "password_entry", "busy", "failed",
        ])
    }

    @Test func aResultThatCantBeEncodedIsStillAnswered() throws {
        struct NotANumber: Encodable { let value = Double.nan }
        let line = try json(HelperProtocol.response(id: 5, result: NotANumber()))
        #expect(line["id"] as? Int == 5)
        #expect((line["error"] as? [String: Any])?["code"] as? String == "failed")
    }

    @Test func textWithLineBreaksAndSlashesStaysOnOneLine() throws {
        let data = try HelperProtocol.event(.voice, data: VoiceEventData(.heard, text: "open a/b\nthen\r\"next\""))
        let line = try json(data)
        #expect(String(bytes: data, encoding: .utf8)?.contains(#"\/"#) == false)
        #expect((line["data"] as? [String: Any])?["text"] as? String == "open a/b\nthen\r\"next\"")
    }

    @Test func eventsHaveTheContractsShapes() throws {
        let hotkey = try json(HelperProtocol.event(.hotkey, data: HotKeyEventData(state: .down)))
        #expect(hotkey["event"] as? String == "hotkey")
        #expect(hotkey["data"] as? [String: String] == ["key": "ctrl+alt+space", "state": "down"])
        let draw = try json(HelperProtocol.event(.hotkey, data: HotKeyEventData(key: HelperProtocol.drawHotKey, state: .up)))
        #expect(draw["data"] as? [String: String] == ["key": "ctrl+alt+d", "state": "up"])
        let listening = try json(HelperProtocol.event(.voice, data: VoiceEventData(.listening)))
        #expect(listening["data"] as? [String: String] == ["type": "listening"]) // No text key.
        let heard = try json(HelperProtocol.event(.voice, data: VoiceEventData(.heard, text: "")))
        #expect(heard["data"] as? [String: String] == ["type": "heard", "text": ""])
        let speech = try json(HelperProtocol.event(.speech, data: SpeechEventData(.finished)))
        #expect(speech["data"] as? [String: String] == ["type": "finished"])
        let permissions = try json(HelperProtocol.event(.permissions, data: HelperPermissions(
            accessibility: true, screenRecording: false, microphone: .notDetermined, speechRecognition: .denied
        )))
        let data = try #require(permissions["data"] as? [String: Any])
        #expect(data["accessibility"] as? Bool == true)
        #expect(data["screenRecording"] as? Bool == false)
        #expect(data["microphone"] as? String == "notDetermined")
        #expect(data["speechRecognition"] as? String == "denied")
    }

    @Test func aGoneElementsFrameIsAnExplicitNull() throws {
        let gone = try json(HelperProtocol.response(id: 8, result: ElementFrameResult(frame: nil)))
        let result = try #require(gone["result"] as? [String: Any])
        #expect(result.keys.contains("frame"))
        #expect(result["frame"] is NSNull)
        let here = try json(HelperProtocol.response(id: 9, result: ElementFrameResult(frame: HelperFrame(CGRect(x: 10, y: -20, width: 30.5, height: 40)))))
        let frame = try #require((here["result"] as? [String: Any])?["frame"] as? [String: Double])
        #expect(frame == ["x": 10, "y": -20, "width": 30.5, "height": 40])
    }

    @Test func inputStateCarriesCountsAndTheLastClickOnly() throws {
        let none = try json(HelperProtocol.response(id: 10, result: InputStateResult(count: 0, click: nil)))
        let empty = try #require(none["result"] as? [String: Any])
        #expect(Set(empty.keys) == ["count", "click", "scroll"])
        #expect(empty["count"] as? Int == 0)
        #expect(empty["click"] is NSNull)
        let noScroll = try #require(empty["scroll"] as? [String: Any])
        #expect(noScroll["events"] as? Int == 0)
        #expect(noScroll["msSinceLast"] is NSNull)
        let click = UserClick(location: CGPoint(x: 640.5, y: -12), number: 7)
        let some = try json(HelperProtocol.response(id: 11, result: InputStateResult(count: 42, click: click)))
        let result = try #require(some["result"] as? [String: Any])
        #expect(result["count"] as? Int == 42)
        #expect(result["click"] as? [String: Double] == ["x": 640.5, "y": -12, "number": 7])
    }

    @Test func screenCheckReadsItsRuleAndSaysWhichOneDecided() throws {
        let typing = try request(#"{"id":12,"method":"screen.check","params":{"use":"typing"}}"#)
        #expect(HelperMethod(rawValue: typing.method) == .screenCheck)
        #expect(try typing.params(ScreenCheckParams.self).changeUse == .typing)
        let unknown = try request(#"{"id":13,"method":"screen.check","params":{"use":"sideways"}}"#)
        #expect(try unknown.params(ScreenCheckParams.self).changeUse == .general)
        let plain = try request(#"{"id":14,"method":"screen.check","params":{}}"#)
        #expect(try plain.params(ScreenCheckParams.self).changeUse == .general)

        let before = ScreenState(controls: ["AXButton:Save", "AXButton:Print", "AXButton:Share", "AXButton:Close"])
        let after = ScreenState(controls: ["AXButton:Send", "AXButton:Cancel", "AXTextField:To", "AXTextField:Subject"])
        let verdict = ScreenChange.compare(before, after)
        let changed = try json(HelperProtocol.response(id: 15, result: ScreenCheckResult(verdict, fingerprint: -1)))
        let result = try #require(changed["result"] as? [String: Any])
        #expect(Set(result.keys) == ["major", "reason", "shared", "total", "fingerprint"])
        // Cut to 53 bits as the capture's is, so the two compare in JavaScript.
        #expect(result["fingerprint"] as? Int == HelperCapture.fingerprint(-1))
        #expect(HelperCapture.fingerprint(-1) < 1 << 53)
        #expect(result["major"] as? Bool == verdict.isMajor)
        #expect(result["reason"] as? String == verdict.reason.rawValue)
        let unreadable = try json(HelperProtocol.response(id: 16, result: ScreenCheckResult.unreadable))
        let nothing = try #require(unreadable["result"] as? [String: Any])
        #expect(nothing["major"] as? Bool == false)
        #expect(nothing["reason"] as? String == "unreadable")
        #expect(nothing["fingerprint"] is NSNull)
    }

    @Test func aFrameWithoutARealPositionBecomesEmpty() {
        #expect(HelperFrame(CGRect.null) == HelperFrame(x: 0, y: 0, width: 0, height: 0))
        #expect(HelperFrame(CGRect(x: 5, y: 6, width: 7, height: 8)).rect == CGRect(x: 5, y: 6, width: 7, height: 8))
    }

    @Test func displaysAreListedWithStringIds() throws {
        let displays = HelperDisplays(displays: [
            HelperDisplay(id: "69733382", frame: HelperFrame(CGRect(x: 0, y: 0, width: 1512, height: 982)), scale: 2, isMain: true),
            HelperDisplay(id: "2", frame: HelperFrame(CGRect(x: -3440, y: -200, width: 3440, height: 1440)), scale: 1, isMain: false),
        ])
        let line = try json(HelperProtocol.response(id: 1, result: displays))
        let list = try #require((line["result"] as? [String: Any])?["displays"] as? [[String: Any]])
        #expect(list.count == 2)
        #expect(list[0]["id"] as? String == "69733382")
        #expect(list[0]["isMain"] as? Bool == true)
        #expect(list[1]["scale"] as? Double == 1)
        #expect((list[1]["frame"] as? [String: Double])?["x"] == -3440)
    }

    // MARK: Capture

    private func snapshot(fingerprint: Int = 42) -> ScreenSnapshot {
        ScreenSnapshot(
            appName: "Comet", bundleID: "ai.perplexity.comet", windowTitle: nil,
            windowFrame: CGRect(x: 100, y: 50, width: 1200, height: 800),
            elements: [
                UIElementInfo(id: "e22", role: "AXSlider", label: "Video timeline", frame: CGRect(x: 110, y: 700, width: 900, height: 12)),
                UIElementInfo(
                    id: "e23", role: "AXSecureTextField", label: nil, frame: CGRect(x: 1, y: 2, width: 3, height: 4),
                    isEnabled: false, isSecure: true, menuPath: ["File", "Export"], containerID: "e9"
                ),
            ],
            image: CapturedImage(jpeg: Data([0xFF, 0xD8, 0xFF, 0x3F]), pixelSize: CGSize(width: 2400, height: 1600),
                                 globalFrame: CGRect(x: 100, y: 50, width: 1200, height: 800)),
            fingerprint: fingerprint, appVersion: "157.0"
        )
    }

    private func captureLine(_ snapshot: ScreenSnapshot, received: ContinuousClock.Instant = .now) -> Data {
        HelperProtocol.captureLine(
            id: 7, snapshot: snapshot, timing: CaptureTiming(treeMs: 108, captureMs: 156, ocrMs: 0, waitMs: 90), received: received
        ).line
    }

    @Test func aCaptureHasTheContractsShape() throws {
        let line = try json(captureLine(snapshot()))
        #expect(line["id"] as? Int == 7)
        let result = try #require(line["result"] as? [String: Any])
        #expect(Set(result.keys) == ["app", "windowTitle", "windowFrame", "elements", "image", "fingerprint", "timing"])
        #expect(result["app"] as? [String: String] == ["name": "Comet", "bundleId": "ai.perplexity.comet", "version": "157.0"])
        #expect(result["windowTitle"] is NSNull)
        #expect(result["windowFrame"] as? [String: Double] == ["x": 100, "y": 50, "width": 1200, "height": 800])
        #expect(result["fingerprint"] as? Int == 42)
        let timing = try #require(result["timing"] as? [String: Int])
        #expect(Set(timing.keys) == ["treeMs", "captureMs", "ocrMs", "waitMs", "encodeMs", "totalMs"])
        #expect(timing["treeMs"] == 108)
        #expect(timing["captureMs"] == 156)
        #expect(timing["ocrMs"] == 0)
        #expect(timing["waitMs"] == 90)

        let image = try #require(result["image"] as? [String: Any])
        #expect(Data(base64Encoded: try #require(image["jpegBase64"] as? String)) == Data([0xFF, 0xD8, 0xFF, 0x3F]))
        #expect(image["pixelWidth"] as? Int == 2400)
        #expect(image["pixelHeight"] as? Int == 1600)
        #expect(image["frame"] as? [String: Double] == ["x": 100, "y": 50, "width": 1200, "height": 800])

        let elements = try #require(result["elements"] as? [[String: Any]])
        #expect(elements.count == 2)
        #expect(Set(elements[0].keys) == ["id", "role", "label", "frame", "enabled", "secure", "menuPath", "containerId"])
        #expect(elements[0]["id"] as? String == "e22")
        #expect(elements[0]["enabled"] as? Bool == true)
        #expect(elements[0]["menuPath"] is NSNull)
        #expect(elements[0]["containerId"] is NSNull)
        #expect(elements[1]["label"] is NSNull)
        #expect(elements[1]["secure"] as? Bool == true)
        #expect(elements[1]["enabled"] as? Bool == false)
        #expect(elements[1]["menuPath"] as? [String] == ["File", "Export"])
        #expect(elements[1]["containerId"] as? String == "e9")
    }

    @Test func aToggleSaysWhetherItIsOnAndOtherElementsLeaveItOut() throws {
        let frame = CGRect(x: 1, y: 2, width: 3, height: 4)
        func encoded(_ element: UIElementInfo) throws -> [String: Any] {
            try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(HelperElement(element))) as? [String: Any])
        }
        let landscape = try encoded(UIElementInfo(id: "e3", role: "AXRadioButton", label: "Landscape", frame: frame, isOn: true))
        #expect(landscape["on"] as? Bool == true)
        let portrait = try encoded(UIElementInfo(id: "e2", role: "AXRadioButton", label: "Portrait", frame: frame, isOn: false))
        #expect(portrait["on"] as? Bool == false)
        let ok = try encoded(UIElementInfo(id: "e4", role: "AXButton", label: "OK", frame: frame))
        #expect(ok.keys.contains("on") == false)
    }

    @Test func onlyCheckboxesRadioButtonsAndSwitchesHaveAState() {
        #expect(UIElementInfo.toggleState(role: "AXCheckBox", value: 1) == true)
        #expect(UIElementInfo.toggleState(role: "AXCheckBox", value: 0) == false)
        #expect(UIElementInfo.toggleState(role: "AXCheckBox", value: 2) == true) // Mixed.
        #expect(UIElementInfo.toggleState(role: "AXRadioButton", value: 1) == true)
        #expect(UIElementInfo.toggleState(role: "AXSwitch", value: 0) == false)
        #expect(UIElementInfo.toggleState(role: "AXRadioButton", value: nil) == nil)
        // A slider's or a field's value is never turned into a state.
        #expect(UIElementInfo.toggleState(role: "AXSlider", value: 1) == nil)
        #expect(UIElementInfo.toggleState(role: "AXTextField", value: 1) == nil)
        #expect(UIElementInfo.toggleState(role: "AXButton", value: 1) == nil)
    }

    @Test func elementsSavedBeforeToggleStatesStillLoad() throws {
        let old = #"{"id":"e1","role":"AXButton","label":"OK","frame":[[0,0],[10,10]],"isEnabled":true,"isSecure":false}"#
        let element = try JSONDecoder().decode(UIElementInfo.self, from: Data(old.utf8))
        #expect(element.isOn == nil)
        #expect(element.label == "OK")
    }

    @Test func theCapturesTotalCountsFromTheRequestsArrival() throws {
        let line = try json(captureLine(snapshot(), received: .now - .milliseconds(250)))
        let timing = try #require((line["result"] as? [String: Any])?["timing"] as? [String: Int])
        let encode = try #require(timing["encodeMs"]), total = try #require(timing["totalMs"])
        #expect(total >= 250)
        #expect(encode >= 0 && encode <= total)
    }

    @Test func theImageIsWrittenWholeWhateverTheLabelsSay() throws {
        // A label holding the image field's own text, and a large picture, as in a real capture.
        let jpeg = Data((0 ..< 300_000).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ 7) })
        let tricky = ScreenSnapshot(
            appName: "A", bundleID: "b", windowTitle: #""jpegBase64":"""#, windowFrame: .zero,
            elements: [UIElementInfo(id: "e1", role: "AXStaticText", label: #"{"jpegBase64":""}"#, frame: .zero)],
            image: CapturedImage(jpeg: jpeg, pixelSize: CGSize(width: 10, height: 10), globalFrame: .zero), fingerprint: 1
        )
        let line = try json(captureLine(tricky))
        let result = try #require(line["result"] as? [String: Any])
        #expect(result["windowTitle"] as? String == #""jpegBase64":"""#)
        #expect((result["elements"] as? [[String: Any]])?.first?["label"] as? String == #"{"jpegBase64":""}"#)
        let image = try #require(result["image"] as? [String: Any])
        #expect(Data(base64Encoded: try #require(image["jpegBase64"] as? String)) == jpeg)
    }

    @Test func theFingerprintStaysExactInJavaScript() {
        let safe = (1 << 53) - 1
        #expect(HelperCapture.fingerprint(42) == 42)
        #expect(HelperCapture.fingerprint(Int.max) == safe)
        #expect(HelperCapture.fingerprint(-1) == safe)
        #expect(HelperCapture.fingerprint(Int.min) == 0)
        let fingerprints = [Int.max, -1, 1 << 60, 12345].map(HelperCapture.fingerprint)
        #expect(fingerprints.allSatisfy { $0 >= 0 && $0 <= safe })
        // Equal screens still compare equal.
        #expect(HelperCapture(snapshot: snapshot(fingerprint: -77), jpegBase64: "").fingerprint == HelperCapture.fingerprint(-77))
    }

    @Test func aFailedCaptureSaysWhyWithoutNamingTheApp() throws {
        #expect(HelperError(capture: GuidanceError.noTargetApp).code == .noTarget)
        let blocked = HelperError(capture: GuidanceError.appBlocked("Secret Bank", bundleID: "com.example.bank"))
        #expect(blocked == HelperError(.appBlocked, "com.example.bank")) // The bundle id only, never the name.
        let line = try json(HelperProtocol.response(id: 3, error: blocked))
        #expect(line["error"] as? [String: String] == ["code": "app_blocked", "message": "com.example.bank"])
        #expect(HelperError(capture: GuidanceError.captureFailed).code == .failed)
        #expect(HelperError(capture: CancellationError()).code == .failed)
        #expect(HelperError(capture: GuidanceError.passwordEntry).code == .passwordEntry)
    }

    // MARK: Overlay itself

    @Test func theHelperLeavesOutTheAppThatStartedIt() {
        #expect(OverlayProcesses.helper(own: 500, parent: 400, environment: [:]) == [500, 400])
    }

    @Test func anOrphanedHelperLeavesOutOnlyItself() {
        #expect(OverlayProcesses.helper(own: 500, parent: 1, environment: [:]) == [500])
        #expect(OverlayProcesses.helper(own: 500, parent: 0, environment: [:]) == [500])
    }

    @Test func theSwiftAppStillReadsNothingWhileOverlayIsInFront() {
        // No memory of an earlier app: the rule the Swift app has always had.
        #expect(AppToRead.choose(frontmost: 700, previous: nil, overlay: [500]) == 700)
        #expect(AppToRead.choose(frontmost: 500, previous: nil, overlay: [500]) == nil)
        #expect(AppToRead.choose(frontmost: nil, previous: nil, overlay: [500]) == nil)
    }

    @Test func whenOverlayComesInFrontTheAppBeforeItIsRead() {
        let overlay: Set<Int32> = [500, 400]
        #expect(AppToRead.choose(frontmost: 400, previous: 700, overlay: overlay) == 700) // The Electron app took focus.
        #expect(AppToRead.choose(frontmost: 800, previous: 700, overlay: overlay) == 800) // Another app: that one.
        #expect(AppToRead.choose(frontmost: nil, previous: 700, overlay: overlay) == nil)
    }

    @Test func theAppBeforeOverlayIsRememberedUntilItQuits() {
        var history = FrontmostHistory(overlay: [500, 400])
        #expect(history.previous == nil)
        history.activated(700)
        history.activated(400) // Overlay itself is never remembered.
        #expect(history.previous == 700)
        history.activated(800)
        #expect(history.previous == 800)
        history.terminated(700) // Another app quitting changes nothing.
        #expect(history.previous == 800)
        history.terminated(800)
        #expect(history.previous == nil)
        #expect(AppToRead.choose(frontmost: 400, previous: history.previous, overlay: history.overlay) == nil)
    }

    @Test func theAppCanNameItsOwnProcess() {
        #expect(OverlayProcesses.helper(own: 500, parent: 400, environment: ["OVERLAY_APP_PID": " 300 "]) == [500, 400, 300])
        #expect(OverlayProcesses.helper(own: 500, parent: 400, environment: ["OVERLAY_APP_PID": "abc"]) == [500, 400])
        #expect(OverlayProcesses.helper(own: 500, parent: 400, environment: ["OVERLAY_APP_PID": "1"]) == [500, 400])
    }
}

/// Each `speech.say` is answered once, and `speech` events come only for lines that were heard.
@Suite struct SpeechRequestsTests {
    @Test func aLineIsAnsweredWhenItStartsAndReportedWhenItEnds() {
        var requests = SpeechRequests()
        requests.said(line: 1, request: 10)
        #expect(requests.progress(line: 1, .started) == [.answer(id: 10, error: nil), .event(.started)])
        #expect(requests.progress(line: 1, .started).isEmpty)
        #expect(requests.progress(line: 1, .finished) == [.event(.finished)])
        #expect(requests.progress(line: 1, .finished).isEmpty)
    }

    @Test func aLineReplacedBeforeItStartedIsAnsweredWithoutEvents() {
        var requests = SpeechRequests()
        requests.said(line: 1, request: 10)
        #expect(requests.progress(line: 1, .finished) == [.answer(id: 10, error: nil)])
        requests.said(line: 2, request: 11)
        #expect(requests.progress(line: 2, .started) == [.answer(id: 11, error: nil), .event(.started)])
    }

    @Test func aLineThatCouldntBeMadeFails() {
        var requests = SpeechRequests()
        requests.said(line: 3, request: 12)
        #expect(requests.progress(line: 3, .failed) == [.answer(id: 12, error: HelperError(.failed, "Speech could not be made."))])
    }

    @Test func aSlowLineIsAnsweredOnceAndStillReportedIfItPlays() {
        var requests = SpeechRequests()
        requests.said(line: 4, request: 13)
        #expect(requests.timedOut(line: 4) == [.answer(id: 13, error: HelperError(.failed, "Speech did not start in time."))])
        #expect(requests.timedOut(line: 4).isEmpty)
        #expect(requests.progress(line: 4, .started) == [.event(.started)])
        #expect(requests.progress(line: 4, .finished) == [.event(.finished)])
    }

    @Test func aStartedLineAlreadyAnsweredIsNotTimedOut() {
        var requests = SpeechRequests()
        requests.said(line: 5, request: 14)
        _ = requests.progress(line: 5, .started)
        #expect(requests.timedOut(line: 5).isEmpty)
    }
}
