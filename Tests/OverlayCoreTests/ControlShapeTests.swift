import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import OverlayCore

@Suite struct ControlShapeTests {
    /// A 600x300 picture with a dark background and the given filled rectangles (top-left origin).
    private func picture(_ fills: [(CGRect, (CGFloat, CGFloat, CGFloat))]) -> CGImage {
        let context = CGContext(
            data: nil, width: 600, height: 300, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        context.setFillColor(red: 0.12, green: 0.12, blue: 0.12, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 600, height: 300))
        for (rect, color) in fills {
            context.setFillColor(red: color.0, green: color.1, blue: color.2, alpha: 1)
            context.fill(CGRect(x: rect.minX, y: 300 - rect.maxY, width: rect.width, height: rect.height))
        }
        return context.makeImage()!
    }

    private let blue: (CGFloat, CGFloat, CGFloat) = (0, 0.47, 0.84)
    private let white: (CGFloat, CGFloat, CGFloat) = (1, 1, 1)
    private let words = CGRect(x: 200, y: 111, width: 76, height: 17)

    @Test func wordsOnABlueButtonExpandToTheButton() throws {
        let image = picture([(CGRect(x: 100, y: 100, width: 260, height: 40), blue), (words, white)])
        let shape = try #require(ControlShape.bounds(around: words, in: image))
        #expect(abs(shape.minX - 100) <= 1 && abs(shape.maxX - 360) <= 1)
        #expect(abs(shape.minY - 100) <= 1 && abs(shape.maxY - 140) <= 1)
    }

    @Test func plainTextOnTheBackgroundStaysTheText() {
        #expect(ControlShape.bounds(around: words, in: picture([(words, white)])) == nil)
    }

    @Test func textOnALargePanelIsNotTreatedAsAButton() {
        let panel = CGRect(x: 20, y: 20, width: 560, height: 260)
        #expect(ControlShape.bounds(around: words, in: picture([(panel, blue), (words, white)])) == nil)
    }

    @Test func resolverBoxesTheVisibleButtonWhenTheAppListsOnlyItsWords() throws {
        let image = picture([(CGRect(x: 100, y: 100, width: 260, height: 40), blue), (words, white)])
        let data = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality as String: 0.8] as CFDictionary)
        #expect(CGImageDestinationFinalize(destination))
        // One image pixel per screen point, with the window at (1000, 500).
        let window = CGRect(x: 1000, y: 500, width: 600, height: 300)
        let text = UIElementInfo(id: "w", role: "AXStaticText", label: "Open Folder", frame: words.offsetBy(dx: 1000, dy: 500))
        let page = ScreenSnapshot(
            appName: "IDE", bundleID: "com.test.ide", windowTitle: nil, windowFrame: window, elements: [text],
            image: CapturedImage(jpeg: data as Data, pixelSize: CGSize(width: 600, height: 300), globalFrame: window), fingerprint: 0
        )
        let decision = GuidanceDecision(status: .step, message: "Click Open Folder", action: .click, targetElementID: "w")
        let resolved = TargetResolver.resolveWithSource(decision, in: page)
        #expect(resolved.source == .shape)
        let frame = try #require(resolved.target.frame)
        #expect(abs(frame.minX - 1100) <= 2 && abs(frame.width - 260) <= 3 && abs(frame.height - 40) <= 3)
    }
}
