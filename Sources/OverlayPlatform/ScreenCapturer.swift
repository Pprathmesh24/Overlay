import CoreGraphics
import Foundation
import ImageIO
import os
@preconcurrency import ScreenCaptureKit
import UniformTypeIdentifiers
import OverlayCore

/// Captures only the target app's windows, so other apps on screen and
/// Overlay's own drawings never reach the AI service.
enum ScreenCapturer {
    private static let logger = Logger(subsystem: "com.overlay.guide", category: "perception")
    private static let jpegQuality: CGFloat = 0.8
    /// Processes that show standard dialogs on an app's behalf.
    static let helperBundleIDs: Set<String> = ["com.apple.appkit.xpc.openAndSavePanelService"]

    /// With `fullResolution`, also returns the redacted image at the display's native
    /// sharpness for OCR; the AI gets the same picture, made smaller if it is too large.
    /// `overlayPIDs` are Overlay itself, whose windows are never included.
    static func capture(
        pid: pid_t, windowFrame: CGRect, redacting secureFrames: [CGRect], fullResolution: Bool, excluding overlayPIDs: Set<pid_t> = []
    ) async throws -> (image: CapturedImage, detail: CGImage?) {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        } catch {
            throw GuidanceError.captureFailed
        }
        // Sandboxed apps get their Open and Save panels from a system service running in
        // its own process; without its windows the AI would not see those dialogs.
        let helpers = content.windows.filter {
            $0.owningApplication?.processID != pid && $0.frame.intersects(windowFrame)
                && helperBundleIDs.contains($0.owningApplication?.bundleIdentifier ?? "")
        }
        // Only the app's own windows are drawn, so Overlay's panel and box never are; checked
        // anyway, since with Electron they belong to another process than this one.
        let windows = (content.windows.filter { $0.owningApplication?.processID == pid } + helpers)
            .filter { !overlayPIDs.contains($0.owningApplication?.processID ?? 0) }
        let center = CGPoint(x: windowFrame.midX, y: windowFrame.midY)
        let candidates = content.displays.map {
            ScreenGeometry.DisplayInfo(id: $0.displayID, frame: $0.frame, mirrorsDisplay: CGDisplayMirrorsDisplay($0.displayID))
        }
        guard !windows.isEmpty, let chosen = ScreenGeometry.captureDisplay(containing: center, in: candidates),
              let display = content.displays.first(where: { $0.displayID == chosen.id })
        else {
            throw GuidanceError.captureFailed
        }
        let mirrors = candidates.filter { $0.frame.contains(center) && $0.mirrorsDisplay != 0 }.count
        logger.info("""
        capture display=\(chosen.id, privacy: .public) mirrors_skipped=\(mirrors, privacy: .public) \
        windows=\(windows.count, privacy: .public) helper_windows=\(helpers.count, privacy: .public)
        """)
        let region = windowFrame.intersection(display.frame)
        guard !region.isNull, region.width >= 1, region.height >= 1 else { throw GuidanceError.captureFailed }

        let filter = SCContentFilter(display: display, including: windows)
        // Always capture at the display's own pixel density. Asking for more pixels than
        // the display has doesn't enlarge the picture: on a standard (1x) display the
        // window is drawn at its real size in the corner and the rest left blank, which
        // put every position read from the image off by that factor. Enlarging also adds
        // no detail, so the AI's image is never sharper than the screen itself.
        let native = CGFloat(filter.pointPixelScale)
        let aiScale = ScreenGeometry.aiImageScale(for: region.size, native: native)
        let configuration = SCStreamConfiguration()
        configuration.sourceRect = region.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        configuration.width = Int((region.width * native).rounded())
        configuration.height = Int((region.height * native).rounded())
        configuration.showsCursor = false

        let raw: CGImage
        do {
            raw = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            throw GuidanceError.captureFailed
        }

        let shot = ContinuousClock.now
        guard let redacted = redact(raw, region: region, secureFrames: secureFrames) else { throw GuidanceError.captureFailed }
        let width = Int((region.width * aiScale).rounded()), height = Int((region.height * aiScale).rounded())
        let scaled = ContinuousClock.now
        guard let image = imageForAI(redacted, width: width, height: height, region: region) else { throw GuidanceError.captureFailed }
        logger.info("""
        capture native_scale=\(native, privacy: .public) ai_scale=\(aiScale, privacy: .public) \
        mask_ms=\(Stopwatch.milliseconds(since: shot) - Stopwatch.milliseconds(since: scaled), privacy: .public) \
        scale_jpeg_ms=\(Stopwatch.milliseconds(since: scaled), privacy: .public)
        """)
        return (image, fullResolution ? redacted : nil)
    }

    /// The same capture with more areas blacked out, in both pictures.
    static func hide(_ frames: [CGRect], image: CapturedImage, detail: CGImage) throws -> (image: CapturedImage, detail: CGImage) {
        guard let redacted = redact(detail, region: image.globalFrame, secureFrames: frames),
              let forAI = imageForAI(
                  redacted, width: Int(image.pixelSize.width), height: Int(image.pixelSize.height), region: image.globalFrame
              )
        else { throw GuidanceError.captureFailed }
        return (forAI, redacted)
    }

    private static func imageForAI(_ redacted: CGImage, width: Int, height: Int, region: CGRect) -> CapturedImage? {
        let forAI = redacted.width == width && redacted.height == height ? redacted : resize(redacted, width: width, height: height)
        guard let forAI, let jpeg = encode(forAI) else { return nil }
        return CapturedImage(jpeg: jpeg, pixelSize: CGSize(width: forAI.width, height: forAI.height), globalFrame: region)
    }

    private static func resize(_ image: CGImage, width: Int, height: Int) -> CGImage? {
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }

    private static func redact(_ image: CGImage, region: CGRect, secureFrames: [CGRect]) -> CGImage? {
        guard let context = CGContext(
            data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        context.draw(image, in: bounds)
        context.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
        let scaleX = CGFloat(image.width) / region.width
        let scaleY = CGFloat(image.height) / region.height
        for frame in secureFrames {
            // CGContext's origin is bottom-left; frames are top-left.
            context.fill(CGRect(
                x: (frame.minX - region.minX) * scaleX,
                y: CGFloat(image.height) - (frame.maxY - region.minY) * scaleY,
                width: frame.width * scaleX,
                height: frame.height * scaleY
            ).insetBy(dx: -2, dy: -2))
        }
        return context.makeImage()
    }

    private static func encode(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality as String: jpegQuality] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}
