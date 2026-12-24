import ApplicationServices
import Foundation

/// What one app answered to a read of its windows.
enum WindowsRead {
    case answer([AXUIElement])
    /// The app gave no answer, so nobody knows its windows.
    case noAnswer(AXError)

    /// `before` runs before each message to the app, for example to set its limit.
    static func of(_ app: AXUIElement, before: () -> Void = {}) -> WindowsRead {
        ask { name in
            before()
            return app.rawRead(name)
        }
    }

    /// `message` reads one attribute of the app. The self-test uses a fake.
    static func ask(_ message: (String) -> (AXError, CFTypeRef?)) -> WindowsRead {
        // First and always: Chromium turns on its accessibility only when a client
        // reads the role of the app.
        let role = message(kAXRoleAttribute as String).0
        let (error, ref) = message(kAXWindowsAttribute as String)
        return judge(error, ref as? [AXUIElement], role: role)
    }

    /// Pure.
    static func judge(_ error: AXError, _ list: [AXUIElement]?, role: AXError) -> WindowsRead {
        if let list, !list.isEmpty { return .answer(list) }
        guard [.success, .noValue, .attributeUnsupported].contains(error) else { return .noAnswer(error) }
        return role == .success ? .answer([]) : .noAnswer(role)
    }

    static func refusal(_ error: AXError) -> [String: Any] {
        ["code": "app_no_answer", "axError": axErrorName(error),
         "error": "the app did not answer, so its windows are not known. This does not prove that it has no window. Try again"]
    }
}

/// `AXConfirm` in a text field with no keyboard focus can do nothing and still give success.
enum ConfirmCheck {
    static func warning(action: String, role: String?, focused: Bool?) -> String? {
        guard action == "AXConfirm", focused == false, ["AXTextField", "AXComboBox"].contains(role ?? "") else { return nil }
        return "the field had no keyboard focus, so possibly nothing occurred. For a new page, use open with url"
    }
}
