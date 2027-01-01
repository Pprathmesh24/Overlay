import Carbon.HIToolbox

/// System-wide shortcut through Carbon, which needs no extra permission. Reports both the
/// press and the release, so holding it can mean something else than pressing it. A process can
/// hold several (the helper: ⌃⌥Space and ⌃⌥D); each is told apart by its id. Used by the Swift
/// app and by the helper (`native/macos`).
@MainActor
public final class GlobalHotKey {
    private struct Handlers {
        let pressed: @MainActor () -> Void
        let released: @MainActor () -> Void
    }

    private static var handlers: [UInt32: Handlers] = [:]
    private static var nextID: UInt32 = 1
    private static var handlerInstalled = false
    private var reference: EventHotKeyRef?
    /// The system's answer to registering: not `noErr` when another app already holds the same
    /// shortcut, such as the Swift app while the helper runs.
    public let status: OSStatus

    public var isRegistered: Bool { status == noErr }

    /// ⌃⌥Space, Overlay's shortcut.
    public static func controlOptionSpace(
        pressed: @escaping @MainActor () -> Void, released: @escaping @MainActor () -> Void
    ) -> GlobalHotKey {
        GlobalHotKey(keyCode: UInt32(kVK_Space), modifiers: UInt32(controlKey | optionKey), pressed: pressed, released: released)
    }

    /// ⌃⌥D: held, the person draws around what they mean.
    public static func controlOptionD(
        pressed: @escaping @MainActor () -> Void, released: @escaping @MainActor () -> Void
    ) -> GlobalHotKey {
        GlobalHotKey(keyCode: UInt32(kVK_ANSI_D), modifiers: UInt32(controlKey | optionKey), pressed: pressed, released: released)
    }

    public init(keyCode: UInt32, modifiers: UInt32, pressed: @escaping @MainActor () -> Void, released: @escaping @MainActor () -> Void) {
        let id = Self.nextID
        Self.nextID += 1
        Self.handlers[id] = Handlers(pressed: pressed, released: released)
        Self.installHandler()
        status = RegisterEventHotKey(keyCode, modifiers, EventHotKeyID(signature: 0x4F564C59, id: id), GetApplicationEventTarget(), 0, &reference)
    }

    /// One Carbon handler for every shortcut: it reads which one from the event.
    private static func installHandler() {
        guard !handlerInstalled else { return }
        handlerInstalled = true
        var eventTypes = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            guard let event else { return noErr }
            var hotKeyID = EventHotKeyID()
            let read = GetEventParameter(
                event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                MemoryLayout<EventHotKeyID>.size, nil, &hotKeyID
            )
            guard read == noErr else { return noErr }
            let isRelease = GetEventKind(event) == UInt32(kEventHotKeyReleased)
            let id = hotKeyID.id
            Task { @MainActor in
                guard let handlers = GlobalHotKey.handlers[id] else { return }
                if isRelease { handlers.released() } else { handlers.pressed() }
            }
            return noErr
        }, 2, &eventTypes, nil, nil)
    }
}
