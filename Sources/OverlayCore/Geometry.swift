import CoreGraphics

public enum ResolvedTarget: Sendable, Equatable {
    case element(id: String, frame: CGRect)
    case region(CGRect)
    case none

    public var frame: CGRect? {
        switch self {
        case let .element(_, frame): frame
        case let .region(frame): frame
        case .none: nil
        }
    }
}

public enum TargetResolver {
    /// Where a target's position came from, logged to judge each method.
    /// `anchored` is a model-estimated area corrected by an exact element inside it.
    public enum Source: String, Sendable, Codable {
        case tree, ocr, anchored, snapped, screenshot, none
        /// Every candidate repeated a spot the person rejected, so no highlight is shown.
        case rejected
        /// Words on a button the app doesn't list, widened to the button's visible shape.
        case shape
    }

    /// A box at most this many times its named word's area is meant to be that word.
    static let wordSizedBoxRatio: CGFloat = 4
    /// A box this many times its anchor's area is a panel or region. Claude sees a region's
    /// edges well; a small box (a toolbar group) drifts and is better moved onto its anchor.
    static let regionAreaRatio: CGFloat = 40

    /// The anchor lies wholly outside a region-sized box, so it can't be the box's label.
    static func isUnrelated(_ anchor: CGRect, to box: CGRect) -> Bool {
        let anchorArea = max(anchor.width * anchor.height, 1)
        return box.width * box.height >= anchorArea * regionAreaRatio && !box.intersects(anchor)
    }

    public static func resolve(_ decision: GuidanceDecision, in snapshot: ScreenSnapshot) -> ResolvedTarget {
        resolveWithSource(decision, in: snapshot).target
    }

    /// Exact positions win; model estimates are corrected by exact positions where
    /// possible. Model output is never trusted: unknown ids and out-of-image boxes are rejected.
    ///
    /// - id only: that element exactly.
    /// - id and box: an area (such as a toolbar group) anchored by an element inside it;
    ///   the area is moved, if needed, so it contains the anchor.
    /// - box only: snapped onto a word the instruction names if the box is word-sized,
    ///   or moved to contain that word if the box is a larger area.
    public static func resolveWithSource(_ decision: GuidanceDecision, in snapshot: ScreenSnapshot) -> (target: ResolvedTarget, source: Source) {
        let element = decision.targetElementID.flatMap { id in snapshot.elements.first { $0.id == id } }
        let box = decision.targetBox.flatMap { globalRect(for: $0, in: snapshot.image) }

        switch (element, box) {
        case let (element?, box?):
            // A panel-sized area that doesn't even touch the element named inside it: the
            // element is the wrong one, not the area. On 2026-12-01 the window title, above a
            // chat panel, dragged the panel's box 152 points right and 45 up. The box is kept
            // as Claude's estimate instead.
            if isUnrelated(element.frame, to: box) { return (.region(box), .screenshot) }
            let corrected = area(box, anchoredBy: element.frame)
            // An unusable box leaves just the element, which keeps live tracking.
            guard corrected != element.frame else { return exact(element) }
            return (.region(corrected), .anchored)
        case let (element?, nil):
            if let control = enclosingControl(of: element, in: snapshot.elements) { return exact(control) }
            if let shape = visibleShape(around: element, in: snapshot.image) { return (.region(shape), .shape) }
            return exact(element)
        case let (nil, box?):
            guard let word = TextRecognitionPolicy.namedText(near: box, message: decision.message, in: snapshot.elements) else {
                return (.region(box), .screenshot)
            }
            let isWordSized = box.width * box.height <= word.frame.width * word.frame.height * wordSizedBoxRatio
            return (.region(isWordSized ? word.frame : area(box, anchoredBy: word.frame)), .snapped)
        case (nil, nil):
            return (.none, .none)
        }
    }

    /// Roles that are only the visible part of a control, such as the words on a button.
    static let partRoles: Set<String> = ["AXStaticText", "AXImage", "AXHeading"]
    /// A control more than this many times the area of its text is a region, such as a
    /// table row or a panel, not the button the text belongs to.
    static let enclosingAreaRatio: CGFloat = 40

    /// Web-based apps (Electron, browsers) list a button's words as a separate text element
    /// inside it. Pointing at the words boxes only them, so the control they belong to is
    /// used instead. It must hold them in the app's own structure: a control that only
    /// lies under them on screen, such as a tab behind an open menu, is something else.
    static func enclosingControl(of element: UIElementInfo, in elements: [UIElementInfo]) -> UIElementInfo? {
        guard partRoles.contains(element.role), element.frame.width > 0, element.frame.height > 0,
              let containerID = element.containerID,
              let control = elements.first(where: { $0.id == containerID }), control.isActionable
        else { return nil }
        let area = element.frame.width * element.frame.height
        guard control.frame.insetBy(dx: -1, dy: -1).contains(element.frame),
              control.frame.width * control.frame.height <= area * enclosingAreaRatio
        else { return nil }
        return control
    }

    /// The button drawn around some words when the app doesn't list the button itself.
    static func visibleShape(around element: UIElementInfo, in image: CapturedImage) -> CGRect? {
        guard partRoles.contains(element.role), let picture = ControlShape.image(fromJPEG: image.jpeg),
              let shape = ControlShape.bounds(around: pixelRect(for: element.frame, in: image), in: picture)
        else { return nil }
        return globalRect(for: TargetBox(x: shape.minX, y: shape.minY, width: shape.width, height: shape.height), in: image)
    }

    private static func exact(_ element: UIElementInfo) -> (target: ResolvedTarget, source: Source) {
        // Recognized text has no live handle, so it is tracked like a screen region.
        if element.role == TextRecognitionPolicy.ocrRole { return (.region(element.frame), .ocr) }
        return (.element(id: element.id, frame: element.frame), .tree)
    }

    /// Converts global points to screenshot pixels, the inverse of `globalRect`.
    static func pixelRect(for rect: CGRect, in image: CapturedImage) -> CGRect {
        let scaleX = image.pixelSize.width / max(image.globalFrame.width, 1)
        let scaleY = image.pixelSize.height / max(image.globalFrame.height, 1)
        return CGRect(
            x: (rect.minX - image.globalFrame.minX) * scaleX, y: (rect.minY - image.globalFrame.minY) * scaleY,
            width: rect.width * scaleX, height: rect.height * scaleY
        )
    }

    /// Intersection over union: 1 for the same rectangle, 0 for no overlap.
    static func overlap(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
        let intersection = lhs.intersection(rhs)
        guard !intersection.isNull else { return 0 }
        let shared = intersection.width * intersection.height
        let union = lhs.width * lhs.height + rhs.width * rhs.height - shared
        return union > 0 ? shared / union : 0
    }

    static let sameSpotOverlap: CGFloat = 0.5

    /// Resolves a target that must not land where the person already said was wrong.
    /// If the corrected target repeats a rejected spot, the model's own box is tried
    /// uncorrected; if that repeats one too, the step is shown without a highlight,
    /// so the instruction alone guides the person and Next advances it.
    public static func resolve(
        _ decision: GuidanceDecision, in snapshot: ScreenSnapshot, avoiding rejected: [CGRect]
    ) -> (target: ResolvedTarget, source: Source) {
        let resolved = resolveWithSource(decision, in: snapshot)
        func isRejected(_ frame: CGRect?) -> Bool {
            guard let frame else { return false }
            return rejected.contains { overlap($0, frame) >= sameSpotOverlap }
        }
        guard isRejected(resolved.target.frame) else { return resolved }
        if let box = decision.targetBox.flatMap({ globalRect(for: $0, in: snapshot.image) }), !isRejected(box) {
            return (.region(box), .screenshot)
        }
        return (.none, .rejected)
    }

    /// Converts a box in screenshot pixels to global points, clipped to the image.
    static func globalRect(for box: TargetBox, in image: CapturedImage) -> CGRect? {
        guard image.pixelSize.width > 0, image.pixelSize.height > 0 else { return nil }
        let clipped = CGRect(x: box.x, y: box.y, width: box.width, height: box.height)
            .intersection(CGRect(origin: .zero, size: image.pixelSize))
        guard !clipped.isNull, clipped.width >= 1, clipped.height >= 1 else { return nil }
        let scaleX = image.globalFrame.width / image.pixelSize.width
        let scaleY = image.globalFrame.height / image.pixelSize.height
        return CGRect(
            x: image.globalFrame.minX + clipped.minX * scaleX,
            y: image.globalFrame.minY + clipped.minY * scaleY,
            width: clipped.width * scaleX,
            height: clipped.height * scaleY
        )
    }

    /// Moves an estimated area the least distance needed to contain its anchor. An area
    /// narrower than its label, such as a toolbar section with one icon above a long
    /// title, is widened to include the label. A box smaller than the anchor itself, or
    /// one that would have to move far, is unreliable, so the anchor alone is used.
    static func area(_ box: CGRect, anchoredBy anchor: CGRect) -> CGRect {
        let padding: CGFloat = 4
        let padded = anchor.insetBy(dx: -padding, dy: -padding)
        guard padded.width <= box.width, padded.height <= box.height else {
            let isRealArea = box.width * box.height >= anchor.width * anchor.height
            let isNear = hypot(box.midX - anchor.midX, box.midY - anchor.midY) <= max(box.width, box.height, anchor.width) * 1.5
            return isRealArea && isNear ? box.union(padded) : anchor
        }
        var dx: CGFloat = 0
        var dy: CGFloat = 0
        if anchor.minX - padding < box.minX { dx = anchor.minX - padding - box.minX }
        if anchor.maxX + padding > box.maxX { dx = anchor.maxX + padding - box.maxX }
        if anchor.minY - padding < box.minY { dy = anchor.minY - padding - box.minY }
        if anchor.maxY + padding > box.maxY { dy = anchor.maxY + padding - box.maxY }
        guard hypot(dx, dy) <= max(box.width, box.height) * 1.5 else { return anchor }
        return box.offsetBy(dx: dx, dy: dy)
    }
}

public enum ScreenGeometry {
    /// Claude Opus 4.7 and later read images up to 2576 pixels on the long edge and
    /// 3.75 megapixels, with box coordinates 1:1 to image pixels.
    public static let maxImageLongEdge: CGFloat = 2576
    public static let maxImagePixels: CGFloat = 3_700_000

    /// Image pixels per screen point for the AI's picture of `region`: as sharp as the
    /// display itself, smaller only when the picture would exceed the model's limits.
    /// Never larger than the display's own density (`native`): enlarging adds no detail,
    /// and screen capture doesn't enlarge content anyway.
    public static func aiImageScale(for region: CGSize, native: CGFloat) -> CGFloat {
        guard region.width >= 1, region.height >= 1 else { return native }
        return min(
            maxImageLongEdge / max(region.width, region.height),
            (maxImagePixels / (region.width * region.height)).squareRoot(),
            native
        )
    }

    public struct DisplayInfo: Sendable, Equatable {
        public let id: UInt32
        public let frame: CGRect
        /// The display this one mirrors, or 0 when it shows its own picture.
        public let mirrorsDisplay: UInt32

        public init(id: UInt32, frame: CGRect, mirrorsDisplay: UInt32) {
            self.id = id
            self.frame = frame
            self.mirrorsDisplay = mirrorsDisplay
        }
    }

    /// The display to capture a window from: the one containing its center, never a
    /// mirror. A mirrored display reports the same frame as its source but can render at
    /// a different size, so capturing from it would put every screenshot position off by
    /// a scale factor.
    public static func captureDisplay(containing point: CGPoint, in displays: [DisplayInfo]) -> DisplayInfo? {
        let containing = displays.filter { $0.frame.contains(point) }
        return containing.first { $0.mirrorsDisplay == 0 } ?? containing.first
    }

    /// Converts an AppKit screen frame (bottom-left origin) to global top-left coordinates.
    public static func topLeftFrame(ofAppKitFrame frame: CGRect, primaryScreenHeight: CGFloat) -> CGRect {
        CGRect(x: frame.minX, y: primaryScreenHeight - frame.maxY, width: frame.width, height: frame.height)
    }

    /// Converts a global top-left rect into a view on the given screen.
    public static func local(_ rect: CGRect, inScreen screen: CGRect) -> CGRect {
        rect.offsetBy(dx: -screen.minX, dy: -screen.minY)
    }
}

public enum CalloutEdge: Sendable, Equatable { case right, left, below, above }

public enum CalloutLayout {
    /// Places a callout beside the target on the first side where it fits;
    /// if none fit, uses the roomiest side, clamped to the screen.
    public static func place(
        target: CGRect, calloutSize size: CGSize, bounds: CGRect, gap: CGFloat = 56
    ) -> (frame: CGRect, edge: CalloutEdge) {
        let candidates: [(CalloutEdge, CGRect, CGFloat)] = [
            (.right, CGRect(x: target.maxX + gap, y: target.midY - size.height / 2, width: size.width, height: size.height),
             bounds.maxX - target.maxX),
            (.left, CGRect(x: target.minX - gap - size.width, y: target.midY - size.height / 2, width: size.width, height: size.height),
             target.minX - bounds.minX),
            (.below, CGRect(x: target.midX - size.width / 2, y: target.maxY + gap, width: size.width, height: size.height),
             bounds.maxY - target.maxY),
            (.above, CGRect(x: target.midX - size.width / 2, y: target.minY - gap - size.height, width: size.width, height: size.height),
             target.minY - bounds.minY),
        ]
        func clamp(_ rect: CGRect) -> CGRect {
            CGRect(
                x: min(max(rect.minX, bounds.minX + 8), bounds.maxX - rect.width - 8),
                y: min(max(rect.minY, bounds.minY + 8), bounds.maxY - rect.height - 8),
                width: rect.width, height: rect.height
            )
        }
        for (edge, frame, _) in candidates where bounds.insetBy(dx: 8, dy: 0).contains(CGRect(x: frame.minX, y: bounds.midY, width: frame.width, height: 0))
            && frame.minY >= bounds.minY - size.height / 2 && frame.maxY <= bounds.maxY + size.height / 2 {
            let clamped = clamp(frame)
            if !clamped.intersects(target) { return (clamped, edge) }
        }
        let roomiest = candidates.max { $0.2 < $1.2 } ?? candidates[0]
        return (clamp(roomiest.1), roomiest.0)
    }
}
