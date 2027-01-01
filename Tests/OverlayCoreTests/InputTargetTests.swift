import Testing
@testable import OverlayCore

/// Which app input went to: a global monitor's copy of an event names the monitor itself as the
/// target, so the helper once dropped every click and key press as Overlay's own, and steps never
/// moved on by themselves.
@Suite struct InputTargetTests {
    private let owners: [Int: Int32] = [20623: 46356, 30001: 400]

    @Test func aClickOrScrollBelongsToTheAppOwningItsWindow() {
        let pid = InputTarget.pid(windowNumber: 20623, isKey: false, windowOwner: { owners[$0] }, frontmost: { 999 })
        #expect(pid == 46356)
    }

    @Test func aClickOnOverlaysOwnPanelBelongsToOverlay() {
        // The panel's window is owned by the Electron app, which the helper leaves out.
        let pid = InputTarget.pid(windowNumber: 30001, isKey: false, windowOwner: { owners[$0] }, frontmost: { 46356 })
        #expect(pid == 400)
        #expect(OverlayProcesses.helper(own: 500, parent: 400, environment: [:]).contains(pid ?? 0))
    }

    @Test func aKeyPressWithoutAWindowGoesToTheAppInFront() {
        let pid = InputTarget.pid(windowNumber: 0, isKey: true, windowOwner: { owners[$0] }, frontmost: { 46356 })
        #expect(pid == 46356)
    }

    @Test func aClickWithNoKnownWindowHasNoApp() {
        // Not the app in front: a click can land on any window.
        #expect(InputTarget.pid(windowNumber: 0, isKey: false, windowOwner: { owners[$0] }, frontmost: { 46356 }) == nil)
        #expect(InputTarget.pid(windowNumber: 777, isKey: false, windowOwner: { owners[$0] }, frontmost: { 46356 }) == nil)
    }

    @Test func aWindowGoneBeforeItsKeyPressIsReadFallsBackToTheAppInFront() {
        #expect(InputTarget.pid(windowNumber: 777, isKey: true, windowOwner: { owners[$0] }, frontmost: { 46356 }) == 46356)
    }

    @Test func windowOwnersAreRememberedAndStartOverWhenFull() {
        var known = WindowOwners()
        #expect(known.owner(of: 1) == nil)
        known.remember(42, of: 1)
        #expect(known.owner(of: 1) == 42)
        for window in 2...WindowOwners.capacity { known.remember(7, of: window) }
        #expect(known.owner(of: 1) == 42) // Exactly full: still kept.
        known.remember(9, of: WindowOwners.capacity + 1)
        #expect(known.owner(of: 1) == nil)
        #expect(known.owner(of: WindowOwners.capacity + 1) == 9)
    }
}
