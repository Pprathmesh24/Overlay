import CoreGraphics
import OverlayCore
import Vision

/// On-device OCR with Apple's Vision framework. Nothing leaves the Mac, and it
/// runs on the already-redacted image, so hidden password fields are never read.
public enum TextRecognizer {
    private static let minimumConfidence: Float = 0.4

    /// Vision loads its text model on first use, which took about 1.7 s in testing.
    /// Running it once on a tiny image at launch moves that cost off the first step.
    public static func warmUp() {
        guard let context = CGContext(
            data: nil, width: 64, height: 32, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue
        ), let image = context.makeImage() else { return }
        _ = recognize(image, globalFrame: CGRect(x: 0, y: 0, width: 64, height: 32))
    }

    static func recognize(_ image: CGImage, globalFrame: CGRect) -> [ScreenText] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        // UI labels are short names, not sentences, so spelling correction does more harm than good.
        request.usesLanguageCorrection = false
        do {
            try VNImageRequestHandler(cgImage: image).perform([request])
        } catch {
            return []
        }
        return (request.results ?? []).compactMap { observation in
            guard let candidate = observation.topCandidates(1).first, candidate.confidence >= minimumConfidence else { return nil }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            // Vision boxes are normalized with a bottom-left origin.
            let box = observation.boundingBox
            return ScreenText(text: text, frame: CGRect(
                x: globalFrame.minX + box.minX * globalFrame.width,
                y: globalFrame.minY + (1 - box.maxY) * globalFrame.height,
                width: box.width * globalFrame.width,
                height: box.height * globalFrame.height
            ))
        }
    }
}
