import CoreGraphics
import Foundation
import Testing
@testable import OverlayCore

/// The helper's answers for keeping a highlight right after a scroll or a resize
/// (`native/PROTOCOL.md` → `input.state`, `element.frame`, `text.read`).
@Suite struct HelperFollowingTests {
    private func json(_ line: Data) throws -> [String: Any] {
        #expect(line.last == 0x0A)
        return try #require(try JSONSerialization.jsonObject(with: line.dropLast()) as? [String: Any])
    }

    private func request(_ text: String) throws -> HelperRequest {
        guard case let .request(request) = HelperRequest.parse(Data(text.utf8)) else {
            Issue.record("not parsed as a request: \(text)")
            throw HelperError(.badRequest, "test")
        }
        return request
    }

    @Test func inputStateCarriesScrollTotalsAndHowLongAgoTheLastOneWas() throws {
        let now = ContinuousClock.now
        let scroll = ScrollState(
            events: 12, keyEvents: 2, impreciseEvents: 3, delta: CGVector(dx: -4.5, dy: 120), lastAt: now - .milliseconds(150)
        )
        let line = try json(HelperProtocol.response(id: 17, result: InputStateResult(count: 5, click: nil, scroll: scroll, now: now)))
        let result = try #require(line["result"] as? [String: Any])
        let totals = try #require(result["scroll"] as? [String: Any])
        #expect(Set(totals.keys) == ["events", "keyEvents", "impreciseEvents", "dx", "dy", "msSinceLast"])
        #expect(totals["events"] as? Int == 12)
        #expect(totals["keyEvents"] as? Int == 2)
        #expect(totals["impreciseEvents"] as? Int == 3)
        #expect(totals["dx"] as? Double == -4.5)
        #expect(totals["dy"] as? Double == 120)
        #expect(totals["msSinceLast"] as? Int == 150)
    }

    @Test func anElementSaysWhereItCanBeSeenAndAWindowDoesNot() throws {
        let element = try json(HelperProtocol.response(id: 18, result: ElementFrameResult(
            frame: HelperFrame(CGRect(x: 10, y: 20, width: 30, height: 40)),
            visible: HelperFrame(CGRect(x: 0, y: 15, width: 500, height: 300))
        )))
        let found = try #require(element["result"] as? [String: Any])
        #expect(found["visible"] as? [String: Double] == ["x": 0, "y": 15, "width": 500, "height": 300])
        let unclipped = try json(HelperProtocol.response(id: 19, result: ElementFrameResult(frame: nil, visible: nil)))
        let gone = try #require(unclipped["result"] as? [String: Any])
        #expect(Set(gone.keys) == ["frame", "visible"])
        #expect(gone["visible"] is NSNull)
        let window = try json(HelperProtocol.response(id: 20, result: ElementFrameResult(frame: nil)))
        #expect(Set(try #require(window["result"] as? [String: Any]).keys) == ["frame"])
    }

    @Test func textReadSendsTheWordsAndWhereTheyAre() throws {
        let request = try request(#"{"id":21,"method":"text.read"}"#)
        #expect(HelperMethod(rawValue: request.method) == .textRead)
        let words = [ScreenText(text: "Channels", frame: CGRect(x: 40, y: 300, width: 70, height: 16))]
        let line = try json(HelperProtocol.response(id: 21, result: TextReadResult(words: words)))
        let result = try #require(line["result"] as? [String: Any])
        let list = try #require(result["words"] as? [[String: Any]])
        #expect(list.count == 1)
        #expect(list[0]["text"] as? String == "Channels")
        #expect(list[0]["frame"] as? [String: Double] == ["x": 40, "y": 300, "width": 70, "height": 16])
    }
}
