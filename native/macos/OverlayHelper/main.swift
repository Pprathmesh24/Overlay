import AppKit
import OverlayPlatform

// The Electron app's native helper for macOS (native/PROTOCOL.md). Started by the app, it answers
// JSON lines on stdout and exits when its stdin closes, so it never outlives the app.

let launched = ContinuousClock.now
// A write to a closed pipe then fails with an error, and the helper exits in order.
signal(SIGPIPE, SIG_IGN)
// stderr is for crashes only.
NaturalSpeaker.keepLibraryLogsOffConsole()
// Overlay's settings (OCR mode, voice, apps blocked by IT) are read from the Swift app's domain.
UserDefaults.standard.addSuite(named: "com.overlay.guide")

let helper = Helper(launched: launched)
let application = NSApplication.shared
// No Dock icon or menu bar; Carbon's shortcut and parts of AppKit still need a running app.
application.setActivationPolicy(.accessory)
application.delegate = helper

// Quitting the app may end the helper with a signal: the sound is put back first.
let signalSources = [SIGTERM, SIGINT].map { number in
    signal(number, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { MainActor.assumeIsolated { Helper.current?.finish(reason: "signal") } }
    source.resume()
    return source
}

application.run()
