import CoreGraphics
import Foundation
import ImageIO

/// Finds the visible shape of a button around its words, for apps that draw buttons as
/// plain boxes without telling macOS they are buttons (common in web-based apps). Looks
/// at the screenshot only, on this Mac: if the words sit on a solid shape whose color
/// differs from what surrounds it, the shape's edges are the button's.
enum ControlShape {
    /// A button is at most this many times as tall as its text, and this many text
    /// heights wide; anything bigger is a panel, not a button.
    static let maxHeightRatio: CGFloat = 4
    static let maxWidthRatio: CGFloat = 30
    /// Colors closer than this (0-255 per channel) count as the same fill.
    static let tolerance = 24

    /// The button's frame in image pixels, or nil when the words aren't on a distinct shape.
    static func bounds(around text: CGRect, in image: CGImage) -> CGRect? {
        guard let pixels = Pixels(image), text.width >= 2, text.height >= 2 else { return nil }
        let limitX = text.height * maxWidthRatio, limitY = text.height * maxHeightRatio
        // Sample the fill just above the words, clear of the letters and of any icon beside them.
        let probeY = Int(text.minY) - 2, midX = Int(text.midX)
        guard let fill = pixels.color(midX, probeY) else { return nil }

        func run(fromX x: Int, y: Int, step: Int, limit: Int) -> Int? {
            var current = x
            while abs(current - x) < limit {
                guard let color = pixels.color(current + step, y) else { return nil }
                if !same(color, fill) { return current }
                current += step
            }
            return nil
        }
        func run(fromY y: Int, x: Int, step: Int, limit: Int) -> Int? {
            var current = y
            while abs(current - y) < limit {
                guard let color = pixels.color(x, current + step) else { return nil }
                if !same(color, fill) { return current }
                current += step
            }
            return nil
        }

        let maxX = Int(limitX / 2) + Int(text.width), maxY = Int(limitY)
        guard let left = run(fromX: midX, y: probeY, step: -1, limit: maxX),
              let right = run(fromX: midX, y: probeY, step: 1, limit: maxX),
              let top = run(fromY: probeY, x: midX, step: -1, limit: maxY),
              let bottom = run(fromY: Int(text.maxY) + 2, x: midX, step: 1, limit: maxY)
        else { return nil }
        let shape = CGRect(x: left, y: top, width: right - left + 1, height: bottom - top + 1)
        // It must really surround the words, and stand out from what is around it.
        guard shape.insetBy(dx: -1, dy: -1).contains(text), shape.height <= limitY, shape.width <= limitX,
              shape.height >= text.height * 1.2,
              let outside = pixels.color(Int(shape.minX) - 3, Int(shape.midY)), !same(outside, fill)
        else { return nil }
        return shape
    }

    private static func same(_ lhs: (Int, Int, Int), _ rhs: (Int, Int, Int)) -> Bool {
        abs(lhs.0 - rhs.0) <= tolerance && abs(lhs.1 - rhs.1) <= tolerance && abs(lhs.2 - rhs.2) <= tolerance
    }

    static func image(fromJPEG data: Data) -> CGImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }

    /// RGBA pixels with a top-left origin.
    private struct Pixels {
        let width: Int, height: Int
        let bytes: [UInt8]

        init?(_ image: CGImage) {
            width = image.width
            height = image.height
            var buffer = [UInt8](repeating: 0, count: width * height * 4)
            let drawn = buffer.withUnsafeMutableBytes { raw -> Bool in
                guard let context = CGContext(
                    data: raw.baseAddress, width: image.width, height: image.height, bitsPerComponent: 8,
                    bytesPerRow: image.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                ) else { return false }
                context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
                return true
            }
            guard drawn else { return nil }
            bytes = buffer
        }

        func color(_ x: Int, _ y: Int) -> (Int, Int, Int)? {
            guard x >= 0, y >= 0, x < width, y < height else { return nil }
            let index = (y * width + x) * 4
            return (Int(bytes[index]), Int(bytes[index + 1]), Int(bytes[index + 2]))
        }
    }
}
