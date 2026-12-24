import ApplicationServices
import AppKit

/// Swift conveniences over the AXUIElement C API. Patterns lifted from the
/// research doc (01-accessibility-api.md), cross-checked against AXSwift.
extension AXUIElement {
    /// Generic typed attribute read. nil for missing/unsupported.
    func value<T>(_ attribute: String) -> T? {
        var ref: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(self, attribute as CFString, &ref)
        guard err == .success, let ref else { return nil }
        return ref as? T
    }

    /// Raw read returning the AXError + optional ref (for liveness checks).
    func rawRead(_ attribute: String) -> (AXError, CFTypeRef?) {
        var ref: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(self, attribute as CFString, &ref)
        return (err, ref)
    }

    /// A text read that keeps the error, for a filter of `find`.
    func rawText(_ attribute: String) -> (AXError, String?) {
        let (err, ref) = rawRead(attribute)
        return (err, err == .success ? ref as? String : nil)
    }

    func attributeNames() -> [String] {
        var names: CFArray?
        let err = AXUIElementCopyAttributeNames(self, &names)
        guard err == .success, let arr = names as? [String] else { return [] }
        return arr
    }

    func actionNames() -> [String] {
        var names: CFArray?
        let err = AXUIElementCopyActionNames(self, &names)
        guard err == .success, let arr = names as? [String] else { return [] }
        return arr
    }

    @discardableResult
    func perform(_ action: String) -> AXError {
        AXUIElementPerformAction(self, action as CFString)
    }

    func isSettable(_ attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        let err = AXUIElementIsAttributeSettable(self, attribute as CFString, &settable)
        return err == .success && settable.boolValue
    }

    @discardableResult
    func set(_ attribute: String, _ value: CFTypeRef) -> AXError {
        AXUIElementSetAttributeValue(self, attribute as CFString, value)
    }

    var pid: pid_t? {
        var p: pid_t = 0
        return AXUIElementGetPid(self, &p) == .success ? p : nil
    }

    // Typed getters
    var role: String? { value(kAXRoleAttribute as String) }
    var subrole: String? { value(kAXSubroleAttribute as String) }
    var title: String? { value(kAXTitleAttribute as String) }
    var roleDescription: String? { value(kAXRoleDescriptionAttribute as String) }
    var help: String? { value(kAXHelpAttribute as String) }
    var axDescription: String? { value(kAXDescriptionAttribute as String) }
    var identifier: String? { value(kAXIdentifierAttribute as String) }
    var isEnabled: Bool { (value(kAXEnabledAttribute as String) as Bool?) ?? true }
    var isFocused: Bool { (value(kAXFocusedAttribute as String) as Bool?) ?? false }
    var children: [AXUIElement] { value(kAXChildrenAttribute as String) ?? [] }
    var windows: [AXUIElement] { value(kAXWindowsAttribute as String) ?? [] }
    var parent: AXUIElement? { value(kAXParentAttribute as String) }

    /// The role, subrole and secure verdict (H-06) of this element alone, for
    /// a walk from the top.
    func ownKind() -> SecureField.Kind {
        let (roleErr, role) = rawRead(kAXRoleAttribute as String)
        let (subErr, subrole) = rawRead(kAXSubroleAttribute as String)
        return SecureField.kind(role: SecureField.textRead(roleErr, role),
                                subrole: SecureField.textRead(subErr, subrole))
    }

    /// `ownKind` with a verdict that includes the near ancestors, for a direct
    /// read.
    func secureKind() -> SecureField.Kind {
        var kind = ownKind()
        var cur = self
        var curRole = kind.role
        kind.verdict = SecureField.verdict(own: kind.verdict) { _ in
            let (err, ref) = cur.rawRead(kAXParentAttribute as String)
            if err == .noValue || err == .attributeUnsupported { return SecureField.missingParent(ofRole: curRole) }
            guard err == .success, let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() else { return .failed }
            cur = AXService.timed(ref as! AXUIElement)
            let (roleErr, role) = cur.rawRead(kAXRoleAttribute as String)
            let (subErr, subrole) = cur.rawRead(kAXSubroleAttribute as String)
            let roleRead = SecureField.textRead(roleErr, role)
            curRole = SecureField.text(roleRead)
            return .element(role: roleRead, subrole: SecureField.textRead(subErr, subrole))
        }
        return kind
    }

    /// The raw value of a secure field, in memory only, for the compare in
    /// `SecureField.label`. Never log it and never put it in a response.
    func secretForCompare() -> SecureField.Read {
        let (err, ref) = rawRead(kAXValueAttribute as String)
        return SecureField.secretRead(err, ref)
    }

    /// Stringified kAXValueAttribute (text content / slider value / etc).
    /// Not redacted: use it only with `SecureField.shown` or `matches`, or in
    /// `AXSource.value`, which `SnapshotWalk` never calls for a secure element.
    var rawValueString: String? { rawValueRead().1 }

    /// `rawValueString` with the error of the read. The same limits.
    func rawValueRead() -> (AXError, String?) {
        let (err, ref) = rawRead(kAXValueAttribute as String)
        guard err == .success, let v = ref else { return (err, nil) }
        if let s = v as? String { return (err, s) }
        if CFGetTypeID(v) == AXValueGetTypeID() { return (err, nil) }  // geometry, not text
        return (err, (v as? NSNumber)?.stringValue)
    }

    var position: CGPoint? {
        guard let v: CFTypeRef = value(kAXPositionAttribute as String),
              CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        let axv = v as! AXValue
        var p = CGPoint.zero
        return AXValueGetValue(axv, .cgPoint, &p) ? p : nil
    }

    var size: CGSize? {
        guard let v: CFTypeRef = value(kAXSizeAttribute as String),
              CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        let axv = v as! AXValue
        var s = CGSize.zero
        return AXValueGetValue(axv, .cgSize, &s) ? s : nil
    }

    var frame: CGRect? {
        guard let p = position, let s = size else { return nil }
        return CGRect(origin: p, size: s)
    }

    /// Cheap liveness probe. Returns false if the ref is dead/stale.
    func isAlive() -> Bool {
        let (err, _) = rawRead(kAXRoleAttribute as String)
        switch err {
        case .success, .noValue, .attributeUnsupported:
            return true
        case .invalidUIElement, .cannotComplete, .notImplemented:
            return false
        default:
            return true
        }
    }
}

/// Bridge AXError to a stable string for responses.
func axErrorName(_ e: AXError) -> String {
    switch e {
    case .success: return "success"
    case .failure: return "failure"
    case .illegalArgument: return "illegalArgument"
    case .invalidUIElement: return "invalidUIElement"
    case .invalidUIElementObserver: return "invalidUIElementObserver"
    case .cannotComplete: return "cannotComplete"
    case .attributeUnsupported: return "attributeUnsupported"
    case .actionUnsupported: return "actionUnsupported"
    case .notificationUnsupported: return "notificationUnsupported"
    case .notImplemented: return "notImplemented"
    case .notificationAlreadyRegistered: return "notificationAlreadyRegistered"
    case .notificationNotRegistered: return "notificationNotRegistered"
    case .apiDisabled: return "apiDisabled"
    case .noValue: return "noValue"
    case .parameterizedAttributeUnsupported: return "parameterizedAttributeUnsupported"
    case .notEnoughPrecision: return "notEnoughPrecision"
    @unknown default: return "unknown(\(e.rawValue))"
    }
}
