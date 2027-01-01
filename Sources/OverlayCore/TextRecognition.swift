import CoreGraphics
import Foundation

/// Feature flag for on-device OCR, so the same build can be compared with and without it.
public enum OCRMode: String, Sendable, CaseIterable {
    case off, auto, always

    public static let defaultsKey = "OCRMode"
    public static let `default` = OCRMode.auto
}

/// A piece of text read from the screenshot, in global top-left points.
public struct ScreenText: Sendable, Equatable {
    public let text: String
    public let frame: CGRect

    public init(text: String, frame: CGRect) {
        self.text = text
        self.frame = frame
    }
}

public enum TextRecognitionPolicy {
    public static let ocrRole = "OCRText"
    static let minimumLabeledControls = 40
    static let minimumLabeledShare = 0.6

    /// Option B: in auto mode, read text only when the UI tree is too poor to rely on,
    /// so well-built apps pay nothing.
    public static func shouldRun(_ mode: OCRMode, treeElements: [UIElementInfo]) -> Bool {
        switch mode {
        case .off: return false
        case .always: return true
        case .auto:
            let actionable = treeElements.filter(\.isActionable)
            let labeled = actionable.filter { !($0.label ?? "").isEmpty }.count
            let share = actionable.isEmpty ? 0 : Double(labeled) / Double(actionable.count)
            return labeled < minimumLabeledControls || share < minimumLabeledShare
        }
    }

    /// Adds recognized text as extra elements. Text the tree already labels is dropped,
    /// but text on an unlabeled control is kept, because it is that control's only name.
    public static func merge(tree: [UIElementInfo], text: [ScreenText]) -> [UIElementInfo] {
        var merged = tree
        var index = 0
        for item in text {
            let center = CGPoint(x: item.frame.midX, y: item.frame.midY)
            let alreadyKnown = tree.contains { element in
                guard element.frame.contains(center), let label = element.label?.lowercased(), !label.isEmpty else { return false }
                let words = item.text.lowercased()
                return label.contains(words) || words.contains(label)
            }
            guard !alreadyKnown else { continue }
            merged.append(UIElementInfo(id: "t\(index)", role: ocrRole, label: item.text, frame: item.frame))
            index += 1
        }
        return merged
    }

    /// Option C: finds recognized text that the instruction names, near an estimated box.
    /// The search reaches a full box height above and below, because estimates for
    /// toolbar groups are most often off vertically.
    public static func namedText(near box: CGRect, message: String, in elements: [UIElementInfo]) -> UIElementInfo? {
        let message = message.lowercased()
        let searchArea = box.insetBy(dx: -box.width * 0.25 - 8, dy: -box.height - 8)
        let matches = elements.filter { element in
            guard element.role == ocrRole, let label = element.label?.lowercased(), label.count >= 3 else { return false }
            return element.frame.intersects(searchArea) && message.contains(label)
        }
        // With several candidates, prefer the one the model's box covers most, then the nearest.
        return matches.max { lhs, rhs in
            let (left, right) = (overlap(lhs.frame, box), overlap(rhs.frame, box))
            return left == right ? distance(lhs.frame, box) > distance(rhs.frame, box) : left < right
        }
    }

    private static func distance(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
        hypot(lhs.midX - rhs.midX, lhs.midY - rhs.midY)
    }

    static func overlap(_ lhs: CGRect, _ rhs: CGRect) -> CGFloat {
        let intersection = lhs.intersection(rhs)
        return intersection.isNull ? 0 : intersection.width * intersection.height
    }
}
