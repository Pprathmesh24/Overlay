import ApplicationServices
import CoreGraphics
import Foundation
import OverlayCore

/// AXUIElement is a thread-safe CF handle that Swift doesn't mark Sendable.
struct AXHandle: @unchecked Sendable {
    let element: AXUIElement
}

struct AXNodeSnapshot {
    var role: String?
    var subrole: String?
    var title: String?
    var description: String?
    var placeholder: String?
    var stringValue: String?
    /// The value when it's a number, as a checkbox's 0 or 1.
    var numberValue: Int?
    var frame: CGRect?
    var isEnabled = true
    var children: [AXUIElement] = []
}

enum AXReader {
    private static let attributes = [
        "AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXPlaceholderValue",
        "AXValue", "AXPosition", "AXSize", "AXEnabled", "AXChildren",
    ]

    static func element(_ parent: AXUIElement, _ name: String) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(parent, name as CFString, &value) == .success, let value,
              CFGetTypeID(value) == AXUIElementGetTypeID()
        else { return nil }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    static func elements(_ parent: AXUIElement, _ name: String) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(parent, name as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    static func string(_ parent: AXUIElement, _ name: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(parent, name as CFString, &value) == .success else { return nil }
        return value as? String
    }

    static func frame(_ element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, "AXPosition" as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, "AXSize" as CFString, &size) == .success
        else { return nil }
        return makeFrame(position: position, size: size)
    }

    /// Batched read: one IPC round trip per node instead of ten.
    static func snapshot(_ element: AXUIElement) -> AXNodeSnapshot? {
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &raw) == .success,
              let values = raw as? [CFTypeRef], values.count == attributes.count
        else { return nil }
        var node = AXNodeSnapshot()
        node.role = values[0] as? String
        node.subrole = values[1] as? String
        node.title = values[2] as? String
        node.description = values[3] as? String
        node.placeholder = values[4] as? String
        node.stringValue = values[5] as? String
        if node.stringValue == nil { node.numberValue = (values[5] as? NSNumber)?.intValue }
        node.frame = makeFrame(position: values[6], size: values[7])
        if let enabled = values[8] as? Bool { node.isEnabled = enabled }
        node.children = values[9] as? [AXUIElement] ?? []
        return node
    }

    private static func makeFrame(position: CFTypeRef?, size: CFTypeRef?) -> CGRect? {
        guard let position, let size,
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
              AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &extent)
        else { return nil }
        return CGRect(origin: point, size: extent)
    }
}

/// Walks the visible accessibility tree within fixed node and time budgets.
struct AXTreeWalker {
    struct Result {
        var elements: [UIElementInfo] = []
        var handles: [String: AXHandle] = [:]
        var fingerprint = Hasher()
    }

    private static let textRoles: Set<String> = ["AXStaticText", "AXHeading", "AXImage"]
    private static let structuralFingerprintRoles: Set<String> = ["AXHeading", "AXSheet", "AXPopover", "AXMenu", "AXDialog"]

    var maxNodes = 4000
    var maxChildren = 300
    var maxDepth = 60
    var timeBudget: TimeInterval = 1.5

    func walk(roots: [(element: AXUIElement, clip: CGRect?)]) -> Result {
        var result = Result()
        let deadline = Date().addingTimeInterval(timeBudget)
        var visited = 0
        // The menu path ("File", "Export") travels down so each menu item knows where it
        // lives, and the nearest clickable control so its words know which button they're on.
        var queue: [(AXUIElement, CGRect?, Int, [String], String?)] = roots.map { ($0.element, $0.clip, 0, [], nil) }
        var head = 0

        while head < queue.count, visited < maxNodes, Date() < deadline {
            let (element, clip, depth, menuPath, container) = queue[head]
            head += 1
            visited += 1
            guard let node = AXReader.snapshot(element) else { continue }
            let label = Self.label(of: node)

            var childContainer = container
            if let frame = node.frame, frame.width > 0, frame.height > 0 {
                if let clip, !frame.intersects(clip) { continue } // Scrolled out of view.
                let id = record(node, label: label, frame: frame, menuPath: menuPath, container: container, handle: element, into: &result)
                if let id, let role = node.role, UIElementInfo.actionableRoles.contains(role) { childContainer = id }
            }
            guard depth < maxDepth else { continue }
            var childPath = menuPath
            if let label, node.role == "AXMenuBarItem" {
                childPath = [label]
            } else if let label, node.role == "AXMenuItem", !node.children.isEmpty {
                childPath = menuPath + [label] // A submenu.
            }
            for child in node.children.prefix(maxChildren) {
                queue.append((child, clip, depth + 1, childPath, childContainer))
            }
        }
        return result
    }

    /// One element as the walk would list it (role and label), to match it after a rebuild.
    static func control(of element: AXUIElement) -> FocusChange.Control? {
        guard let node = AXReader.snapshot(element), let role = node.role, let frame = node.frame else { return nil }
        let isSecure = isPassword(role: role, node)
        return FocusChange.Control(
            role: isSecure ? "AXTextField" : role, label: isSecure ? (label(of: node) ?? "Password") : label(of: node), frame: frame
        )
    }

    /// Marked as a password field by the app, or an ordinary field labelled as one (a shown password).
    private static func isPassword(role: String, _ node: AXNodeSnapshot) -> Bool {
        role == "AXSecureTextField" || node.subrole == "AXSecureTextField" || PasswordGuard.isPasswordField(role: role, label: label(of: node))
    }

    private static func label(of node: AXNodeSnapshot) -> String? {
        // Values of input fields are deliberately never read into the prompt.
        let textValue = node.role == "AXStaticText" ? node.stringValue : nil
        return [node.title, node.description, node.placeholder, textValue]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
    }

    /// Adds the node when it's worth listing, and returns its id.
    @discardableResult
    private func record(
        _ node: AXNodeSnapshot, label: String?, frame: CGRect, menuPath: [String], container: String?, handle: AXUIElement,
        into result: inout Result
    ) -> String? {
        guard let role = node.role else { return nil }
        let isSecure = Self.isPassword(role: role, node)
        let normalizedRole = isSecure ? "AXTextField" : role
        let isActionable = UIElementInfo.actionableRoles.contains(normalizedRole)
        let isMenuItem = role == "AXMenuItem" && !menuPath.isEmpty

        let isOn = UIElementInfo.toggleState(role: normalizedRole, value: node.numberValue)

        var id: String?
        if isActionable || isSecure || (Self.textRoles.contains(role) && label != nil) {
            let newID = "e\(result.elements.count)"
            result.elements.append(UIElementInfo(
                id: newID, role: normalizedRole, label: isSecure ? (label ?? "Password") : label,
                frame: frame, isEnabled: node.isEnabled, isSecure: isSecure, menuPath: isMenuItem ? menuPath : nil,
                containerID: container, isOn: isOn
            ))
            result.handles[newID] = AXHandle(element: handle)
            id = newID
        }
        if isActionable || Self.structuralFingerprintRoles.contains(role) {
            result.fingerprint.combine(role)
            result.fingerprint.combine(label)
            // Turning on a checkbox or picking a radio button changes nothing else, and it is
            // often the whole step: without its state such a step would wait for Next.
            if let isOn { result.fingerprint.combine(isOn) }
        }
        return id
    }
}
