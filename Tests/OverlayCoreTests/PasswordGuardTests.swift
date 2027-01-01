import CoreGraphics
import Testing
@testable import OverlayCore

/// Passwords the app doesn't mark as such are still blacked out.
@Suite struct PasswordGuardTests {
    private let window = CGRect(x: 0, y: 0, width: 1000, height: 700)

    private func text(_ text: String, x: CGFloat, y: CGFloat, width: CGFloat = 100) -> ScreenText {
        ScreenText(text: text, frame: CGRect(x: x, y: y, width: width, height: 16))
    }

    @Test(arguments: [
        "Password", "password:", "Password *", "Your password", "Confirm new password", "Enter your PIN", "Passcode", "Password (required)",
        "Wi-Fi password", "Contraseña", "Mot de passe", "Passwort", "密码", "Verification code",
    ]) func aPasswordLabel(label: String) {
        #expect(PasswordGuard.isPasswordLabel(label))
    }

    @Test(arguments: ["Forgot password?", "Show password", "Change password…", "Passwords", "Pinned", "Email", "", "Password must have 8 characters"])
    func notAPasswordLabel(label: String) {
        #expect(!PasswordGuard.isPasswordLabel(label))
    }

    @Test func aShownPasswordIsAnOrdinaryFieldLabelledPassword() {
        #expect(PasswordGuard.isPasswordField(role: "AXTextField", label: "Password"))
        #expect(!PasswordGuard.isPasswordField(role: "AXButton", label: "Password"))
        #expect(!PasswordGuard.isPasswordField(role: "AXTextField", label: "Email"))
        #expect(!PasswordGuard.isPasswordField(role: "AXTextField", label: nil))
    }

    // MARK: Secure typing

    private func secureTyping(
        owner: Int32? = 5, bundleID: String = "com.example.app", marked: [CGRect] = [], focused: (role: String, frame: CGRect)? = nil
    ) -> PasswordGuard.SecureTyping {
        PasswordGuard.secureTyping(owner: owner, app: 5, bundleID: bundleID, marked: marked, focused: focused, window: window)
    }

    @Test func aPasswordTypedInAFieldThatCantBeFoundStopsTheScreenshot() {
        #expect(secureTyping() == .stop)
        // A custom-drawn app's focus is often its whole canvas.
        #expect(secureTyping(focused: ("AXGroup", window)) == .stop)
        #expect(secureTyping(focused: ("AXTextArea", window)) == .stop)
    }

    @Test func aFocusedFieldIsHiddenInstead() {
        let field = CGRect(x: 300, y: 200, width: 240, height: 28)
        #expect(secureTyping(focused: ("AXTextField", field)) == .hide(field))
    }

    @Test func secureTypingElsewhereOrAlreadyCoveredChangesNothing() {
        #expect(secureTyping(owner: nil) == .covered)
        #expect(secureTyping(owner: 9) == .covered)
        #expect(secureTyping(marked: [CGRect(x: 300, y: 200, width: 240, height: 28)]) == .covered)
        #expect(secureTyping(marked: [CGRect(x: 2000, y: 200, width: 240, height: 28)]) == .stop) // In another window.
        #expect(secureTyping(bundleID: "com.apple.Terminal") == .covered)
    }

    // MARK: Text on screen

    @Test func textBesideOrUnderAPasswordLabelIsHidden() {
        let beside = text("hunter22", x: 220, y: 101), under = text("Tr0ub4dor", x: 102, y: 322)
        let all = [
            text("Username", x: 100, y: 60), text("someone", x: 220, y: 60), text("Password", x: 100, y: 100), beside,
            text("New password", x: 100, y: 300), under, text("Settings", x: 100, y: 600),
        ]
        let hidden = PasswordGuard.exposed(in: all)
        #expect(Set(hidden.map(\.minY)) == [101, 322])
        #expect(PasswordGuard.visible(all, hiding: hidden).map(\.text) == ["Username", "someone", "Password", "New password", "Settings"])
    }

    @Test func aLabelAndPasswordReadAsOneLineAreHiddenTogether() {
        let line = text("Password: hunter22", x: 100, y: 100)
        #expect(PasswordGuard.exposed(in: [line]) == [line.frame])
        #expect(PasswordGuard.exposed(in: [text("Password: at least 8 characters", x: 100, y: 100)]).isEmpty)
    }

    @Test func buttonsAndSentencesNearAPasswordStayVisible() {
        let all = [
            text("Password", x: 100, y: 100), text("Show", x: 220, y: 100), text("Sign in", x: 100, y: 124), text("Forgot password?", x: 100, y: 130),
            text("Continue", x: 100, y: 126), text("Faraway", x: 900, y: 100), text("Password", x: 100, y: 400),
        ]
        #expect(PasswordGuard.exposed(in: all).isEmpty)
    }

    @Test func aScreenWithoutAPasswordLabelHidesNothing() {
        #expect(PasswordGuard.exposed(in: [text("Board", x: 100, y: 100), text("Arduino", x: 220, y: 100)]).isEmpty)
    }
}
