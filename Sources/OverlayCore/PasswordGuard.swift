import CoreGraphics
import Foundation

/// Finds passwords that the app doesn't mark as password fields, so they're blacked out before
/// a screenshot leaves the Mac. Fields the app does mark are handled by `UIElementInfo.isSecure`.
///
/// Three signs, each covering what the others miss:
/// - a text field labelled "Password": a shown password ("Show password" turns the field into an
///   ordinary one);
/// - macOS saying the app has secure typing on: a password field is focused;
/// - text read next to the word "Password", in apps that list few controls.
public enum PasswordGuard {
    /// Whole labels, not parts of them: "Forgot password?" and "Show password" aren't fields.
    /// The languages the word is most often seen in, compared without accents or case.
    private static let words: Set<String> = [
        "password", "passcode", "passphrase", "pin", "pin code", "passwort", "kennwort", "mot de passe", "contrasena", "senha",
        "palavra-passe", "wachtwoord", "haslo", "parola", "sifre", "пароль", "密码", "密碼", "パスワード", "비밀번호", "पासवर्ड", "كلمة المرور",
        "security code", "cvv", "cvc", "one-time code", "verification code", "secret key", "api key", "recovery key",
    ]
    private static let before: Set<String> = [
        "your", "current", "old", "new", "confirm", "enter", "repeat", "retype", "re-enter", "verify", "choose", "create", "a", "the",
        "master", "account", "login", "admin", "user", "wi-fi", "wifi", "network",
    ]
    private static let after: Set<String> = ["again", "required", "(required)", "confirmation"]
    /// Words seen next to a password field that are never the password.
    private static let notPasswords: Set<String> = [
        "show", "hide", "ok", "cancel", "next", "back", "continue", "submit", "login", "log in", "signin", "sign in", "sign up", "signup",
        "register", "username", "email", "e-mail", "remember me", "help", "optional", "required", "unlock", "connect", "save", "done",
    ]
    private static let textFields: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

    public static func isPasswordLabel(_ label: String?) -> Bool {
        guard let label, label.count <= 60 else { return false }
        var parts = plain(label).split(separator: " ").map(String.init)
        while let last = parts.last, after.contains(last), parts.count > 1 { parts.removeLast() }
        while let first = parts.first, before.contains(first), parts.count > 1 { parts.removeFirst() }
        return words.contains(parts.joined(separator: " "))
    }

    /// A text field the app lists as an ordinary one, whose label says it holds a password.
    public static func isPasswordField(role: String, label: String?) -> Bool {
        textFields.contains(role) && isPasswordLabel(label)
    }

    public enum SecureTyping: Equatable, Sendable {
        /// Nothing more to hide.
        case covered
        /// The field being typed in, to black out.
        case hide(CGRect)
        /// A password is being typed somewhere Overlay can't see: take no screenshot.
        case stop
    }

    /// Terminals offer secure typing for everything typed, and never show a password.
    private static let terminals: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "net.kovidgoyal.kitty", "dev.warp.Warp-Stable",
    ]

    /// What to do while macOS has secure typing on. `owner` is the process that turned it on.
    public static func secureTyping(
        owner: Int32?, app: Int32, bundleID: String, marked: [CGRect], focused: (role: String, frame: CGRect)?, window: CGRect
    ) -> SecureTyping {
        guard let owner, owner == app, !terminals.contains(bundleID), !marked.contains(where: { $0.intersects(window) }) else {
            return .covered
        }
        // The focused element is only trusted to be the field when it's shaped like one: in a
        // custom-drawn app it's often the whole window.
        if let focused, textFields.contains(focused.role), focused.frame.width > 0, focused.frame.height > 0, focused.frame.height <= 120 {
            return .hide(focused.frame)
        }
        return .stop
    }

    /// Text beside or under a password label that could be the password itself.
    public static func exposed(in text: [ScreenText]) -> [CGRect] {
        let labels = text.filter { isPasswordLabel($0.text) }
        let inOne = text.compactMap(valueAfterLabel)
        let near = text.filter { item in
            couldBePassword(item.text) && labels.contains { isBeside(item.frame, $0.frame) || isUnder(item.frame, $0.frame) }
        }
        return inOne + near.map(\.frame)
    }

    /// The text that isn't in a hidden area, so a password is never listed as words either.
    public static func visible(_ text: [ScreenText], hiding hidden: [CGRect]) -> [ScreenText] {
        text.filter { item in !hidden.contains { $0.contains(CGPoint(x: item.frame.midX, y: item.frame.midY)) } }
    }

    /// "Password: abc123" read as one line. The whole line is hidden.
    private static func valueAfterLabel(_ item: ScreenText) -> CGRect? {
        let parts = item.text.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2, isPasswordLabel(parts[0]), couldBePassword(parts[1]) else { return nil }
        return item.frame
    }

    /// Passwords are one word, and not the name of a nearby button.
    private static func couldBePassword(_ text: String) -> Bool {
        let value = plain(text)
        return value.count >= 3 && !text.trimmingCharacters(in: .whitespaces).contains(" ") && !notPasswords.contains(value) && !isPasswordLabel(text)
    }

    private static func isBeside(_ item: CGRect, _ label: CGRect) -> Bool {
        abs(item.midY - label.midY) <= label.height && item.minX >= label.maxX - 2 && item.minX - label.maxX <= label.height * 12
    }

    private static func isUnder(_ item: CGRect, _ label: CGRect) -> Bool {
        item.minY >= label.maxY - 2 && item.minY - label.maxY <= label.height * 2 && abs(item.minX - label.minX) <= label.height * 3
    }

    private static func plain(_ text: String) -> String {
        text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: Locale(identifier: "en_US"))
            .trimmingCharacters(in: CharacterSet(charactersIn: " :*…."))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
