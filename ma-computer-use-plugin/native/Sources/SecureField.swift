import ApplicationServices
import Foundation

/// H-06: the decisions that keep the value of a password field out of each
/// response and out of the action log. Pure: the AX reads are in
/// AXElement.swift, and SelfTest.swift checks each rule. Nothing here logs.
enum SecureField {
    static let redacted = "[redacted]"
    static let role = "AXSecureTextField"

    /// The parents that a direct read (`describe`, `getValue`, `focused`,
    /// `elementAtPoint`, `setValue`) checks. `snapshot` and `find` do not need
    /// it: they never walk into a secure element.
    static let maxHops = 6

    /// The top of a tree: only these can have no parent.
    static let topRoles: Set<String> = ["AXApplication", "AXWindow"]

    /// Roles that hold other elements and are never a text field. When only
    /// the subrole read of one fails, its subtree stays readable.
    static let containerRoles: Set<String> = topRoles.union([
        "AXSheet", "AXGroup", "AXWebArea", "AXScrollArea", "AXSplitGroup", "AXToolbar",
        "AXMenuBar", "AXTable", "AXOutline", "AXRow", "AXCell",
    ])

    /// A shorter secret hides a label only as a full word. Else the label
    /// "Password" goes away while the user has typed "p", and that is a hint.
    static let minCompareLength = 4

    /// One attribute read. `failed` is an AX error or a wrong type, not a
    /// missing attribute.
    enum Read: Equatable {
        case text(String)
        case absent
        case failed
    }

    enum Verdict: Equatable {
        case plain
        case secure        // the field itself
        case insideSecure  // a near ancestor is a secure field
        case unreadable    // the role, subrole or parent cannot be read
    }

    /// The role, the subrole and the verdict from one set of reads.
    struct Kind {
        var role: String?
        var subrole: String?
        var verdict: Verdict
    }

    /// One step up from an element.
    enum Parent {
        case element(role: Read, subrole: Read)
        case none
        case failed
    }

    /// The result of a role or subrole read.
    static func textRead(_ err: AXError, _ value: Any?) -> Read {
        switch err {
        case .success: return (value as? String).map { .text($0) } ?? .failed
        case .noValue, .attributeUnsupported: return .absent
        default: return .failed
        }
    }

    /// The result of a value read, for the compare in `label` only.
    static func secretRead(_ err: AXError, _ value: Any?) -> Read {
        guard err == .success else { return textRead(err, nil) }
        if let s = value as? String { return .text(s) }
        if let a = value as? NSAttributedString { return .text(a.string) }
        if let n = value as? NSNumber { return .text(n.stringValue) }
        return .failed
    }

    static func isSecure(role r: String?, subrole: String?) -> Bool {
        r == role || subrole == role
    }

    /// The verdict for one element alone. `AXSecureTextField` is Apple's
    /// standard `kAXSecureTextFieldSubrole` (`AXRoleConstants.h:408`) paired
    /// with `AXTextField`, so a failed subrole read is not `plain`, except for
    /// a container.
    static func verdict(role: Read, subrole: Read) -> Verdict {
        if isSecure(role: text(role), subrole: text(subrole)) { return .secure }
        guard let r = text(role) else { return .unreadable }
        if subrole == .failed, !containerRoles.contains(r) { return .unreadable }
        return .plain
    }

    /// The kind of one element alone. Each caller needs the subrole, also of a
    /// container: an app can put the secure subrole on it.
    static func kind(role: Read, subrole: Read) -> Kind {
        Kind(role: text(role), subrole: text(subrole), verdict: verdict(role: role, subrole: subrole))
    }

    /// The step for an element that gives no parent. Only the top of a tree
    /// has none. Another element is detached, possibly from a secure field.
    static func missingParent(ofRole role: String?) -> Parent {
        role.map(topRoles.contains) == true ? .none : .failed
    }

    /// The verdict with the near ancestors. `parent(i)` reads ancestor `i`
    /// (0 is the direct parent), and is called only while it is necessary.
    static func verdict(own: Verdict, parent: (Int) -> Parent) -> Verdict {
        guard own == .plain else { return own }
        for i in 0..<maxHops {
            switch parent(i) {
            case .none: return .plain
            case .failed: return .unreadable
            case .element(let role, let subrole):
                switch verdict(role: role, subrole: subrole) {
                case .secure, .insideSecure: return .insideSecure
                case .unreadable: return .unreadable
                case .plain:
                    if topRoles.contains(text(role) ?? "") { return .plain }
                }
            }
        }
        return .plain
    }

    /// The value for a response. Never nil when it is not plain: a nil would
    /// start the raw fallback in `getValue`.
    static func shown(_ value: @autoclosure () -> String?, _ v: Verdict) -> String? {
        v == .plain ? value() : redacted
    }

    /// `find valueContains`. Only a plain value can match, so a caller cannot
    /// test a guess.
    static func matches(_ value: @autoclosure () -> String?, contains needle: String, _ v: Verdict) -> Bool {
        guard v == .plain else { return false }
        return value()?.localizedCaseInsensitiveContains(needle) ?? false
    }

    /// True when `find` cannot answer the value test for an element that the
    /// other filters accept. Then the search is not complete, so `wait gone`
    /// does not take 0 matches as proof. It does not depend on the value.
    static func valueTestIsBlind(_ needle: String?, othersMatch: Bool, _ v: Verdict) -> Bool {
        needle != nil && othersMatch && v != .plain
    }

    /// The same for the `title` test: with a failed secret read, `label` hides
    /// each text of the field.
    static func titleTestIsBlind(_ needle: String?, othersMatch: Bool, secret: Read) -> Bool {
        needle != nil && othersMatch && secret == .failed
    }

    static func walksChildren(_ v: Verdict) -> Bool { v == .plain }

    /// The only label filter: a title, description or help for a response. On
    /// a secure field, nil when it shows the value or when the value cannot be
    /// read for the compare. In the other cases that are not plain, always nil.
    static func label(_ s: String?, secret: @autoclosure () -> Read, _ v: Verdict) -> String? {
        guard let s, !s.isEmpty, v != .plain else { return s }
        guard v == .secure else { return nil }
        switch secret() {
        case .failed: return nil
        case .absent: return s
        case .text(let raw):
            return holds(s, secret: raw) ? nil : s
        }
    }

    /// True when `s` shows the secret. Case and the length of each whitespace
    /// run do not count. A short secret must be a full word of `s`: the
    /// characters before and after it are not letters or digits.
    private static func holds(_ s: String, secret raw: String) -> Bool {
        func joined(_ t: String) -> String { t.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
        let text = joined(s)
        let secret = joined(raw)
        if secret.isEmpty { return false }
        func isWord(_ c: Character?) -> Bool { c.map { $0.isLetter || $0.isNumber } ?? false }
        var from = text.startIndex
        while let r = text.range(of: secret, options: .caseInsensitive, range: from..<text.endIndex) {
            if secret.count >= minCompareLength { return true }
            if !isWord(text[..<r.lowerBound].last), !isWord(text[r.upperBound...].first) { return true }
            from = text.index(after: r.lowerBound)
        }
        return false
    }

    /// An identifier or role description. The app sets it, not the user, so a
    /// secure field shows it with no compare.
    static func fixedLabel(_ s: String?, _ v: Verdict) -> String? {
        v == .plain || v == .secure ? s : nil
    }

    /// The error of `setValue`, or nil when the write can start.
    static func setValueError(_ v: Verdict) -> [String: Any]? {
        switch v {
        case .plain: return nil
        case .secure, .insideSecure:
            return ["error": "secure (password) field; setValue is blocked. Ask the user to type it",
                    "code": "secure_field"]
        case .unreadable:
            return ["error": "cannot check if this is a secure (password) field; setValue is blocked. Try again",
                    "code": "secure_field"]
        }
    }

    // MARK: - Keyboard focus

    /// The answer of Accessibility about the element with the keyboard focus.
    enum FocusAnswer {
        case element(Kind)
        case none             // a clear answer: there is no focused element
        case failed(AXError)  // a timeout or another error: not known
        // The answers of the fallback in `FocusReader`.
        case front(Kind)           // the focused element that the front app gave
        case frontFailed(AXError)  // the front app gave no element
        case frontChanged          // another app came to the front in this request
    }

    /// The focus reads of one request, for the password check. Each check starts
    /// with the system-wide read. Only when that read gives `cannotComplete`,
    /// the front app gives its own focused element. On some Macs the system-wide
    /// read always fails in this way while the front app answers:
    /// https://github.com/walidboulanouar/freefall/issues/1217 and
    /// https://github.com/TypeWhisper/typewhisper-mac/issues/2058
    ///
    /// Known limit 1: a panel of a different app can hold the key focus while the
    /// front app stays the same (`NSWindowStyleMaskNonactivatingPanel`,
    /// NSWindow.h:51). The direct read then looks at the wrong app. Hammerspoon
    /// saw this with Spotlight: `frontmostApplication` stayed Finder.
    /// https://github.com/Hammerspoon/Hammerspoon2/pull/469
    /// So a good answer is never a full permit: the result always has
    /// `focusUnknown`. `IsSecureEventInputEnabled`, in each checkpoint, is then
    /// the only guard for a password field in such a panel, and only when the
    /// app of that panel turns secure input on.
    ///
    /// Known limit 2: this is not for the target check (`AXService.keyFocus`),
    /// which must prove that the target has the key focus. On a Mac where the
    /// system-wide read always fails, `type` and `key` with a target still get
    /// 409 `focus_unreadable`. A call with no target works, with the warning.
    ///
    /// Known limit 3: a text has a check only each 25 characters after the first
    /// 500 ms (`InputService.focusCheckInterval`). So up to 25 characters can go
    /// to a new front app before the next check finds it.
    struct FocusReader {
        let systemWide: () -> FocusAnswer
        let frontPid: () -> pid_t?
        let frontFocus: (pid_t) -> FocusAnswer
        /// The front app at the first check. The outer nil: no check ran.
        private var firstPid: pid_t??

        init(systemWide: @escaping () -> FocusAnswer, frontPid: @escaping () -> pid_t?,
             frontFocus: @escaping (pid_t) -> FocusAnswer) {
            self.systemWide = systemWide
            self.frontPid = frontPid
            self.frontFocus = frontFocus
        }

        mutating func read() -> FocusAnswer {
            // Also when the system-wide read is good: a later one can fail.
            let first = firstPid ?? frontPid()
            firstPid = .some(first)
            let answer = systemWide()
            guard case .failed(.cannotComplete) = answer else { return answer }
            guard let first else { return .frontFailed(.cannotComplete) }
            guard frontPid() == first else { return .frontChanged }
            let direct = frontFocus(first)
            // Again: the read takes time, and the front app can change in it.
            guard frontPid() == first else { return .frontChanged }
            switch direct {
            case .element(let kind): return .front(kind)
            case .none: return .frontFailed(.noValue)
            case .failed(let error): return .frontFailed(error)
            case .front, .frontFailed, .frontChanged: return direct
            }
        }
    }

    /// The decision for keyboard input (`type`, `key`, `keypress`).
    enum FocusGate {
        case permit
        case permitUnchecked  // the result must have `focusUnknown`
        case refuse([String: Any])
    }

    /// The warning in the result of an input with `focusUnknown`.
    static let focusUnknownText = "the helper could not check for a password field"

    /// A focused element with one of these roles is not a field: the real field
    /// can be in it. A browser gives its web area when it knows no focused
    /// element in the page.
    static let focusContainerRoles: Set<String> = topRoles.union([
        "AXSheet", "AXGroup", "AXWebArea", "AXScrollArea", "AXSplitGroup", "AXUnknown",
    ])

    /// The one rule for keyboard input. Pure.
    /// No focused element is permitted by choice: global shortcuts and apps with
    /// a small Accessibility tree need it. `IsSecureEventInputEnabled` is then
    /// the only guard, in each checkpoint. An error is never "no element".
    /// - plainEscape: Escape with no modifiers. It types nothing and can close a
    ///   dialog, so a focused element that is not readable does not stop it.
    static func keyboardGate(_ answer: FocusAnswer, plainEscape: Bool) -> FocusGate {
        switch answer {
        case .none: return .permitUnchecked
        case .failed(let error): return .refuse(focusReadError(error))
        case .element(let kind):
            if kind.verdict == .unreadable, plainEscape { return .permitUnchecked }
            if let refused = keyboardInputError(kind.verdict) { return .refuse(refused) }
            return focusContainerRoles.contains(kind.role ?? "") ? .permitUnchecked : .permit
        case .front(let kind):
            // Never `permit`: the front app possibly does not hold the key focus.
            if kind.verdict == .unreadable, plainEscape { return .permitUnchecked }
            return keyboardInputError(kind.verdict).map { .refuse($0) } ?? .permitUnchecked
        case .frontFailed(let error): return .refuse(frontReadError(error))
        case .frontChanged:
            return .refuse(["error": "a different app came to the front, so the helper cannot check for a password field; no input was sent",
                            "code": "front_app_changed"])
        }
    }

    /// The error when the system-wide read and the front app gave no element.
    private static func frontReadError(_ error: AXError) -> [String: Any] {
        ["error": "the focused element could not be read (system-wide: cannotComplete, front app: \(axErrorName(error))), so the helper cannot check for a password field. Keyboard input is blocked. Try again, or ask the user to type it",
         "code": "focus_unreadable"]
    }

    /// The error when the focused element could not be read.
    private static func focusReadError(_ error: AXError) -> [String: Any] {
        let advice = error == .cannotComplete
            ? "The app is busy or does not answer. Try again"
            : "Ask the user to type it"
        return ["error": "the focused element could not be read (\(axErrorName(error))), so the helper cannot check for a password field. Keyboard input is blocked. \(advice)",
                "code": "focus_unreadable"]
    }

    /// The error for the verdict of a focused element, or nil when input can
    /// proceed. Refuses `.secure`, `.insideSecure`, and `.unreadable`.
    static func keyboardInputError(_ v: Verdict) -> [String: Any]? {
        switch v {
        case .plain: return nil
        case .secure, .insideSecure:
            return ["error": "secure (password) field has keyboard focus. Keyboard input is blocked. Ask the user to type it",
                    "code": "secure_field"]
        case .unreadable:
            return ["error": "cannot check if the focused element is a secure (password) field. Keyboard input is blocked. Try again, or ask the user to type it",
                    "code": "secure_field"]
        }
    }

    /// The error of keyboard input after a click on an element with this
    /// verdict, or nil when input can proceed. A page can move the focus to the
    /// clicked field late, so the focus check alone comes too early.
    /// An element that is not readable (nil or `.unreadable`) is no refusal: apps
    /// with a small Accessibility tree need it, and the focus check still runs.
    static func clickedFieldError(_ v: Verdict?) -> [String: Any]? {
        switch v {
        case .secure, .insideSecure:
            return ["error": "a click in the last 5 s was on a secure (password) field, and the page can still move the focus there. "
                        + "Keyboard input is blocked now. Wait 5 s, read the screen, then try again. A new click does not end this time. "
                        + "The user must type a password",
                    "code": "secure_field"]
        case .plain, .unreadable, nil: return nil
        }
    }

    // MARK: - Action log

    static let logRedacted = "<redacted>"

    /// The request for the action log, with no typed text, value or typed key.
    /// It goes by the key name, so a new route cannot miss the rule.
    static func logBody(_ body: [String: Any]) -> [String: Any] {
        var out = body
        // An id gives access to an open input session.
        for name in ["inputSession", "session"] { out[name] = nil }
        if body["text"] != nil { out["text"] = logRedacted }
        for name in ["value", "valueContains", "url"] where body[name] != nil { out[name] = logRedacted }
        // The drawing of the agent: only the counts.
        out["given"] = nil
        if let strokes = body["strokes"] {
            let list = strokes as? [Any] ?? []
            out["strokes"] = list.count
            out["points"] = list.reduce(0) { $0 + (($1 as? [Any])?.count ?? 0) / 2 }
        }
        if let key = body["key"] {
            let mods = body["modifiers"] as? [String] ?? []
            if !keyIsLoggable(key as? String, modifiers: mods) { out["key"] = logRedacted }
        }
        if let combo = body["combo"] {
            let tokens = (combo as? String ?? "").split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces) }
            let keys = tokens.filter { Keycodes.modifier(for: $0) == nil }
            let mods = tokens.filter { Keycodes.modifier(for: $0) != nil }
            if keys.count != 1 || !keyIsLoggable(keys[0], modifiers: mods) { out["combo"] = logRedacted }
        }
        return out
    }

    /// True when a key press does not type a character: a known named key such
    /// as "return", or a shortcut with Command or Control. Option alone can
    /// type a character. An unknown name is false, because it can be a full
    /// password.
    static func keyIsLoggable(_ key: String?, modifiers: [String]) -> Bool {
        guard let key = key?.lowercased() else { return false }
        guard key.count == 1 || Keycodes.keycode(for: key) != nil else { return false }
        let shortcut: CGEventFlags = [.maskCommand, .maskControl]
        if modifiers.contains(where: { !(Keycodes.modifier(for: $0) ?? []).isDisjoint(with: shortcut) }) { return true }
        if ["kpenter", "kpclear"].contains(key) { return true }
        return key.count > 1 && key != "space" && !key.hasPrefix("kp")
    }

    static func text(_ r: Read) -> String? {
        if case .text(let s) = r { return s }
        return nil
    }
}
