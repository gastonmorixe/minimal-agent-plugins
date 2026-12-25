import ApplicationServices
import Foundation

// Offline checks of the input routes, with a fake tap and fake effects: no
// event tap starts, no event is posted, and no app or permission is read.

final class FakeRouteTap: HumanTap {
    let onHuman: (HumanInputClass) -> Void
    var error: HumanActivityError?
    let finished = true
    init(_ onHuman: @escaping (HumanInputClass) -> Void) { self.onHuman = onHuman }
    func start() -> HumanActivityError? { error }
    func ensureEnabled() -> Bool { true }
    func stop() {}
}

/// One fake helper. `log` has each effect in sequence.
final class RouteRig {
    var now: TimeInterval = 100
    var log: [String] = []
    var taps = 0
    var ups = 0
    var tap: FakeRouteTap?
    var tapError: HumanActivityError?
    var secure = false
    var noWindowServer = false
    var trusted = true
    var blocked = false
    var killed = false
    var outcome = AXService.ActivateOutcome.ok
    var keyRefused = false
    /// The focused element of the fake Mac, at the time `now`.
    var focus: () -> SecureField.FocusAnswer = { RouteRig.element("AXTextField") }
    /// What the app tells about its focus, when that is not `focus`.
    var reported: (() -> SecureField.FocusAnswer)?
    /// The time of one focus read. The answer is from the start of the read.
    var focusReadTime: TimeInterval = 0
    /// The front app and its focused element, for the fallback.
    var front: () -> pid_t? = { 500 }
    var frontFocus: (pid_t) -> SecureField.FocusAnswer = { _ in .failed(.cannotComplete) }
    var frontReads: [pid_t] = []
    /// The characters that the fake Mac got.
    var typedText = ""
    /// The characters that the fake Mac got while a password field had the focus.
    var leaked = 0
    /// macOS makes no key event.
    var typeFails = false
    /// Each key and click event of the real `InputService` functions.
    var events: [(event: CGEvent, at: TimeInterval)] = []
    var onEvent: (CGEvent) -> Void = { _ in }
    /// The modifier state of the user.
    var userFlags: CGEventFlags = []
    /// The waits of `waitForFocus`.
    var waited: TimeInterval = 0
    var onPause: () -> Void = {}
    private var typing: Character?
    private var logged = false
    /// The events of the drawn cursor.
    var cursor: [(TimeInterval, CursorEvent)] = []
    /// The events of the status icon.
    var status: [(TimeInterval, StatusEvent)] = []
    /// The times when the store told that the user acted.
    var humans = 0
    /// The timers of the store. They run only when a check runs them.
    var timers: [() -> Void] = []
    /// Runs one time, when the store starts its next timer.
    var onTimer: (() -> Void)?
    var linger: TimeInterval = 0
    var inputHeld: [HeldInput] = []
    /// Runs before each character.
    var onType: () -> Void = {}
    var pointRefused = false
    /// The element at a point of the fake Mac. Nil: it cannot be read.
    var fieldAt: (CGPoint) -> SecureField.Verdict? = { _ in .plain }
    var fieldReads = 0
    /// The time that each read at a point needs, and the limit that each one got.
    var pointReadTime: TimeInterval = 0
    var pointLimits: [TimeInterval] = []
    /// A click also does the element read of `AgentClick`, and then uses the mouse.
    var readsClickElement = false
    /// Runs when the monitor reads the clock, with no lock.
    var onClock: () -> Void = {}
    /// The app of the elements. Nil: not known.
    var fieldPid: pid_t? = 500
    var softError = false
    /// The frame of the target window. Nil: it closed.
    var windowFrame: () -> CGRect? = { CGRect(x: 0, y: 0, width: 900, height: 700) }
    /// The time that a read of the frame needs.
    var frameReadTime: TimeInterval = 0
    /// Each mouse event of a `path`.
    var mouse: [(kind: String, at: CGPoint)] = []
    /// Runs after each down and each move of a `path`.
    var onMouse: () -> Void = {}
    /// macOS makes no move event.
    var moveFails = false
    /// Runs before the checks of a stroke end.
    var onFieldRead: () -> Void = {}
    var onActivate: () -> Void = {}
    /// Runs after an action that posts no event through `out`.
    var onAction: () -> Void = {}
    var onSleep: () -> Void = {}
    /// The secure input read. Nil is a read that did not end in time.
    var secureRead: ((TimeInterval) -> Bool?)?

    /// The events go to `events`, never to the Mac.
    lazy var out = EventOut(
        post: { [unowned self] event in
            let copy = event.copy() ?? event
            events.append((copy, now))
            if !logged { log.append("post") }
            logged = true
            if let ch = typing {
                typing = nil
                typedText.append(ch)
                if case .element(let kind) = focus(), kind.verdict == .secure { leaked += 1 }
            }
            onEvent(copy)
        },
        sleep: { [unowned self] in now += TimeInterval($0) / 1_000_000 },
        key: { [unowned self] code, down in
            guard !typeFails, let source = EventSuppression.sharedSource else { return nil }
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            // As a new event while the user holds modifiers.
            event?.flags = [.maskShift, .maskAlphaShift, .maskCommand]
            return event
        },
        userFlags: { [unowned self] in userFlags })

    lazy var held = HeldButton { [unowned self] _ in
        { point in
            self.ups += 1
            self.mouse.append(("up", point))
        }
    }

    /// The real `InputService.stroke` with a fake button and no event.
    lazy var strokeOut = InputService.StrokeOut(
        down: { [unowned self] p, button, call in
            guard call.checkpoint() == nil else { return InputService.Outcome() }
            let pressed = held.press(owner: call.owner, button: button, at: p) {
                self.mouse.append(("down", p))
                return true
            }
            onMouse()
            return pressed ? InputService.Outcome(completed: 1) : InputService.Outcome(failure: .buttonHeld)
        },
        drag: { [unowned self] p, call in
            guard call.checkpoint() == nil else { return nil }
            if moveFails { return false }
            let holds = held.move(owner: call.owner, to: p) { _ in self.mouse.append(("move", p)) }
            onMouse()
            return holds ? true : nil
        },
        up: { [unowned self] p, call in
            held.release(owner: call.owner, at: p) ? InputService.Outcome(completed: 1)
                : InputService.Outcome(failure: call.checkpoint() == nil ? .noButton : nil)
        },
        release: { [unowned self] in held.release(owner: $0.owner) },
        sleep: { [unowned self] in now += TimeInterval($0) / 1_000_000 })
    lazy var store = InputSessionStore(
        monitor: HumanActivityMonitor(
            linger: linger,
            makeTap: { [unowned self] human, _ in
                let t = FakeRouteTap(human)
                t.error = tapError
                taps += 1
                log.append("tap")
                tap = t
                return t
            },
            clock: { [unowned self] in onClock(); return now },
            sleep: { [unowned self] in now += $0; onSleep() },
            secureInputActive: { [unowned self] limit in secureRead.map { $0(limit) } ?? secure },
            userSessionActive: { true }, inputHeld: { [unowned self] in inputHeld }),
        held: held, clock: { [unowned self] in now },
        schedule: { [unowned self] in
            timers.append($1)
            let hook = onTimer
            onTimer = nil
            hook?()
        },
        onHuman: { [unowned self] in
            humans += 1
            InputEffects.userActed(cursor: { cursor.append((now, $0)) }, status: { status.append((now, $0)) })
        })

    lazy var effects = InputEffects(
        windowServer: { [unowned self] in WindowServer.refusal(absent: noWindowServer) },
        accessibility: { [unowned self] in trusted ? nil : (403, ["error": "ax"]) },
        gate: { [unowned self] _ in blocked ? ["error": "blocked"] : nil },
        disabled: { [unowned self] in killed ? "killed" : nil },
        clamp: { $0.x < 1000 ? $0 : nil },
        activate: { [unowned self] _, resolved, checkpoint in
            log.append("activate")
            onActivate()
            guard checkpoint() == nil else { return .stopped }
            onAction()
            resolved.pid = 500
            return outcome
        },
        keyFocus: { [unowned self] _ in
            log.append("keyFocus")
            return keyRefused ? (409, ["code": "window_not_focused"]) : nil
        },
        secureFocus: { [unowned self] in
            log.append("secureFocus")
            let answer = (reported ?? focus)()
            now += focusReadTime
            return answer
        },
        frontPid: { [unowned self] in front() },
        frontFocus: { [unowned self] pid in
            frontReads.append(pid)
            return frontFocus(pid)
        },
        point: { [unowned self] _, target, limit in
            log.append("point")
            return pointRefused || (target != nil && !readsPoint(limit)) ? (409, ["code": "point_not_in_window"]) : nil
        },
        clickedField: { [unowned self] in
            fieldReads += 1
            onFieldRead()
            return readsPoint($1) ? (fieldAt($0), fieldPid) : (nil, nil)
        },
        // The real functions for a key, a click and a character.
        post: { [unowned self] request, call in
            switch request {
            case let .key(code, flags, holdMs):
                return InputService.keyPress(code: code, flags: flags, holdMs: holdMs, call: call, out: out)
            case let .click(p, button, clicks):
                func mouse() -> InputService.Outcome {
                    InputService.click(at: p, button: button, clicks: clicks, call: call, out: out)
                }
                return readsClickElement ? AgentClick.run(request, call, effects: clickEffects, post: mouse) : mouse()
            default:
                guard call.checkpoint() == nil else { return InputService.Outcome() }
                log.append("post")
                onAction()
                return InputService.Outcome(completed: 1)
            }
        },
        windowFrame: { [unowned self] _, limit in
            now += min(frameReadTime, limit ?? frameReadTime)
            return frameReadTime > limit ?? frameReadTime ? nil : windowFrame()
        },
        stroke: { [unowned self] in InputService.stroke($0, button: $1, call: $2, out: strokeOut, goesOn: $3) },
        aroundPath: { _, _, run in run() },
        typeCharacter: { [unowned self] ch, call in
            onType()
            typing = ch
            defer { typing = nil }
            return InputService.typeCharacter(ch, call: call, out: out)
        },
        cursor: { [unowned self] in
            cursor.append((now, $0))
            if let event = StatusEvent($0) { status.append((now, event)) }
        },
        pause: { [unowned self] in
            now += $0
            waited += $0
            onPause()
        },
        setValue: { [unowned self] _, _, checkpoint in write("setValue", checkpoint) },
        perform: { [unowned self] _, _, checkpoint in write("perform", checkpoint) })

    private lazy var clickEffects = ClickEffects(
        element: { [unowned self] in readsPoint($1) ? AXUIElementCreateApplication(getpid()) : nil },
        facts: { _ in ClickFacts() }, press: { _ in .success }, focus: { _ in false }, pointer: { nil },
        warp: { _ in }, wait: { _ in }, buttonHeld: { false })

    /// One read at a point. False when it does not end in `limit`.
    private func readsPoint(_ limit: TimeInterval) -> Bool {
        pointLimits.append(limit)
        now += min(pointReadTime, limit)
        return pointReadTime < limit
    }

    private func write(_ name: String, _ checkpoint: () -> InputStop?) -> [String: Any] {
        onActivate()
        // A soft error: `wrap` gives it a 200.
        guard checkpoint() == nil else { return ["error": "input stopped"] }
        log.append(name)
        onAction()
        return softError ? ["error": "soft"] : ["ok": true]
    }

    func send(_ route: String, _ body: [String: Any], limit: TimeInterval = 30,
              gone: @escaping () -> Bool = { false }) -> (status: Int, body: [String: Any]) {
        logged = false
        let r = route == "inputSession"
            ? Router.handleSession(Body(body), clientGone: gone, store: store, effects: effects)
            : Router.handleInput(route, Body(body), clientGone: gone, endsAt: now + limit, store: store,
                                 effects: effects)
        return (r.status, r.json as? [String: Any] ?? [:])
    }

    static func element(_ role: String?, _ verdict: SecureField.Verdict = .plain) -> SecureField.FocusAnswer {
        .element(SecureField.Kind(role: role, subrole: nil, verdict: verdict))
    }

    func open() -> String { send("inputSession", ["op": "begin"]).body["session"] as? String ?? "" }
}

extension SelfTest {
    static func inputRouteChecks() {
        badRequestChecks()
        inputOrderChecks()
        focusGateChecks()
        typeRecheckChecks()
        secureInputPerEventChecks()
        focusMoveChecks()
        focusWaitChecks()
        clickedFieldChecks()
        tabLimitChecks()
        realEventChecks()
        busyMainThreadChecks()
        frontFallbackChecks()
        comboChecks()
        inputStopChecks()
        userInputChecks()
        sessionRouteChecks()
        requestTimeChecks()
        cursorRouteChecks()
    }

    /// N9: a bad request gives 400 and never starts the tap.
    private static func badRequestChecks() {
        let bad: [(String, [String: Any], String)] = [
            ("mouse", ["op": "fly", "x": 1, "y": 1], "unknown mouse op"),
            ("mouse", [:], "requires on-screen"),
            ("mouse", ["op": "click", "x": 1], "requires on-screen"),
            ("mouse", ["op": "click", "x": 5000, "y": 1], "requires on-screen"),
            ("mouse", ["op": "drag", "x": 1, "y": 1, "toX": 2], "drag requires"),
            ("mouse", ["op": "drag", "x": 1, "y": 1, "toX": 5000, "toY": 1], "must be on-screen"),
            ("mouse", ["op": "scroll", "dy": 1, "x": 5000, "y": 1], "must be on-screen"),
            ("mouse", ["op": "scroll", "dy": 1, "windowId": 3], "requires x and y"),
            ("mouse", ["op": "down", "x": 1, "y": 1], "needs a batch"),
            ("mouse", ["op": "up", "x": 1, "y": 1], "no button is held"),
            ("type", [:], "requires text"),
            ("type", ["text": 5], "requires text"),
            ("type", ["text": "a", "pid": 1e10], "out of range"),
            ("type", ["text": "a", "inputSession": 5], "inputSession must be a string"),
            ("mouse", ["op": "click", "x": 1, "y": 1, "clicks": 0], "clicks must be"),
            ("mouse", ["op": "click", "x": 1, "y": 1, "clicks": 4], "clicks must be"),
            ("mouse", ["op": "click", "x": 1, "y": 1, "clicks": true], "clicks must be"),
            ("mouse", ["op": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2, "steps": 0], "steps must be"),
            ("mouse", ["op": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2, "steps": 101], "steps must be"),
            ("mouse", ["op": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2, "steps": 2.5], "steps must be"),
            ("key", [:], "requires combo or key"),
            ("key", ["combo": "cmd+nokey"], "unrecognized key combo"),
            ("keypress", ["key": "nokey"], "unrecognized key"),
            ("key", ["key": "q", "modifiers": ["cmd", "shiftt"]], "unrecognized modifier"),
            ("key", ["key": "a", "holdMs": -1], "holdMs must be"),
            ("key", ["key": "a", "holdMs": 5001], "holdMs must be"),
            ("activate", [:], "requires pid"),
            ("setValue", ["el": "e1"], "requires el and value"),
            ("perform", ["el": "e1"], "requires el and axAction"),
        ]
        for (route, body, text) in bad {
            let rig = RouteRig()
            let r = rig.send(route, body)
            check(r.status == 400 && (r.body["error"] as? String)?.contains(text) == true && rig.log.isEmpty,
                  "bad \(route) is 400 with no tap: \(text)")
        }
        for (name, status) in [("trusted", 403), ("blocked", 429)] {
            let rig = RouteRig()
            if name == "trusted" { rig.trusted = false } else { rig.blocked = true }
            check(rig.send("type", ["text": "a"]).status == status && rig.log.isEmpty, "gate \(name) starts no tap")
        }
        check(Set(["mouse", "type", "key", "keypress", "activate", "setValue", "perform", "open"]) == Safety.mutatingRoutes,
              "the input routes are the gated routes")
    }

    private static func parsed(_ route: String, _ body: [String: Any]) -> InputRequest? {
        if case .ok(let r) = Router.parseInput(route, Body(body), clamp: { $0 }) { return r }
        return nil
    }

    /// N9: the sequence in the session.
    private static func inputOrderChecks() {
        func order(_ route: String, _ body: [String: Any], _ log: [String], _ name: String) {
            let rig = RouteRig()
            check(rig.send(route, body).status == 200 && rig.log == log, "order \(name)")
        }
        let at: [String: Any] = ["x": 1, "y": 2]
        func mouse(_ op: String, _ more: [String: Any] = [:]) -> [String: Any] {
            at.merging(["op": op, "pid": 7]) { a, _ in a }.merging(more) { a, _ in a }
        }
        order("type", ["text": "ab", "pid": 7],
              ["tap", "activate", "keyFocus", "secureFocus", "post", "keyFocus", "secureFocus"], "type")
        order("key", ["key": "a", "windowId": 7], ["tap", "activate", "keyFocus", "secureFocus", "post"], "key")
        order("mouse", mouse("click"), ["tap", "activate", "point", "post"], "click")
        order("mouse", mouse("scroll", ["dy": 1]), ["tap", "activate", "point", "post"], "scroll")
        order("mouse", mouse("drag", ["toX": 3, "toY": 4]), ["tap", "activate", "point", "post"], "drag")
        order("mouse", mouse("move"), ["tap", "activate", "post"], "move")
        order("activate", ["pid": 7], ["tap", "activate"], "activate")
        order("setValue", ["el": "e1", "value": 1], ["tap", "setValue"], "setValue")
        order("perform", ["el": "e1", "axAction": "AXPress"], ["tap", "perform"], "perform")

        var rig = RouteRig()
        check(rig.send("type", ["text": "ab"]).body["typed"] as? Int == 2, "type gives the count")
        rig.keyRefused = true
        check(rig.send("type", ["text": "ab", "pid": 7]).body["code"] as? String == "window_not_focused"
              && rig.log.last == "keyFocus", "a wrong key focus posts nothing")
        for verdict: SecureField.Verdict in [.secure, .insideSecure, .unreadable] {
            for (route, body) in [("type", ["text": "ab"]), ("key", ["key": "a"]),
                                  ("type", ["text": "ab", "pid": 7])] as [(String, [String: Any])] {
                let secRig = RouteRig()
                secRig.focus = { RouteRig.element("AXTextField", verdict) }
                let res = secRig.send(route, body)
                check(res.status == 409 && res.body["code"] as? String == "secure_field"
                      && !secRig.log.contains("post") && secRig.typedText.isEmpty,
                      "focused \(verdict) blocks \(route)")
            }
        }
        let secMouse = RouteRig()
        secMouse.focus = { RouteRig.element("AXTextField", .secure) }
        check(secMouse.send("mouse", mouse("click")).status == 200, "mouse click is not blocked by secureFocus")
        rig = RouteRig()
        rig.pointRefused = true
        check(rig.send("mouse", mouse("click")).body["code"] as? String == "point_not_in_window"
              && rig.log.last == "point", "a wrong point posts nothing")
        rig.outcome = .notFrontmost
        let front = rig.send("mouse", mouse("click"))
        check(front.status == 409 && front.body["code"] as? String == "not_frontmost"
              && front.body["activated"] as? Bool == false && rig.log.last == "activate",
              "a failed activate posts nothing")
        rig = RouteRig()
        rig.softError = true
        let soft = rig.send("perform", ["el": "e1", "axAction": "AXPress"])
        check(soft.status == 200 && soft.body["error"] as? String == "soft", "a soft error stays 200")

        for button in [CGMouseButton.left, .right, .center] {
            let t = InputService.types(button)
            let want: [CGEventType] = button == .left ? [.leftMouseDown, .leftMouseUp, .leftMouseDragged]
                : button == .right ? [.rightMouseDown, .rightMouseUp, .rightMouseDragged]
                : [.otherMouseDown, .otherMouseUp, .otherMouseDragged]
            check([t.down, t.up, t.dragged] == want, "N1 event types of button \(button.rawValue)")
        }
        if case .click(_, let button, let clicks)? = parsed("mouse", mouse("middleclick")) {
            check(button == .center && clicks == 1, "parse middleclick")
        } else { check(false, "parse middleclick") }
        if case .key(_, let flags, let holdMs)? = parsed("key", ["key": "s", "modifiers": ["cmd", "shift"], "holdMs": 9]) {
            check(flags == [.maskCommand, .maskShift] && holdMs == 9, "parse key")
        } else { check(false, "parse key") }
    }

    private static func warned(_ body: [String: Any]) -> Bool {
        body["focusUnknown"] as? Bool == true
            && body["focusWarning"] as? String == "the helper could not check for a password field"
    }

    private static func notWarned(_ body: [String: Any]) -> Bool {
        body["focusUnknown"] == nil && body["focusWarning"] == nil
    }

    /// F2, F8: the answer of the focus read decides, and an error is never "no
    /// focused element".
    private static func focusGateChecks() {
        let field = SecureField.Kind(role: "AXTextField", subrole: nil, verdict: .plain)
        // A ref only. The check reads nothing from it.
        let ref = AXUIElementCreateSystemWide()
        func answer(_ err: AXError, _ value: CFTypeRef?) -> SecureField.FocusAnswer {
            AXService.focusAnswer(err, value) { _ in field }
        }
        let routes: [(String, [String: Any])] = [("type", ["text": "ab"]), ("key", ["key": "a"]),
                                                 ("keypress", ["key": "return"])]
        func send(_ focus: SecureField.FocusAnswer, _ route: String, _ body: [String: Any])
            -> (status: Int, body: [String: Any], posted: Bool) {
            let rig = RouteRig()
            rig.focus = { focus }
            let r = rig.send(route, body)
            return (r.status, r.body, rig.log.contains("post"))
        }
        let errors: [AXError] = [
            .failure, .illegalArgument, .invalidUIElement, .invalidUIElementObserver, .cannotComplete,
            .attributeUnsupported, .actionUnsupported, .notificationUnsupported, .notImplemented,
            .notificationAlreadyRegistered, .notificationNotRegistered, .apiDisabled,
            .parameterizedAttributeUnsupported, .notEnoughPrecision,
        ]
        for (route, body) in routes {
            for (name, focus) in [("noValue", answer(.noValue, nil)), ("empty success", answer(.success, nil)),
                                  ("null success", answer(.success, kCFNull))] {
                let r = send(focus, route, body)
                check(r.status == 200 && r.posted && warned(r.body), "F2 \(name) permits \(route) with the warning")
            }
            for e in errors {
                let r = send(answer(e, nil), route, body)
                let text = r.body["error"] as? String ?? ""
                check(r.status == 409 && r.body["code"] as? String == "focus_unreadable" && !r.posted
                      && text.contains(axErrorName(e)) && text.contains("Try again") == (e == .cannotComplete),
                      "F2 \(axErrorName(e)) refuses \(route)")
            }
            let wrong = send(answer(.success, "x" as CFString), route, body)
            check(wrong.status == 409 && !wrong.posted, "F2 a focus of a wrong type refuses \(route)")
            for role in ["AXWindow", "AXApplication", "AXSheet", "AXGroup", "AXWebArea", "AXScrollArea",
                         "AXSplitGroup", "AXUnknown"] {
                let r = send(RouteRig.element(role), route, body)
                check(r.status == 200 && r.posted && warned(r.body), "F2 container \(role) permits \(route) with the warning")
            }
            for role in ["AXTextField", "AXTextArea", "AXComboBox", "AXButton", "AXTable"] {
                let r = send(RouteRig.element(role), route, body)
                check(r.status == 200 && r.posted && notWarned(r.body), "F2 \(role) permits \(route) with no warning")
            }
            // A container with the secure subrole is a secure field.
            let r = send(RouteRig.element("AXGroup", .secure), route, body)
            check(r.status == 409 && r.body["code"] as? String == "secure_field" && !r.posted && notWarned(r.body),
                  "F2 a secure container refuses \(route)")
        }
        if case .element(let kind) = answer(.success, ref) {
            check(kind.role == "AXTextField", "F2 a focused element is read")
        } else { check(false, "F2 a focused element is read") }

        // F8: only Escape with no modifiers, and only when the field is unreadable.
        let unreadable = RouteRig.element(nil, .unreadable)
        for (body, ok) in [(["key": "escape"], true), (["combo": "esc"], true),
                           (["key": "escape", "modifiers": ["cmd"]], false), (["combo": "shift+esc"], false),
                           (["key": "a"], false), (["key": "tab"], false), (["combo": "cmd+c"], false)]
            as [([String: Any], Bool)] {
            let r = send(unreadable, "key", body)
            check(r.status == (ok ? 200 : 409) && r.posted == ok && warned(r.body) == ok, "F8 unreadable field and \(body)")
        }
        for focus in [RouteRig.element("AXTextField", .secure), RouteRig.element(nil, .insideSecure),
                      answer(.cannotComplete, nil)] {
            check(!send(focus, "key", ["key": "escape"]).posted, "F8 Escape is refused for \(focus)")
        }
        let mouse = send(answer(.cannotComplete, nil), "mouse", ["op": "click", "x": 1, "y": 1])
        check(mouse.status == 200 && notWarned(mouse.body), "F2 a click does not read the focus")
    }

    /// F1: the focus can move while a text is typed.
    private static func typeRecheckChecks() {
        let secure = RouteRig.element("AXTextField", .secure)
        let plain = RouteRig.element("AXTextField")
        /// Types `text`. The focus changes to `next`, `delay` seconds after the event of character `after`.
        func type(_ text: String, to next: SecureField.FocusAnswer, after: Int, delay: TimeInterval = 0,
                  target: Bool = false) -> (rig: RouteRig, status: Int, body: [String: Any]) {
            let rig = RouteRig()
            var movesAt: TimeInterval?
            rig.onEvent = { [unowned rig] _ in
                if movesAt == nil, rig.typedText.count == after { movesAt = rig.now + delay }
            }
            rig.focus = { [unowned rig] in movesAt.map { rig.now >= $0 } == true ? next : plain }
            let r = rig.send("type", target ? ["text": text, "pid": 7] : ["text": text])
            return (rig, r.status, r.body)
        }
        for key in ["\t", "\n", "\r\n"] {
            // A check with no wait would read the old field.
            for delay in [0, 0.03, 0.06, 0.09] {
                let r = type("anna" + key + "hunter2", to: secure, after: 5, delay: delay)
                let text = r.body["error"] as? String ?? ""
                check(r.status == 409 && r.body["code"] as? String == "secure_field" && r.rig.typedText == "anna" + key
                      && r.body["completed"] as? Int == 5 && r.body["ok"] as? Bool == false
                      && text.contains("after 5 characters") && !text.contains("anna") && !text.contains("hunter"),
                      "F1 no character goes to a password field after \(key.debugDescription), delay \(delay)")
            }
        }
        // After the wait, each character has a check for 500 ms.
        for key in ["\t", "\n"] {
            for delay in [0.1, 0.2, 0.4, 0.49] {
                let r = type("user" + key + String(repeating: "x", count: 400), to: secure, after: 5, delay: delay)
                check(r.status == 409 && r.body["code"] as? String == "secure_field" && r.rig.leaked == 0
                      && r.body["completed"] as? Int == r.rig.typedText.count,
                      "watch: no character goes to a password field \(delay) s after \(key.debugDescription) in a text")
            }
        }
        // Known limit: this change comes after the watch. The interval check finds it.
        let late = type("user\t" + String(repeating: "x", count: 600), to: secure, after: 5, delay: 0.6)
        check(late.status == 409 && late.rig.leaked > 0 && late.rig.leaked <= InputService.focusCheckInterval,
              "F1 a focus change after the watch stops at the next interval check")
        // The page moves the focus with no key.
        let moved = type(String(repeating: "x", count: 200), to: secure, after: 60)
        check(moved.status == 409 && moved.body["completed"] as? Int == 75 && moved.rig.typedText.count == 75,
              "F1 a page that moves the focus stops the text at the next interval check")
        let failed = type("a\tb", to: .failed(.cannotComplete), after: 2)
        check(failed.status == 409 && failed.body["code"] as? String == "focus_unreadable"
              && failed.body["completed"] as? Int == 2, "F1 a failed read after Tab stops the text")
        for next in [SecureField.FocusAnswer.none, RouteRig.element("AXWebArea")] {
            let r = type("a\tb", to: next, after: 2)
            check(r.status == 200 && r.body["typed"] as? Int == 3 && warned(r.body),
                  "F1 a warning from a later check is in the result: \(next)")
        }
        // The warning stays when a later check refuses the text.
        let rig = RouteRig()
        rig.focus = { [unowned rig] in rig.typedText.isEmpty ? .none : secure }
        let both = rig.send("type", ["text": "a\tb"])
        check(both.status == 409 && warned(both.body), "F1 the warning is also in a refusal")
        rig.typedText = ""
        rig.focus = { .none }
        rig.onType = { [unowned rig] in rig.secure = rig.typedText.count == 1 }
        let stop = rig.send("type", ["text": "ab"])
        check(stop.body["code"] as? String == "secure_input" && warned(stop.body), "F1 the warning is also in a stop")

        // The key focus of the target is also checked again.
        let other = RouteRig()
        other.onType = { [unowned other] in if other.typedText.count == 1 { other.keyRefused = true } }
        let left = other.send("type", ["text": "a\tb", "pid": 7])
        check(left.status == 409 && left.body["code"] as? String == "window_not_focused" && other.typedText == "a\t",
              "F1 a Tab that leaves the target app stops the text")

        for (text, checks) in [("ab", 1), ("ab\t", 1), ("a\tb", 2), ("a\n\nb", 3), (String(repeating: "x", count: 25), 1),
                               (String(repeating: "x", count: 26), 2), (String(repeating: "x", count: 76), 4)] {
            let r = type(text, to: plain, after: 1)
            check(r.status == 200 && r.rig.typedText == text && notWarned(r.body)
                  && r.rig.log.filter { $0 == "secureFocus" }.count == checks,
                  "F1 number of focus checks for \(text.count) characters: \(checks)")
        }

        // The time budget has the waits and the checks.
        func fits(_ text: String, _ seconds: TimeInterval) -> Int { InputService.charactersThatFit(text, seconds: seconds) }
        check(fits("aaaa", 0.016) == 4 && fits("aaaa", 0.015) == 3 && fits("a", 0) == 0, "F1 time of plain characters")
        check(fits("a\tb", 0.132) == 3 && fits("a\tb", 0.131) == 2, "F1 time of a Tab with its wait and its check")
        check(fits(String(repeating: "x", count: 26), 0.124) == 26 && fits(String(repeating: "x", count: 26), 0.123) == 25,
              "F1 time of an interval check")
        check(InputService.keyGapMs >= 20, "F11 a key has a gap between down and up")
    }

    /// Secure input goes on after character N: N characters, then a stop. The
    /// focus read stays good, so only the checkpoint of each event can stop it.
    private static func secureInputPerEventChecks() {
        for n in [1, 7, 24, 25, 26, 40] {
            let rig = RouteRig()
            rig.onType = { [unowned rig] in rig.secure = rig.typedText.count == n }
            let r = rig.send("type", ["text": String(repeating: "x", count: 60)])
            check(r.status == 409 && r.body["code"] as? String == "secure_input" && r.body["completed"] as? Int == n
                  && rig.typedText.count == n, "secure input after character \(n) stops the text there")
        }
        // `typeCharacter` gives one character to `unicodeChunks`, and it calls the
        // checkpoint before each chunk. So one event has one character maximum.
        for (ch, events) in [("x", 1), ("\u{1F600}", 1), ("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", 1),
                             ("e" + String(repeating: "\u{0301}", count: 30), 2)] {
            check(ch.count == 1 && InputService.unicodeChunks(for: ch).count == events,
                  "one character of \(ch.utf16.count) UTF-16 units has \(events) events")
        }
    }

    private static let press: [String: Any] = ["el": "e1", "axAction": "AXPress"]

    /// Each kind of action that can move the focus.
    private static let focusActions: [(name: String, route: String, body: [String: Any])] = [
        ("click", "mouse", ["op": "click", "x": 1, "y": 1]),
        ("double click", "mouse", ["op": "doubleclick", "x": 1, "y": 1]),
        ("down", "mouse", ["op": "down", "x": 1, "y": 1]),
        ("up", "mouse", ["op": "up", "x": 1, "y": 1]),
        ("drag", "mouse", ["op": "drag", "x": 1, "y": 1, "toX": 2, "toY": 2]),
        ("move", "mouse", ["op": "move", "x": 1, "y": 1]),
        ("scroll", "mouse", ["op": "scroll", "dy": 1]),
        ("key tab", "key", ["key": "tab"]),
        ("key return", "keypress", ["key": "return"]),
        ("shortcut", "key", ["combo": "cmd+l"]),
        ("type with a tab", "type", ["text": "x\t"]),
        ("type with a return", "type", ["text": "x\n"]),
        ("type", "type", ["text": "x"]),
        ("AXPress", "perform", press),
        ("AXShowMenu", "perform", ["el": "e1", "axAction": "AXShowMenu"]),
        ("setValue", "setValue", ["el": "e1", "value": "a"]),
        ("activate", "activate", ["pid": 7]),
    ]

    /// N1: an action moves the focus to a password field after `delay` seconds,
    /// and the next request is keyboard input.
    private static func focusMoveChecks() {
        let secure = RouteRig.element("AXTextField", .secure)
        let plain = RouteRig.element("AXTextField")
        /// - sessions: "batch" is one session. "two sessions" and "two calls" have
        ///   no quiet wait between them, because another session holds the tap.
        func run(_ action: (name: String, route: String, body: [String: Any]), _ sessions: String, _ delay: TimeInterval,
                 _ route: String, _ body: [String: Any]) -> (rig: RouteRig, status: Int, body: [String: Any], first: Int) {
            let rig = RouteRig()
            var movesAt: TimeInterval?
            let move = { [unowned rig] in movesAt = rig.now + delay }
            // The last key down or button up of the action moves the focus.
            rig.onEvent = { if [.keyDown, .leftMouseUp].contains($0.type) { move() } }
            rig.onAction = move
            rig.focus = { [unowned rig] in movesAt.map { rig.now >= $0 } == true ? secure : plain }
            let a = rig.open()
            let b = rig.open()
            func with(_ id: String?, _ body: [String: Any]) -> [String: Any] {
                id.map { body.merging(["inputSession": $0]) { a, _ in a } } ?? body
            }
            // A `down` and an `up` exist only in a batch.
            let ids: (String?, String?) = sessions == "batch" ? (a, a) : sessions == "two sessions" ? (a, b)
                : (["down", "up"].contains(action.name) ? a : nil, nil)
            let one = rig.send(action.route, with(ids.0, action.body))
            rig.onEvent = { _ in }
            rig.onAction = {}
            rig.typedText = ""
            rig.leaked = 0
            rig.events = []
            let two = rig.send(route, with(ids.1, body))
            return (rig, two.status, two.body, one.status)
        }
        for sessions in ["batch", "two sessions", "two calls"] {
            for action in focusActions {
                for delay in [0, 0.03, 0.06] {
                    for (route, body) in [("type", ["text": "hunter2"]), ("key", ["key": "h"])] as [(String, [String: Any])] {
                        let r = run(action, sessions, delay, route, body)
                        check(r.first == 200 && r.status == 409 && r.body["code"] as? String == "secure_field"
                              && r.rig.events.isEmpty,
                              "N1 \(action.name), then \(route), \(sessions), focus moves after \(delay) s: no input")
                    }
                }
                for delay in [0.1, 0.2, 0.4] {
                    let r = run(action, sessions, delay, "type", ["text": String(repeating: "x", count: 400)])
                    check(r.first == 200 && r.status == 409 && r.body["code"] as? String == "secure_field"
                          && r.rig.leaked == 0 && r.body["completed"] as? Int == r.rig.typedText.count,
                          "watch: \(action.name), then type, \(sessions), focus moves after \(delay) s: no character in the password field")
                }
            }
        }
        // The activation of the target of the same request also counts.
        for delay in [0, 0.03, 0.06, 0.1, 0.2, 0.4] {
            let rig = RouteRig()
            var movesAt: TimeInterval?
            rig.onAction = { [unowned rig] in movesAt = rig.now + delay }
            rig.focus = { [unowned rig] in movesAt.map { rig.now >= $0 } == true ? secure : plain }
            let r = rig.send("type", ["text": String(repeating: "x", count: 400), "pid": 7])
            check(r.status == 409 && rig.leaked == 0 && (delay > 0.08 || rig.typedText.isEmpty),
                  "N1 the activation of the target, focus moves after \(delay) s")
        }
        // The up of a held button, posted by a stop or a timer.
        let rig = RouteRig()
        _ = rig.held.press(owner: "x", button: .left, at: .zero) { true }
        _ = rig.store
        check(rig.store.focusMoves.age() == .infinity, "N1 no action has no age")
        rig.held.releaseAny()
        check(rig.ups == 1 && rig.store.focusMoves.age() == 0, "N1 a release of the button counts")
    }

    /// N1: the length of the wait, its stops and its time budget.
    private static func focusWaitChecks() {
        // No action before it: no wait, and no extra check.
        for (route, body) in [("type", ["text": "abc"]), ("key", ["key": "a"])] as [(String, [String: Any])] {
            let rig = RouteRig()
            check(rig.send(route, body).status == 200 && rig.waited == 0
                  && rig.log.filter { $0 == "secureFocus" }.count == 1, "N1 \(route) with no action before it does not wait")
        }
        /// A batch with a click, `gap` seconds, and then a text.
        func clicked(_ gap: TimeInterval = 0) -> (RouteRig, String) {
            let rig = RouteRig()
            let id = rig.open()
            _ = rig.send("mouse", ["op": "click", "x": 1, "y": 1, "inputSession": id])
            rig.now += gap
            return (rig, id)
        }
        for (gap, wait) in [(0, 0.08), (0.05, 0.03), (0.08, 0), (2, 0)] as [(TimeInterval, TimeInterval)] {
            let (rig, id) = clicked(gap)
            let r = rig.send("type", ["text": "a", "inputSession": id])
            check(r.status == 200 && abs(rig.waited - wait) < 0.001, "N1 a wait only for the rest of 80 ms, gap \(gap)")
        }
        // Each stop ends the wait after one part.
        for (name, code) in [("human", "yielded_to_human"), ("client", "client_gone"),
                             ("shutdown", "human_detector_unavailable"), ("secure input", "secure_input")] {
            let (rig, id) = clicked()
            var gone = false
            rig.onPause = { [unowned rig] in
                switch name {
                case "human": rig.tap?.onHuman(.key)
                case "client": gone = true
                case "shutdown": rig.store.shutDown()
                default: rig.secure = true
                }
            }
            rig.events = []
            let r = rig.send("type", ["text": "a", "inputSession": id], gone: { gone })
            check(r.body["code"] as? String == code && rig.events.isEmpty && rig.waited <= InputService.settlePart + 0.001,
                  "N1 the wait stops for: \(name)")
        }
        // The budget: the wait uses the time of the call, and the watch is planned.
        func fits(_ text: String, _ seconds: TimeInterval, _ watch: TimeInterval) -> Int {
            InputService.charactersThatFit(text, seconds: seconds, watch: watch)
        }
        let x = String(repeating: "x", count: 1000)
        // 60 characters of 7 ms are in a watch of 420 ms.
        check(fits(x, 0.42, 0.42) == 60 && fits(x, 0.42, 0) == 90, "watch: the budget has a check for each character")
        let after = clicked()
        let r = after.0.send("type", ["text": x, "inputSession": after.1], limit: 1.5)
        check(r.status == 400 && (r.body["error"] as? String)?.contains("only 60 characters") == true,
              "N1 the wait and the watch are in the time budget: \(r.body["error"] ?? "")")
        check(InputService.focusSettle >= 0.08 && InputService.focusWatch >= 0.5, "N1 the settle time and the watch")
    }

    /// A click on a password field, and a page that moves the focus to it late.
    private static func clickedFieldChecks() {
        let secure = RouteRig.element("AXTextField", .secure)
        let password: [String: Any] = ["op": "click", "x": 5, "y": 5]
        let user: [String: Any] = ["op": "click", "x": 1, "y": 1]
        /// The element at 5,5 has `verdict`. The focus goes there `delay` seconds
        /// after a button up, and `before` has it until then.
        func page(_ before: SecureField.FocusAnswer, delay: TimeInterval,
                  _ verdict: SecureField.Verdict? = .secure) -> (rig: RouteRig, id: String) {
            let rig = RouteRig()
            var movesAt: TimeInterval?
            rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? verdict : .plain }
            rig.onEvent = { [unowned rig] in
                if $0.type == .leftMouseUp { movesAt = $0.location == CGPoint(x: 5, y: 5) ? rig.now + delay : nil }
            }
            rig.focus = { [unowned rig] in movesAt.map { rig.now >= $0 } == true ? secure : before }
            return (rig, rig.open())
        }
        func step(_ p: (rig: RouteRig, id: String), _ route: String, _ body: [String: Any])
            -> (status: Int, body: [String: Any]) {
            p.rig.send(route, body.merging(["inputSession": p.id]) { a, _ in a })
        }
        for (name, before) in [("a plain field", RouteRig.element("AXTextField")), ("no field", .none),
                               ("a web area", RouteRig.element("AXWebArea"))] {
            for delay in [0, 0.03, 0.06, 0.1, 0.2, 0.4, 0.49, 0.51, 0.7, 2] {
                for (route, body) in [("type", ["text": String(repeating: "x", count: 1200)]), ("key", ["key": "h"])]
                    as [(String, [String: Any])] {
                    let p = page(before, delay: delay)
                    _ = step(p, "mouse", password)
                    let r = step(p, route, body)
                    check(r.status == 409 && r.body["code"] as? String == "secure_field"
                          && p.rig.typedText.isEmpty && !p.rig.events.contains { $0.event.type == .keyDown },
                          "clicked field: \(route), focus from \(name) after \(delay) s: \(p.rig.typedText.count) characters typed, \(p.rig.leaked) in the password field")
                }
            }
        }
        // The live failure: the focus moves about 200 ms after the click, in a
        // focus read. The read takes time, so the next character comes too late.
        let leaks = (0...13).map { ms in
            let p = page(.none, delay: 0.2 + Double(ms) / 1000)
            p.rig.focusReadTime = 0.0027
            _ = step(p, "mouse", password)
            _ = step(p, "type", ["text": String(repeating: "x", count: 400)])
            return p.rig.leaked
        }
        check(leaks.max() == 0, "clicked field: focus after 200 to 213 ms, read of 2.7 ms: \(leaks) characters in the password field")
        // A second try, and inputs that do not replace the click.
        for (name, route, body) in [("type", "type", ["text": "a"]), ("escape", "key", ["key": "escape"]),
                                    ("move", "mouse", ["op": "move", "x": 1, "y": 1]),
                                    ("scroll", "mouse", ["op": "scroll", "dy": 1])] as [(String, String, [String: Any])] {
            let p = page(.none, delay: 0.7)
            _ = step(p, "mouse", password)
            _ = step(p, route, body)
            check(step(p, "type", ["text": "ab"]).body["code"] as? String == "secure_field" && p.rig.typedText.isEmpty,
                  "clicked field: \(name) between does not clear it")
        }
        let refused = page(.none, delay: 0.7)
        _ = step(refused, "mouse", password)
        refused.rig.pointRefused = true
        _ = step(refused, "mouse", user.merging(["pid": 7]) { a, _ in a })
        check(step(refused, "type", ["text": "ab"]).status == 409 && refused.rig.typedText.isEmpty,
              "clicked field: a click that was not sent does not clear it")
        // The element counts at the time of the click, not at the time of the text.
        for (atClick, atType, status) in [(.secure, .plain, 409), (.insideSecure, .plain, 409), (.secure, nil, 409),
                                          (.plain, .secure, 200), (nil, .secure, 200)]
            as [(SecureField.Verdict?, SecureField.Verdict?, Int)] {
            let p = page(.none, delay: 9, atClick)
            _ = step(p, "mouse", password)
            p.rig.fieldAt = { _ in atType }
            check(step(p, "type", ["text": "ab"]).status == status && p.rig.typedText == (status == 200 ? "ab" : ""),
                  "clicked field: \(String(describing: atClick)) at the click, \(String(describing: atType)) at the text")
        }
        // The read comes before the first event of the press, also for a down and a drag.
        for (op, more) in [("click", [:]), ("doubleclick", [:]), ("down", [:]), ("drag", ["toX": 1, "toY": 1])]
            as [(String, [String: Any])] {
            let p = page(.none, delay: 9)
            var before: [Int] = []
            p.rig.onEvent = { [unowned rig = p.rig] _ in before.append(rig.fieldReads) }
            p.rig.onAction = { [unowned rig = p.rig] in before.append(rig.fieldReads) }
            _ = step(p, "mouse", ["op": op, "x": 5, "y": 5].merging(more) { a, _ in a })
            check(before.first == 1 && step(p, "type", ["text": "ab"]).status == 409 && p.rig.fieldReads == 1,
                  "clicked field: one read before a \(op)")
        }
        // Another app in front does not get the focus of the clicked field.
        let apps = page(RouteRig.element("AXTextField"), delay: 9)
        _ = step(apps, "mouse", password)
        apps.rig.front = { 501 }
        check(step(apps, "key", ["key": "escape"]).status == 200, "clicked field: Escape in a different front app")
        apps.rig.front = { 500 }
        check(step(apps, "type", ["text": "ab"]).status == 409 && apps.rig.typedText.isEmpty,
              "clicked field: the app of the click comes back to the front")
        apps.rig.front = { 501 }
        check(step(apps, "type", ["text": "ab"]).status == 200 && apps.rig.typedText == "ab",
              "clicked field: a different front app permits the text")
        for (name, field, front) in [("element", nil, 501), ("front app", 500, nil)] as [(String, pid_t?, pid_t?)] {
            let p = page(RouteRig.element("AXTextField"), delay: 9)
            p.rig.fieldPid = field
            _ = step(p, "mouse", password)
            p.rig.front = { front }
            check(step(p, "type", ["text": "ab"]).status == 409 && p.rig.typedText.isEmpty,
                  "clicked field: an unknown pid of the \(name) refuses the text")
        }
        check(AXService.clickedApp(500) { _ in true } == 500 && AXService.clickedApp(500) { _ in false } == nil
              && AXService.clickedApp(nil) { _ in true } == nil, "clicked field: the pid of a helper process is not known")
        // Normal typing: there is no read for the text.
        let next = page(RouteRig.element("AXTextField"), delay: 60)
        _ = step(next, "mouse", user)
        check(step(next, "type", ["text": "ab"]).status == 200 && step(next, "type", ["text": "cd"]).status == 200
              && next.rig.fieldReads == 1, "clicked field: a click on a plain field permits the text, one read for each click")
        for verdict: SecureField.Verdict? in [nil, .unreadable, .plain] {
            let p = page(.none, delay: 9, verdict)
            _ = step(p, "mouse", password)
            let r = step(p, "type", ["text": "ab"])
            check(r.status == 200 && p.rig.typedText == "ab" && warned(r.body) && abs(p.rig.waited - 0.08) < 0.001,
                  "clicked field: \(String(describing: verdict)) permits the text with no new wait")
        }
        let old = page(RouteRig.element("AXTextField"), delay: 60)
        _ = old.rig.send("mouse", password)
        old.rig.now += FocusMoves.clickLimit + 0.1
        check(old.rig.send("type", ["text": "ab"]).status == 200 && old.rig.fieldReads == 1, "clicked field: an old click does not count")
        // Only the time ends the click. In version 9, each of these ended it before.
        let between: [(String, (RouteRig) -> Void)] = [
            ("type in a different app", { rig in
                rig.front = { 501 }
                check(rig.send("type", ["text": "cd"]).status == 200, "clicked field: a different app permits type")
                rig.front = { 500 }
            }),
            ("key in a different app", { rig in
                rig.front = { 501 }
                check(rig.send("key", ["key": "h"]).status == 200, "clicked field: a different app permits key")
                rig.front = { 500 }
            }),
            ("AXPress", { _ = $0.send("perform", press) }),
            ("AXPress with a warning", { rig in
                rig.effects.perform = { _, _, _ in ["ok": true, "warning": "cannotComplete"] }
                _ = rig.send("perform", press)
            }),
            ("a click on a plain field", { _ = $0.send("mouse", user) }),
            ("a click on an element that cannot be read", { rig in
                rig.fieldAt = { _ in nil }
                _ = rig.send("mouse", user)
            }),
            ("a click that was not sent", { rig in
                var gone = false
                let sent = rig.events.count
                rig.fieldAt = { _ in
                    gone = true
                    return .plain
                }
                _ = rig.send("mouse", user, gone: { gone })
                check(gone && rig.events.count == sent, "clicked field: the client is gone before the click")
            }),
            ("a click on a password field of a different app", { rig in
                rig.fieldAt = { _ in .secure }
                rig.fieldPid = 501
                _ = rig.send("mouse", user)
            }),
        ]
        for (name, act) in between {
            let p = page(RouteRig.element("AXTextField"), delay: 60)
            _ = p.rig.send("mouse", password)
            act(p.rig)
            let r = p.rig.send("type", ["text": "ab"])
            check(r.status == 409 && r.body["code"] as? String == "secure_field" && !p.rig.typedText.contains("a"),
                  "clicked field: \(name) does not end it")
            p.rig.now += FocusMoves.clickLimit + 0.1
            check(p.rig.send("type", ["text": "ab"]).status == 200 && p.rig.typedText.hasSuffix("ab"),
                  "clicked field: the time ends it after \(name)")
        }
        // The page moves the focus to the password field in the text after each of these.
        for (name, act) in between {
            let leaks = stride(from: 0.3, through: 1.5, by: 0.15).map { delay in
                let rig = RouteRig()
                var movesAt: TimeInterval?
                rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? .secure : .plain }
                rig.onEvent = { [unowned rig] in
                    if $0.type == .leftMouseUp, movesAt == nil { movesAt = rig.now + delay }
                }
                rig.focus = { [unowned rig] in
                    rig.front() == 500 && movesAt.map { rig.now >= $0 } == true ? secure : RouteRig.element("AXTextField")
                }
                _ = rig.send("mouse", password)
                act(rig)
                _ = rig.send("type", ["text": String(repeating: "x", count: 400)])
                return rig.leaked
            }
            check(leaks.max() == 0, "clicked field: late focus after \(name): \(leaks) characters in the password field")
        }
        // The app of the click comes to the front during a text, and its focus is still plain.
        let during = page(RouteRig.element("AXTextField"), delay: 60)
        _ = step(during, "mouse", password)
        during.rig.front = { 501 }
        during.rig.onType = { [unowned rig = during.rig] in if rig.typedText.count == 3 { rig.front = { 500 } } }
        let cut = step(during, "type", ["text": String(repeating: "x", count: 200)])
        check(cut.status == 409 && cut.body["code"] as? String == "secure_field" && (3...4).contains(during.rig.typedText.count)
              && cut.body["completed"] as? Int == during.rig.typedText.count,
              "clicked field: the text stops when the app of the click comes to the front: \(during.rig.typedText.count)")
        // A press in a different app is refused while the button is down. The `up` still
        // starts the 5 s of the first click.
        for (op, wait) in [("down", 0.4), ("click", 2.6)] as [(String, TimeInterval)] {
            let p = page(RouteRig.element("AXTextField"), delay: 60)
            p.rig.fieldAt = { _ in .secure }
            func input(_ op: String, _ x: Int) { _ = step(p, "mouse", ["op": op, "x": x, "y": x]) }
            input("down", 5)
            p.rig.now += 2.6
            input("move", 5)
            p.rig.now += wait
            let post = p.rig.effects.post
            p.rig.effects.post = { _, _ in InputService.Outcome(failure: .buttonHeld) }
            p.rig.fieldPid = 501
            input(op, 1)
            p.rig.effects.post = post
            p.rig.now += op == "down" ? 1.9 : 0.1
            input("up", 5)
            p.rig.now += 0.2
            check(step(p, "type", ["text": "ab"]).body["code"] as? String == "secure_field" && p.rig.typedText.isEmpty,
                  "clicked field: a refused \(op) in a different app does not end a held click")
        }
        // The same at each part of a long text, and the focus is in the password field.
        let places = [1, 3, 30, 50, 100, 150, 200, 300]
        func late(_ place: Int, inCharacter: Bool = false, human: Bool = false) -> (rig: RouteRig, body: [String: Any]) {
            let rig = RouteRig()
            rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? .secure : .plain }
            rig.focus = { [unowned rig] in rig.front() == 500 ? secure : RouteRig.element("AXTextField") }
            _ = rig.send("mouse", password)
            rig.front = { 501 }
            let switchApp = { [unowned rig] in
                guard rig.typedText.count == place, rig.front() == 501 else { return }
                rig.front = { 500 }
                if human { rig.tap?.onHuman(.click) }
            }
            if inCharacter { rig.onType = switchApp } else { rig.onEvent = { if $0.type == .keyUp { switchApp() } } }
            return (rig, rig.send("type", ["text": String(repeating: "x", count: 400)]).body)
        }
        let leaked = places.map { late($0).rig.leaked }
        check(leaked.max() == 0, "clicked field: its app comes to the front after \(places) characters: \(leaked) in the password field")
        check(places.allSatisfy { late($0).body["code"] as? String == "secure_field" && late($0).body["completed"] as? Int == $0 },
              "clicked field: the text stops at the character when its app comes to the front")
        // Known limit: the app can come to the front between the check and the event.
        check(places.map { late($0, inCharacter: true).rig.leaked }.max() == 1, "clicked field: 1 character in the gap after the check")
        check(late(100, human: true).body["code"] as? String == "yielded_to_human",
              "clicked field: a user who brings its app to the front is the cause of the stop")
        // A different session clicks a password field during a text. With no known app, the
        // text stops in each app. With the pid of a different app, it continues.
        for (name, pid, count) in [("an unknown app", nil, 101), ("the front app", 500, 101), ("a different app", 501, 400)]
            as [(String, pid_t?, Int)] {
            let rig = RouteRig()
            rig.onType = { [unowned rig] in
                if rig.typedText.count == 100 { rig.store.focusMoves.notePasswordClick(pid: pid, held: false) }
            }
            let r = rig.send("type", ["text": String(repeating: "x", count: 400)])
            check(rig.typedText.count == count && (r.body["code"] as? String == "secure_field") == (count < 400),
                  "clicked field: a click in \(name) during a text: \(rig.typedText.count) characters")
        }
        // The time budget has a check for each character too, also after a Return.
        let long = String(repeating: "x", count: 1000)
        let budget = RouteRig()
        budget.fieldAt = { _ in .secure }
        _ = budget.send("mouse", password)
        budget.front = { 501 }
        let tooLong = budget.send("type", ["text": long], limit: 2.5).body["error"] as? String ?? ""
        let fits = tooLong.split(separator: " ").compactMap { Int($0) }.first ?? 0
        // 2.5 s without the margin of 1 s and the quiet wait of 0.4 s, and 7 ms for each character.
        check((156...158).contains(fits), "clicked field: the time budget has a check for each character: \(tooLong)")
        check(InputService.charactersThatFit("\n" + long, seconds: 1, watch: 5) == 126,
              "clicked field: a Return does not make the watch shorter")
        // The 5 s start after the last event of the press.
        let slow = page(RouteRig.element("AXTextField"), delay: 60)
        slow.rig.effects.post = { [unowned rig = slow.rig] _, _ in
            rig.now += FocusMoves.clickLimit + 0.1
            return InputService.Outcome(completed: 1)
        }
        _ = slow.rig.send("mouse", password)
        check(slow.rig.send("type", ["text": "ab"]).body["code"] as? String == "secure_field",
              "clicked field: a slow click counts from its end")
        for (name, verdict, status) in [("a password field", .secure, 409), ("an unreadable element", nil, 200)]
            as [(String, SecureField.Verdict?, Int)] {
            let p = page(RouteRig.element("AXTextField"), delay: 60)
            // An older click on a password field, which an `up` must not renew.
            p.rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? verdict : .secure }
            _ = p.rig.send("mouse", user)
            p.rig.now += FocusMoves.clickLimit + 0.1
            let id = p.rig.open()
            func input(_ op: String) { _ = step((p.rig, id), "mouse", ["op": op, "x": 5, "y": 5]) }
            input("down")
            p.rig.now += 2.6
            input("move")
            p.rig.now += 2.6
            input("up")
            check(step((p.rig, id), "type", ["text": "ab"]).status == status,
                  "clicked field: a late up after a down on \(name) gives \(status)")
        }
        check(SecureField.clickedFieldError(.insideSecure)?["code"] as? String == "secure_field",
              "clicked field: an element in a password field")
    }

    /// Known limit: a Tab has no click point, so only the focus checks stop the
    /// text. These are the real numbers of characters in the password field.
    private static func tabLimitChecks() {
        /// The most characters for a move at 200 to 213 ms after the Tab.
        func most(inText: Bool, read: TimeInterval, late: TimeInterval = 0) -> Int {
            (0...13).map { ms in
                let rig = RouteRig()
                var movesAt = TimeInterval.infinity
                func field(at time: TimeInterval) -> SecureField.FocusAnswer {
                    RouteRig.element("AXTextField", time >= movesAt ? .secure : .plain)
                }
                rig.onEvent = { [unowned rig] in
                    let isTab = $0.getIntegerValueField(.keyboardEventKeycode) == 0x30
                    if isTab, $0.type == .keyUp { movesAt = rig.now + 0.2 + Double(ms) / 1000 }
                }
                rig.focus = { [unowned rig] in field(at: rig.now) }
                rig.reported = { [unowned rig] in field(at: rig.now - late) }
                rig.focusReadTime = read
                let id = rig.open()
                let text = String(repeating: "x", count: 400)
                if !inText { _ = rig.send("key", ["key": "tab", "inputSession": id]) }
                let r = rig.send("type", ["text": inText ? "user\t" + text : text, "inputSession": id])
                check(r.body["code"] as? String == "secure_field", "Tab limit: the text stops")
                return rig.leaked
            }.max() ?? 0
        }
        for inText in [true, false] {
            let name = inText ? "a Tab in a text" : "a Tab key, then type"
            for (read, want) in [(0, 0), (0.0005, 1), (0.0027, 1), (0.01, 1)] as [(TimeInterval, Int)] {
                let n = most(inText: inText, read: read)
                check(n == want, "Tab limit: \(name), read \(read) s: \(n) characters")
            }
            let n = most(inText: inText, read: 0.0027, late: 0.1)
            check((20...25).contains(n), "Tab limit: \(name), the app reports 100 ms late: \(n) characters")
        }
    }

    /// The events of the real functions, with a recorder.
    private static func realEventChecks() {
        let modifiers: CGEventFlags = [.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn, .maskAlphaShift]
        func events(_ route: String, _ body: [String: Any], user: CGEventFlags = []) -> [(event: CGEvent, at: TimeInterval)] {
            let rig = RouteRig()
            rig.userFlags = user
            return rig.send(route, body).status == 200 ? rig.events : []
        }
        func flags(_ e: CGEvent) -> CGEventFlags { e.flags.intersection(modifiers) }
        let typed = events("type", ["text": "ab\t"], user: [.maskAlphaShift, .maskShift])
        check(typed.count == 6 && typed.allSatisfy { flags($0.event).isEmpty }, "S3 typed characters have no modifier flags")
        check(typed.allSatisfy { $0.event.getIntegerValueField(.eventSourceUserData) == agentEventTag }, "typed characters have the tag")
        let key = events("key", ["key": "a"], user: .maskAlphaShift)
        check(key.count == 2 && key.allSatisfy { flags($0.event).isEmpty }, "F10 a posted key has no Caps Lock of the user")
        let chord = events("key", ["combo": "cmd+shift+a"], user: .maskAlphaShift)
        check(chord.map { $0.event.type } == [.flagsChanged, .flagsChanged, .keyDown, .keyUp, .flagsChanged, .flagsChanged]
              && chord.count == 6 && flags(chord[2].event) == [.maskCommand, .maskShift] && flags(chord[5].event) == .maskAlphaShift,
              "F10 the events of a chord")
        for (name, pair) in [("key", key), ("typed tab", Array(typed.suffix(2)))] {
            check(pair.count == 2 && pair[1].at - pair[0].at >= 0.0199, "F11 a \(name) has a gap between down and up")
        }
        let rig = RouteRig()
        let start = rig.now
        _ = rig.send("mouse", ["op": "click", "x": 1, "y": 1, "clicks": 2])
        check(rig.events.map { $0.event.type } == [.leftMouseDown, .leftMouseUp, .leftMouseDown, .leftMouseUp]
              && rig.now - max(start, rig.events.last?.at ?? .infinity) >= 0.0199, "F6 a wait after the last click")
        // The live wait and the live focus read.
        let t = HumanActivityMonitor.uptime()
        InputEffects.live.pause(0.02)
        check(HumanActivityMonitor.uptime() - t >= 0.019, "F1 the live wait takes time")
        for error: AXError in [.cannotComplete, .failure, .apiDisabled, .attributeUnsupported] {
            if case .failed(let got) = AXService.focusedAnswer(read: { (error, nil) }) {
                check(got == error, "F2 the live focus read keeps \(axErrorName(error))")
            } else { check(false, "F2 the live focus read keeps \(axErrorName(error))") }
        }
        if case .none = AXService.focusedAnswer(read: { (.noValue, nil) }) { check(true, "F2 the live focus read of noValue") } else {
            check(false, "F2 the live focus read of noValue")
        }
    }

    /// N2: the main thread is busy while a key is down. This function holds the
    /// main thread, and the input runs on a different one, as in the helper.
    private static func busyMainThreadChecks() {
        for (route, body, want) in [
            ("key", ["combo": "cmd+shift+a", "holdMs": 2000], [0x37, 0x38, 0, 0, 0x38, 0x37]),
            ("type", ["text": "\tabc"], [0x30, 0x30]),
        ] as [(String, [String: Any], [Int64])] {
            let rig = RouteRig()
            let lock = NSLock()
            var lateReads = 0
            var busy = false
            var downAt = 0.0, upAt = 0.0
            rig.onEvent = { event in
                if event.type == .keyDown { busy = true; downAt = HumanActivityMonitor.uptime() }
                if event.type == .keyUp { upAt = HumanActivityMonitor.uptime() }
            }
            rig.secureRead = { limit in
                busy ? onMain(limit: limit) { lock.withLock { lateReads += 1 }; return false } : false
            }
            var reply: (status: Int, body: [String: Any]) = (0, [:])
            let done = DispatchSemaphore(value: 0)
            Thread.detachNewThread {
                reply = rig.send(route, body)
                done.signal()
            }
            let ended = done.wait(timeout: .now() + 3) == .success
            check(ended && Thread.isMainThread, "N2 a busy main thread does not block \(route)")
            guard ended else { continue }
            let codes = rig.events.map { $0.event.getIntegerValueField(.keyboardEventKeycode) }
            check(codes == want && [.keyUp, .flagsChanged].contains(rig.events.last?.event.type),
                  "N2 \(route) releases the key and each modifier at the limit: \(codes)")
            // Real time, so a slow runner needs space. The key asks for 2 s. The exact limit
            // is in the check of `secureReadLimit` against `shutdownWait`.
            check(upAt - downAt < 1, "N2 \(route) releases the key long before the end of its hold: \(upAt - downAt) s")
            check(reply.status == 503 && reply.body["code"] as? String == "human_detector_unavailable"
                  && reply.body["completed"] as? Int == 1, "N2 the limit is a stop of \(route), never a permit")
            // The late block runs now. It reads nothing and changes nothing.
            CFRunLoopRunInMode(.defaultMode, 0.02, false)
            check(lock.withLock { lateReads } == 0 && rig.events.count == want.count, "N2 a late block of \(route) does nothing")
        }
        check(HumanActivityMonitor.secureReadLimit + Double(InputService.holdPartMs) / 1000 < InputSessionStore.shutdownWait,
              "N2 the limit is shorter than the wait of a shutdown")
    }

    /// The front app gives the focus when the system-wide read cannot complete.
    private static func frontFallbackChecks() {
        let plain = RouteRig.element("AXTextField")
        let routes: [(String, [String: Any])] = [("type", ["text": "ab"]), ("key", ["key": "a"])]
        func fallback(_ direct: SecureField.FocusAnswer) -> RouteRig {
            let rig = RouteRig()
            rig.focus = { .failed(.cannotComplete) }
            rig.frontFocus = { _ in direct }
            return rig
        }
        for (route, body) in routes {
            for verdict: SecureField.Verdict in [.secure, .insideSecure, .unreadable] {
                let rig = fallback(RouteRig.element("AXTextField", verdict))
                let r = rig.send(route, body)
                check(r.status == 409 && r.body["code"] as? String == "secure_field" && !rig.log.contains("post")
                      && rig.frontReads == [500], "fallback: \(verdict) in the front app refuses \(route)")
            }
            for (name, direct) in [("noValue", .none), ("cannotComplete", .failed(.cannotComplete)),
                                   ("apiDisabled", .failed(.apiDisabled))] as [(String, SecureField.FocusAnswer)] {
                let rig = fallback(direct)
                let r = rig.send(route, body)
                check(r.status == 409 && r.body["code"] as? String == "focus_unreadable" && !rig.log.contains("post")
                      && rig.frontReads == [500] && (r.body["error"] as? String)?.contains("front app: \(name)") == true,
                      "fallback: a direct read with \(name) refuses \(route)")
            }
            for role in ["AXTextField", "AXButton", "AXWebArea"] {
                let rig = fallback(RouteRig.element(role))
                let r = rig.send(route, body)
                check(r.status == 200 && rig.log.contains("post") && warned(r.body),
                      "fallback: \(role) permits \(route) with the warning")
            }
            let noFront = fallback(plain)
            noFront.front = { nil }
            check(noFront.send(route, body).body["code"] as? String == "focus_unreadable" && noFront.frontReads.isEmpty
                  && !noFront.log.contains("post"), "fallback: no front app refuses \(route)")
            // The front app changes while it answers.
            let race = fallback(plain)
            race.front = { [unowned race] in race.frontReads.isEmpty ? 500 : 501 }
            check(race.send(route, body).body["code"] as? String == "front_app_changed" && !race.log.contains("post"),
                  "fallback: a front app that changes in the read refuses \(route)")
            // Only cannotComplete uses the fallback.
            for error: AXError in [.failure, .apiDisabled, .notImplemented, .invalidUIElement, .attributeUnsupported] {
                let rig = fallback(plain)
                rig.focus = { .failed(error) }
                let r = rig.send(route, body)
                check(r.status == 409 && r.body["code"] as? String == "focus_unreadable" && rig.frontReads.isEmpty
                      && !rig.log.contains("post"), "fallback: \(axErrorName(error)) does not use it for \(route)")
            }
            for answer in [plain, .none] {
                let rig = fallback(plain)
                rig.focus = { answer }
                check(rig.send(route, body).status == 200 && rig.frontReads.isEmpty,
                      "fallback: a system-wide answer does not use it for \(route)")
            }
        }
        let escape = fallback(RouteRig.element(nil, .unreadable))
        check(escape.send("key", ["key": "escape"]).status == 200, "fallback: Escape is permitted for an unreadable field")

        // The front app changes in the text. The next check is after character 25,
        // or after a Tab. It never asks the new app.
        for (text, at, stop) in [(String(repeating: "x", count: 60), 10, 25), (String(repeating: "x", count: 60), 25, 25),
                                 (String(repeating: "x", count: 60), 26, 50), ("ab\tcd", 1, 3)] {
            let rig = fallback(plain)
            rig.front = { [unowned rig] in rig.typedText.count >= at ? 501 : 500 }
            let r = rig.send("type", ["text": text])
            check(r.status == 409 && r.body["code"] as? String == "front_app_changed" && r.body["completed"] as? Int == stop
                  && rig.typedText.count == stop && warned(r.body) && Set(rig.frontReads) == [500]
                  && (r.body["error"] as? String)?.hasPrefix(
                    "typing stopped after \(stop) characters and the rest was not typed: a different app came to the front") == true,
                  "fallback: a front app that changes at \(at) stops the text after \(stop)")
        }
        // The first check had a good system-wide answer. Its front app still counts.
        for (front, status, count) in [(pid_t(500), 200, 60), (501, 409, 25)] {
            let rig = fallback(plain)
            rig.focus = { [unowned rig] in rig.typedText.isEmpty ? plain : .failed(.cannotComplete) }
            rig.front = { [unowned rig] in rig.typedText.isEmpty ? 500 : front }
            let r = rig.send("type", ["text": String(repeating: "x", count: 60)])
            check(r.status == status && rig.typedText.count == count, "fallback: first at a later check, front app \(front)")
        }
        // The front app moves its focus to a password field.
        let moved = fallback(plain)
        moved.frontFocus = { [unowned moved] _ in moved.typedText.isEmpty ? plain : RouteRig.element("AXTextField", .secure) }
        let m = moved.send("type", ["text": "ab\tcd"])
        check(m.body["code"] as? String == "secure_field" && m.body["completed"] as? Int == 3 && moved.typedText == "ab\t",
              "fallback: a Tab into a password field of the front app stops the text")
        // Secure input stays the guard.
        let guarded = fallback(plain)
        guarded.onType = { [unowned guarded] in guarded.secure = guarded.typedText.count == 4 }
        let g = guarded.send("type", ["text": "abcdefgh"])
        check(g.body["code"] as? String == "secure_input" && guarded.typedText == "abcd" && warned(g.body),
              "fallback: secure input stops the text")
        // The target check has no fallback.
        let target = fallback(plain)
        target.keyRefused = true
        check(target.send("type", ["text": "ab", "pid": 7]).status == 409 && target.frontReads.isEmpty
              && target.typedText.isEmpty, "fallback: it does not replace the target check")
    }

    /// F5: a combo with an unknown modifier is a 400 and posts nothing.
    private static func comboChecks() {
        for (combo, unknown) in [("cmd+shfit+q", "shfit"), ("cmdd+q", "cmdd"), ("ctrl+optoin+left", "optoin"),
                                 ("cmd+q+shfit", "shfit"), ("cmd+h+u", "h")] {
            for route in ["key", "keypress"] {
                let rig = RouteRig()
                let r = rig.send(route, ["combo": combo])
                check(r.status == 400 && (r.body["error"] as? String)?.contains("'\(unknown)'") == true && rig.log.isEmpty,
                      "F5 \(route) \(combo) names the unknown part and posts nothing")
            }
        }
        for combo in ["cmd++", "+", "cmd", ""] {
            let rig = RouteRig()
            check(rig.send("key", ["combo": combo]).status == 400 && rig.log.isEmpty, "F5 combo with no key: \(combo)")
        }
        for (combo, code, flags) in [
            ("c", 0x08, []), ("cmd+c", 0x08, .maskCommand), ("c+cmd", 0x08, .maskCommand),
            ("CMD + Shift + 4", 0x15, [.maskCommand, .maskShift]), ("cmd+kpplus", 0x45, .maskCommand),
            ("shift+=", 0x18, .maskShift), ("cmd+-", 0x1B, .maskCommand),
            ("meta+super+command+cmd+a", 0x00, .maskCommand), ("opt+alt+option+a", 0x00, .maskAlternate),
            ("ctrl+control+a", 0x00, .maskControl), ("fn+function+f1", 0x7A, .maskSecondaryFn),
            ("caps+capslock+a", 0x00, .maskAlphaShift),
        ] as [(String, CGKeyCode, CGEventFlags)] {
            if case .key(let gotCode, let gotFlags, _)? = parsed("key", ["combo": combo]) {
                check(gotCode == code && gotFlags == flags, "F5 combo \(combo)")
            } else { check(false, "F5 combo \(combo)") }
        }
    }

    /// The stops, and the kill switch and time limits after the wait.
    private static func inputStopChecks() {
        var rig = RouteRig()
        rig.onSleep = { [unowned rig] in rig.killed = true }
        check(rig.send("type", ["text": "a"]).status == 429 && rig.log == ["tap"], "kill switch during the wait")

        for (route, body) in [("activate", ["pid": 7]), ("type", ["pid": 7, "text": "a"]),
                              ("setValue", ["el": "e1", "value": "a"]),
                              ("perform", ["el": "e1", "axAction": "AXPress"])] as [(String, [String: Any])] {
            rig = RouteRig()
            rig.onActivate = { [unowned rig] in rig.tap?.onHuman(.key) }
            let r = rig.send(route, body)
            check(r.status == 409 && r.body["code"] as? String == "yielded_to_human"
                  && !rig.log.contains("post") && !rig.log.contains(route == "activate" ? "post" : route),
                  "an active user stops \(route), and the stop wins over its error")
        }
        for (route, body) in [("type", ["text": "a"]), ("inputSession", ["op": "begin"])] {
            rig = RouteRig()
            rig.inputHeld = [.fn]
            let r = rig.send(route, body)
            check(r.status == 409 && r.body["code"] as? String == "yielded_to_human"
                  && r.body["held"] as? [String] == ["fn"]
                  && (r.body["error"] as? String)?.contains("the Fn key counts as held") == true
                  && rig.log == ["tap"] && rig.cursor.map(\.1) == [.stopped(.inputHeld([.fn]))],
                  "a held key stops \(route), and the reply names it")
        }
        rig = RouteRig()
        rig.onType = { [unowned rig] in rig.secure = rig.typedText.count == 3 }
        let part = rig.send("type", ["text": "abcd"])
        check(part.status == 409 && part.body["code"] as? String == "secure_input"
              && part.body["completed"] as? Int == 3, "a stop gives the completed count")
        check((part.body["hint"] as? String)?.contains("bring a different app to the front") == true,
              "secure input that stays on has a hint")
        let off = Safety.shared.disabledMessage()
        check(off.contains("Ask the user") && !off.contains("/") && !off.lowercased().contains("delete")
              && !off.contains("CUD_DISABLED") && !off.contains("cud "), "the kill switch text has no way around it")
        rig = RouteRig()
        rig.typeFails = true
        check(rig.send("type", ["text": "a"]).status == 500 && rig.send("key", ["key": "a"]).status == 500,
              "no event is an error")

        rig = RouteRig()
        rig.tapError = .permissionMissing
        let denied = rig.send("type", ["text": "a"])
        check(denied.status == 403 && denied.body["missing"] as? String == "input_monitoring"
              && (denied.body["hint"] as? String)?.contains("pane:\"input\"") == true, "the 403 has a hint")

        rig = RouteRig()
        let long = rig.send("type", ["text": String(repeating: "a", count: 1000)], limit: 4.5)
        check(long.status == 400 && long.body["code"] as? String == "text_too_long_for_time"
              && !rig.log.contains("post"), "N10 a text that does not fit is not typed")

        // N4: the user changed the focus in the wait.
        let click: [String: Any] = ["op": "click", "x": 1, "y": 1, "pid": 7]
        for (route, body, status) in [("mouse", click, 409), ("type", ["text": "a", "pid": 7], 409),
                                      ("key", ["key": "a"], 409), ("activate", ["pid": 7], 200),
                                      ("perform", ["el": "e1", "axAction": "AXPress"], 200)] {
            rig = RouteRig()
            rig.onSleep = { [unowned rig] in if rig.now < 100.5 { rig.tap?.onHuman(.click) } }
            check(rig.send(route, body).status == status, "N4 \(route) after a focus change")
        }
    }

    /// A stop for the user names the class of the input, and nothing more.
    private static func userInputChecks() {
        func names(_ r: (status: Int, body: [String: Any]), _ input: String, _ label: String) -> Bool {
            r.status == 409 && r.body["code"] as? String == "yielded_to_human" && r.body["userInput"] as? String == input
                && r.body["error"] as? String == "input stopped because the user is active. Last input of the user: \(label)"
                && r.body["hint"] as? String == "Read the screen before you try again. The next call itself waits, "
                    + "5 s maximum, until the user makes no input for 0.4 s"
                && Set(r.body.keys) == ["ok", "code", "error", "completed", "userInput", "hint"]
        }
        for (kind, input, label) in [
            (.move, "pointer_move", "pointer move"), (.click, "click", "click"), (.scroll, "scroll", "scroll"),
            (.key, "key", "key"),
        ] as [(HumanInputClass, String, String)] {
            var rig = RouteRig()
            rig.onActivate = { [unowned rig] in rig.tap?.onHuman(kind) }
            check(names(rig.send("activate", ["pid": 7]), input, label), "\(input) during the input is named")
            rig = RouteRig()
            rig.onSleep = { [unowned rig] in rig.tap?.onHuman(kind) }
            check(names(rig.send("type", ["text": "a"]), input, label), "\(input) in the full wait is named")
            rig = RouteRig()
            rig.onSleep = { [unowned rig] in if rig.now < 100.5 { rig.tap?.onHuman(kind) } }
            check(names(rig.send("type", ["text": "a"]), input, label), "\(input) before the pause is named")
            rig = RouteRig()
            rig.onSleep = { [unowned rig] in if rig.now < 100.5 { rig.tap?.onHuman(kind) } }
            let begun = rig.send("inputSession", ["op": "begin"])
            check(begun.body["humanSeen"] as? Bool == true && begun.body["userInput"] as? String == input,
                  "begin names \(input)")
            let step = rig.send("key", ["key": "a", "inputSession": begun.body["session"] as? String ?? ""])
            check(names(step, input, label), "the first step of a batch names \(input)")
        }

        // Only the tap was off for a time, so the class is not known.
        var rig = RouteRig()
        rig.onSleep = { [unowned rig] in if rig.now < 100.5 { rig.tap?.onHuman(.tapDisabled) } }
        check(names(rig.send("type", ["text": "a"]), "unknown", "unknown"), "an unknown input is not guessed")

        for (route, body) in [("type", ["text": "a"]), ("inputSession", ["op": "begin"])] {
            rig = RouteRig()
            rig.inputHeld = [.fn]
            let r = rig.send(route, body)
            check(r.status == 409 && r.body["code"] as? String == "yielded_to_human"
                  && r.body["userInput"] as? String == "held" && r.body["held"] as? [String] == ["fn"]
                  && r.body["error"] as? String == "input stopped because the Fn key counts as held. "
                      + "Ask the user to press and release it"
                  && r.body["hint"] == nil && rig.log == ["tap"], "a held key stops \(route), and the reply names it")
        }
        rig = RouteRig()
        check(rig.send("inputSession", ["op": "begin"]).body["userInput"] == nil, "begin with an idle user names no input")
    }

    private static func sessionRouteChecks() {
        var rig = RouteRig()
        check(rig.send("inputSession", [:]).status == 400 && rig.send("inputSession", ["op": "x"]).status == 400
              && rig.log.isEmpty, "session with a bad op")
        let begun = rig.send("inputSession", ["op": "begin"])
        let id = begun.body["session"] as? String ?? ""
        check(begun.status == 200 && id.count == 32 && begun.body["humanSeen"] as? Bool == false, "session begin")
        let down = rig.send("mouse", ["op": "down", "x": 1, "y": 1, "inputSession": id])
        check(down.status == 200 && rig.taps == 1, "a down in a batch uses its session")
        rig.trusted = false
        rig.blocked = true
        rig.killed = true
        for session in [id, id, "unknown"] {
            let r = rig.send("inputSession", ["op": "end", "session": session])
            check(r.status == 200 && r.body["ok"] as? Bool == true, "session end has no gate")
        }
        check(rig.send("inputSession", ["op": "begin"]).status == 403, "session begin needs Accessibility")
        rig.trusted = true
        check(rig.send("inputSession", ["op": "begin"]).status == 429 && rig.taps == 1, "session begin and the kill switch")
        rig.blocked = false
        check(rig.send("type", ["text": "a", "inputSession": id]).body["code"] as? String == "session_expired",
              "a step after the end")

        // S2: the client goes away after the last check of the wait.
        rig = RouteRig()
        var checks = 0
        _ = rig.send("inputSession", ["op": "begin"], gone: { checks += 1; return false })
        rig = RouteRig()
        var left = checks - 1
        let gone = rig.send("inputSession", ["op": "begin"], gone: { left -= 1; return left < 0 })
        check(gone.status == 499 && gone.body["session"] == nil, "S2 begin with no client gives no id")
        let tap = rig.tap
        _ = rig.open()
        check(rig.taps == 2 && rig.tap !== tap, "S2 the session of a lost client ended")
    }

    private static func requestTimeChecks() {
        let limit = HTTPServer.defaultTimeoutMs
        check(HTTPServer.timeoutMs(headers: ["Host: x", "X-Timeout-Ms: 1234"]) == 1234, "timeout header")
        for value in ["", "0", "-5", "1.5", "abc"] {
            check(HTTPServer.timeoutMs(headers: ["x-timeout-ms: \(value)"]) == limit, "timeout header \(value) is the default")
        }
        check(HTTPServer.timeoutMs(headers: [String]()) == limit && limit == 30_000, "no timeout header")
        check(HTTPServer.isSessionEnd("inputSession", ["op": "end"])
              && !HTTPServer.isSessionEnd("inputSession", ["op": "begin"])
              && !HTTPServer.isSessionEnd("type", ["op": "end"]), "only a session end runs off the work queue")
    }
}

/// The drawn cursor gets the correct states from the real routes.
extension SelfTest {
    private static func cursorRouteChecks() {
        func begins(_ rig: RouteRig) -> [CursorState] {
            rig.cursor.compactMap { if case .begin(let s, _) = $0.1, s != .working { return s } else { return nil } }
        }

        var rig = RouteRig()
        let id = rig.open()
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5, "inputSession": id])
        rig.now += 0.3
        _ = rig.send("type", ["text": String(repeating: "a", count: 200), "inputSession": id])
        rig.now += 0.3
        _ = rig.send("key", ["key": "return", "inputSession": id])
        check(cursorStates(rig.cursor) == [.moving, .clicking, .working, .typing, .working, .pressingKeys, .working, .hidden],
              "cursor states of a slow batch")
        check(rig.cursor.last?.1 == .end, "each request ends its state")

        rig = RouteRig()
        _ = rig.send("type", ["text": "abc"])
        check(begins(rig) == [.typing], "one typing state for one text")
        check(rig.typedText == "abc" && rig.cursor.last?.1 == .end, "typing ends with the last character")

        rig = RouteRig()
        var count = 0
        rig.onType = { [unowned rig] in
            count += 1
            if count == 3 { rig.tap?.onHuman(.key) }
        }
        _ = rig.send("type", ["text": "abcdef"])
        check(rig.typedText == "ab" && begins(rig) == [.typing] && rig.cursor.last?.1 == .stopped(.yieldedToHuman(.key)),
              "typing ends when the user stops it")
        check(cursorStates(rig.cursor) == [.typing, .hidden], "no working label after a stop")

        rig = RouteRig()
        rig.onType = { [unowned rig] in rig.tap?.onHuman(.key) }
        _ = rig.send("type", ["text": "abc"])
        check(begins(rig).isEmpty, "no typing label when no character is typed")

        rig = RouteRig()
        rig.typeFails = true
        _ = rig.send("type", ["text": "abc"])
        check(begins(rig).isEmpty && rig.cursor.last?.1 == .end, "no typing label when macOS makes no event")

        rig = RouteRig()
        rig.pointRefused = true
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5])
        check(begins(rig) == [.moving] && rig.cursor.last?.1 == .end, "no clicking label for a refused click")

        rig = RouteRig()
        _ = rig.send("mouse", ["op": "drag", "x": 1, "y": 2, "toX": 3, "toY": 4])
        check(rig.cursor.map(\.1) == [.begin(.moving, at: CGPoint(x: 1, y: 2)),
                                      .begin(.dragging, at: CGPoint(x: 3, y: 4)), .end], "cursor path of a drag")

        rig = RouteRig()
        let scrolls = rig.open()
        for body in [["dy": -3, "x": 5, "y": 5], ["dy": -3, "x": 9, "y": 9], ["dy": -3]] as [[String: Any]] {
            let reply = rig.send("mouse", body.merging(["op": "scroll", "inputSession": scrolls]) { a, _ in a })
            check(reply.status == 200, "a scroll step of the batch is accepted")
            rig.now += 0.3
        }
        check(cursorStates(rig.cursor) == [.scrolling(.down), .working, .hidden],
              "three scroll steps in a batch are one scrolling state")
        check(rig.cursor.contains { $0.1 == .begin(.scrolling(.down), at: nil) }, "a scroll with no point shows its state")

        rig = RouteRig()
        rig.onSleep = { [unowned rig] in rig.tap?.onHuman(.key) }
        let refused = rig.send("inputSession", ["op": "begin"])
        check(refused.body["code"] as? String == "yielded_to_human" && rig.cursor.map(\.1) == [.stopped(.yieldedToHuman(.key))],
              "a batch that cannot start tells that the user has control")

        rig = RouteRig()
        _ = rig.send("mouse", ["op": "click", "x": 5000, "y": 1])
        check(rig.cursor.isEmpty, "a bad request does not change the cursor")
        fieldBeforeCursorChecks()
        passwordClickWithCursorChecks()
        humanHookChecks()
        userActsChecks()
        actAfterCheckpointChecks()
        batchBadgeChecks()
        pointTimeChecks()
        readEventChecks()
        actBeforeReadChecks()
        expiredSessionChecks()
    }

    /// The password guard of version 9 and the cursor of version 10 in one route.
    private static func fieldBeforeCursorChecks() {
        let rig = RouteRig()
        var statesAtRead: [CursorEvent] = []
        rig.fieldAt = { [unowned rig] _ in
            statesAtRead = rig.cursor.map(\.1)
            return .secure
        }
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5])
        check(statesAtRead == [.begin(.moving, at: CGPoint(x: 5, y: 5))] && rig.fieldReads == 1,
              "the clicked field is read before the clicking state and the press")
        check(rig.cursor.map(\.1).contains(.begin(.clicking, at: CGPoint(x: 5, y: 5))), "then the cursor shows the click")
        let typed = rig.send("type", ["text": "abc"])
        check(typed.body["code"] as? String == "secure_field" && rig.typedText.isEmpty,
              "typing after a click on a password field is refused with the drawn cursor")
    }

    /// The record of a password click keeps the rules of version 10 while the drawn
    /// cursor is visible, also when the click then stops or gets no answer.
    private static func passwordClickWithCursorChecks() {
        let password: [String: Any] = ["op": "click", "x": 5, "y": 5]
        func start() -> RouteRig {
            let rig = RouteRig()
            rig.linger = 60
            rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? .secure : .plain }
            // A down and an up use the real `HeldButton` with a fake event.
            let post = rig.effects.post
            rig.effects.post = { [unowned rig] request, call in
                guard call.checkpoint() == nil else { return InputService.Outcome() }
                switch request {
                case let .down(p, button):
                    return rig.held.press(owner: call.owner, button: button, at: p) { true }
                        ? InputService.Outcome(completed: 1) : InputService.Outcome(failure: .buttonHeld)
                case .up(let p):
                    return rig.held.release(owner: call.owner, at: p)
                        ? InputService.Outcome(completed: 1) : InputService.Outcome(failure: .noButton)
                default: return post(request, call)
                }
            }
            return rig
        }
        func refuses(_ rig: RouteRig) -> Bool {
            let before = rig.typedText
            return rig.send("type", ["text": "ab"]).body["code"] as? String == "secure_field" && rig.typedText == before
        }
        for (name, route, body) in [
            ("a plain click", "mouse", ["op": "click", "x": 1, "y": 1]), ("AXPress", "perform", press),
            ("a path", "mouse", ["op": "path", "windowId": 7, "strokes": [[10, 10, 20, 20]]]),
        ] as [(String, String, [String: Any])] {
            let rig = start()
            _ = rig.send("mouse", password)
            check(cursorState(rig.cursor, at: rig.now) != .hidden, "password click: the cursor is visible")
            check(rig.send(route, body).status == 200 && cursorState(rig.cursor, at: rig.now) != .hidden && refuses(rig),
                  "password click: \(name) with a visible cursor does not end the record")
            rig.now += FocusMoves.clickLimit + 0.1
            check(rig.send("type", ["text": "ab"]).status == 200 && rig.typedText == "ab", "password click: the time ends it after \(name)")
        }
        // The `up` of a held button starts the time, with the cursor events between them.
        let held = start()
        let id = held.open()
        for (op, pause) in [("down", 6.0), ("up", 1)] {
            _ = held.send("mouse", ["op": op, "x": 5, "y": 5, "inputSession": id])
            // The session stays open with reads.
            for _ in 0..<Int(pause) {
                held.now += 1
                _ = Router.runRead(id: id, clientGone: { false }, store: held.store, cursor: held.effects.cursor, drawn: { _ in }, used: {}) {}
            }
        }
        check(refuses(held), "password click: the up starts the 5 s with a visible cursor")
        // The user stops the click after the read of the field: the record is there.
        let stopped = start()
        let read = stopped.fieldAt
        stopped.fieldAt = { [unowned stopped] in
            stopped.tap?.onHuman(.move)
            return read($0)
        }
        check(stopped.send("mouse", password).status == 409 && stopped.events.isEmpty, "password click: the user stops it")
        stopped.now += 1
        check(refuses(stopped), "password click: a stop after the read keeps the record")
        // A stop comes in the activation of an `up` with a target. The stop releases the
        // button, so the 5 s start then, as after the `up` of version 10.
        for code in ["yielded_to_human", "secure_input", "client_gone"] {
            let late = start()
            let batch = late.open()
            _ = late.send("mouse", ["op": "down", "x": 5, "y": 5, "inputSession": batch])
            for _ in 0..<6 {
                late.now += 1
                _ = Router.runRead(id: batch, clientGone: { false }, store: late.store, cursor: late.effects.cursor, drawn: { _ in }, used: {}) {}
            }
            check(late.held.isHeld(by: batch), "password click: the button is down for 6 s before \(code)")
            var gone = false
            late.onAction = { [unowned late] in
                switch code {
                case "yielded_to_human": late.tap?.onHuman(.key)
                case "secure_input": late.secure = true
                default: gone = true
                }
            }
            let up = late.send("mouse", ["op": "up", "x": 5, "y": 5, "pid": 7, "inputSession": batch], gone: { gone })
            late.onAction = {}
            late.secure = false
            check(up.body["code"] as? String == code && late.ups == 1 && refuses(late),
                  "password click: an up that stops with \(code) in the activation starts the 5 s")
        }
        // A button that goes up with no `up` also starts the 5 s at its release.
        for name in ["the end of the batch", "a timer after an act of the user", "a stop for secure input"] {
            let rig = start()
            let id = rig.open()
            _ = rig.send("mouse", ["op": "down", "x": 5, "y": 5, "inputSession": id])
            for _ in 0..<6 {
                rig.now += 1
                _ = Router.runRead(id: id, clientGone: { false }, store: rig.store, cursor: rig.effects.cursor, drawn: { _ in }, used: {}) {}
            }
            check(rig.held.isHeld() && rig.ups == 0, "password click: the button is down for 6 s before \(name)")
            switch name {
            case "the end of the batch": _ = rig.send("inputSession", ["op": "end", "session": id])
            case "a stop for secure input":
                rig.secure = true
                _ = rig.send("mouse", ["op": "move", "x": 5, "y": 5, "inputSession": id])
                rig.secure = false
            default:
                rig.timers = []
                rig.tap?.onHuman(.key)
                rig.timers.forEach { $0() }
            }
            check(!rig.held.isHeld() && rig.ups == 1, "password click: \(name) releases the button")
            check(refuses(rig), "password click: \(name) starts the 5 s")
            rig.now += FocusMoves.clickLimit + 0.1
            check(rig.send("type", ["text": "ab"]).status == 200 && rig.typedText == "ab", "password click: the time ends it after \(name)")
        }
        // No typing label for a text that the record refuses.
        let rig = start()
        _ = rig.send("mouse", password)
        rig.cursor = []
        check(refuses(rig) && !rig.cursor.contains { $0.1 == .begin(.typing, at: nil) }, "password click: a refused text shows no typing")
    }

    private static func humanHookChecks() {
        var rig = RouteRig()
        let id = rig.open()
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5, "inputSession": id])
        check(rig.humans == 0, "the click of the agent is no act of the user")
        rig.tap?.onHuman(.tapDisabled)
        check(rig.humans == 0, "a tap that stops is no act of the user")
        rig.tap?.onHuman(.key)
        rig.tap?.onHuman(.key)
        check(rig.humans == 1, "an act between two steps is told at once and one time")

        rig = RouteRig()
        rig.linger = 60
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5])
        rig.tap?.onHuman(.click)
        check(rig.humans == 1, "an act after a single call is told while the tap is on")
    }

    /// The cursor and the status icon tell the same, at the time of the act.
    private static func userActsChecks() {
        var rig = RouteRig()
        let id = rig.open()
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5, "inputSession": id])
        rig.now += 1
        check(cursorState(rig.cursor, at: rig.now) == .working && statusState(rig.status, at: rig.now) == .engaged,
              "between two steps the agent works")
        rig.tap?.onHuman(.key)
        check(cursorState(rig.cursor, at: rig.now) == .hidden && statusState(rig.status, at: rig.now) == .paused,
              "an act between two steps hides the cursor together with paused")
        rig.now += 1
        check(rig.send("mouse", ["op": "click", "x": 5, "y": 5, "inputSession": id]).status == 409
              && cursorState(rig.cursor, at: rig.now) == .hidden, "the next step keeps the cursor hidden")

        // The user acts while the helper reads the element at the point.
        rig = RouteRig()
        rig.fieldAt = { [unowned rig] _ in
            rig.tap?.onHuman(.click)
            return .plain
        }
        let reply = rig.send("mouse", ["op": "click", "x": 5, "y": 5])
        check(reply.status == 409 && reply.body["code"] as? String == "yielded_to_human" && rig.events.isEmpty,
              "an act during the point checks stops the click")
        check(statusStates(rig.status) == [.engaged, .paused, .ready, .hidden] && cursorStates(rig.cursor) == [.moving, .hidden],
              "an act during the point checks gives no flash of on")

        // The user acts at the time of the first character.
        rig = RouteRig()
        rig.onEvent = { [unowned rig] _ in rig.tap?.onHuman(.key) }
        _ = rig.send("type", ["text": "abc"])
        check(rig.typedText == "a" && statusStates(rig.status) == [.engaged, .paused, .ready, .hidden]
              && cursorStates(rig.cursor).isEmpty, "an act at the first character gives no flash of on")

        // The user acts while the app handles the action, and the action gives ok.
        for (route, body) in [("perform", ["el": "e1", "axAction": "AXPress"]), ("setValue", ["el": "e1", "value": "abc"])] {
            rig = RouteRig()
            rig.onAction = { [unowned rig] in
                rig.now += 1
                rig.tap?.onHuman(.key)
                rig.now += 1
            }
            check(rig.send(route, body).status == 200 && rig.cursor.last?.1 == .end, "\(route) that ran gives ok after an act of the user")
            check(statusStates(rig.status) == [.engaged, .paused, .ready, .hidden] && cursorStates(rig.cursor).isEmpty,
                  "\(route): ok after an act of the user keeps paused")
        }
    }

    /// The user acts at each moment when the monitor reads the clock. The last one of a
    /// checkpoint comes after its check of the user. No "on" comes after the act.
    private static func actAfterCheckpointChecks() {
        for (route, body) in [("mouse", ["op": "click", "x": 5, "y": 5]), ("key", ["key": "a"]), ("type", ["text": "ab"]),
                              ("perform", ["el": "e1", "axAction": "AXPress"])] as [(String, [String: Any])] {
            var acts = 0
            var late: [Int] = []
            for moment in 1...100 {
                let rig = RouteRig()
                let id = rig.open()
                var left = moment
                rig.onClock = { [unowned rig] in
                    left -= 1
                    if left == 0 { rig.tap?.onHuman(.key) }
                }
                _ = rig.send(route, body.merging(["inputSession": id]) { a, _ in a })
                guard left <= 0 else { break }
                acts += 1
                let after = rig.status.drop { $0.1 != .human }
                if after.isEmpty || after.contains(where: { $0.1 == .begin }) { late.append(moment) }
            }
            check(acts > 3 && acts < 100 && late.isEmpty, "\(route): no on after an act between a checkpoint and its state: \(late)")
        }
    }

    /// "Computer use on" is true: a wait in an open batch keeps it, and reads after the
    /// batch do not, also when they never stop.
    private static func batchBadgeChecks() {
        let rig = RouteRig()
        let id = rig.open()
        func poll(_ id: String?) {
            rig.now += 0.5
            _ = Router.runRead(id: id, clientGone: { false }, store: rig.store, cursor: rig.effects.cursor,
                               drawn: { rig.cursor.append((rig.now, $0)) },
                               used: { rig.status.append((rig.now, .used)) }) {}
        }
        _ = rig.send("key", ["key": "a", "inputSession": id])
        let start = rig.now
        for _ in 0..<20 { poll(id) }
        check([0, 2.9, 3.1, 6, 9.9, 12.9].allSatisfy { statusState(rig.status, at: start + $0) == .engaged },
              "a long wait in an open batch stays on")
        _ = rig.send("inputSession", ["op": "end", "session": id])
        let end = rig.now
        for _ in 0..<200 { poll(nil) }
        check(statusState(rig.status, at: end + 2.9) == .engaged && statusState(rig.status, at: end + 3.1) == .ready
              && statusState(rig.status, at: end + 100) == .ready, "reads after the batch do not keep on")
        check(cursorState(rig.cursor, at: end + 100) == .working, "the cursor stays with working during these reads")
    }

    /// All reads at the point of one click share `InputCall.pointTime`.
    private static func pointTimeChecks() {
        let click: [String: Any] = ["op": "click", "x": 5, "y": 5, "pid": 7]
        var rig = RouteRig()
        rig.pointReadTime = 0.5
        check(rig.send("mouse", click).status == 200 && rig.pointLimits == [2, 1.5], "the second read gets the time that is left")

        rig = RouteRig()
        rig.pointReadTime = 1.2
        var reply = rig.send("mouse", click)
        check(reply.status == 409 && reply.body["code"] as? String == "point_no_answer" && rig.events.isEmpty
              && reply.body["completed"] as? Int == 0, "reads that are too slow together stop the click")
        // The quiet wait is 0.4 s.
        check(rig.now - 100 < 2.6, "a click waits for 2 s maximum at its point")

        for (body, code) in [(click, "point_not_in_window"), (["op": "click", "x": 5, "y": 5], "point_no_answer")] {
            rig = RouteRig()
            rig.pointReadTime = 60
            reply = rig.send("mouse", body)
            check(reply.status == 409 && reply.body["code"] as? String == code && rig.events.isEmpty && rig.now - 100 < 2.6
                  && rig.pointLimits.count == 1, "an app that does not answer stops the click: \(code)")
        }

        // The target, the password check, and the element of `AgentClick`.
        func limits(_ rig: RouteRig, are want: [TimeInterval]) -> Bool {
            rig.pointLimits.count == want.count && zip(rig.pointLimits, want).allSatisfy { abs($0 - $1) < 0.001 }
        }
        rig = RouteRig()
        rig.readsClickElement = true
        rig.pointReadTime = 0.5
        check(rig.send("mouse", click).status == 200 && limits(rig, are: [2, 1.5, 1]) && !rig.events.isEmpty,
              "the third read gets the time that is left")
        rig = RouteRig()
        rig.readsClickElement = true
        rig.pointReadTime = 0.7
        reply = rig.send("mouse", click)
        check(reply.status == 409 && reply.body["code"] as? String == "point_no_answer" && rig.events.isEmpty
              && limits(rig, are: [2, 1.3, 0.6]), "a third read that is too slow stops the click")

        // The client stops to wait 0.5 s after the quiet wait of 0.4 s.
        rig = RouteRig()
        rig.pointReadTime = 60
        reply = rig.send("mouse", ["op": "click", "x": 5, "y": 5], limit: 0.9)
        check(reply.body["code"] as? String == "point_no_answer" && rig.events.isEmpty && limits(rig, are: [0.5]),
              "a click does not wait longer than its call: \(rig.pointLimits)")
        check(reply.body["error"] as? String == "the app at the point did not answer in time; no input was sent",
              "the error of a short wait names no wrong time")
    }

    /// The user acts after the check of a batch read and before its state.
    private static func actBeforeReadChecks() {
        let rig = RouteRig()
        let id = rig.open()
        _ = rig.send("key", ["key": "a", "inputSession": id])
        rig.now += 1
        rig.onTimer = { [unowned rig] in rig.tap?.onHuman(.key) }
        var reads = 0
        _ = Router.runRead(id: id, clientGone: { false }, store: rig.store, cursor: rig.effects.cursor, drawn: { _ in }, used: {}) {
            reads += 1
            rig.now += 5
        }
        check(reads == 1 && rig.humans == 1, "the act comes between the check and the read")
        check(statusStates(rig.status) == [.engaged, .paused, .ready, .hidden], "a batch read does not change paused to on")
    }

    /// A late request of an ended batch A comes while batch B is open.
    private static func expiredSessionChecks() {
        let rig = RouteRig()
        let a = rig.open()
        _ = rig.send("inputSession", ["op": "end", "session": a])
        let b = rig.open()
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5, "inputSession": b])
        rig.now += 0.5
        func bWorks() -> Bool {
            cursorState(rig.cursor, at: rig.now) == .working && statusState(rig.status, at: rig.now) == .engaged
        }
        let late = rig.send("mouse", ["op": "click", "x": 9, "y": 9, "inputSession": a])
        check(late.body["code"] as? String == "session_expired" && bWorks(), "an input of an expired batch does not hide the open one")
        let read = Router.runRead(id: a, clientGone: { false }, store: rig.store, cursor: rig.effects.cursor, drawn: { _ in }, used: {}) {}
        guard case .failure(.sessionExpired) = read else { return check(false, "a read of an ended batch is refused") }
        check(bWorks(), "a read of an expired batch does not hide the open one")
    }

    private static func readEventChecks() {
        func read(_ rig: RouteRig, _ id: String?) -> (log: [String], ok: Bool) {
            var log: [String] = []
            let result = Router.runRead(id: id, clientGone: { false }, store: rig.store, cursor: {
                switch $0 {
                case .begin: log.append("begin")
                case .end: log.append("end")
                default: log.append("stopped")
                }
            }, drawn: { log.append($0 == .end ? "drawn end" : "drawn") }, used: { log.append("used") }) { log.append("read") }
            if case .success = result { return (log, true) }
            return (log, false)
        }
        check(read(RouteRig(), nil).log == ["drawn", "read", "drawn end", "used"], "a single screenshot is ready before the icon can appear")
        let rig = RouteRig()
        let id = rig.open()
        check(read(rig, id) == (["begin", "read", "end"], true), "a read of a batch keeps the icon on")
        check(read(rig, "none") == ([], false), "a read of an expired session never shows on")
        rig.tap?.onHuman(.key)
        check(read(rig, id) == (["stopped"], false), "a read after an act of the user never shows on")
        lostReaderChecks()
    }

    /// A client that goes away in a read of a batch must not keep a button down.
    private static func lostReaderChecks() {
        func hold(_ rig: RouteRig) -> String {
            let id = rig.open()
            _ = rig.store.input(id: id, needsSameFocus: false, endsAt: .infinity, clientGone: { false }) { [unowned rig] call in
                _ = rig.held.press(owner: call.owner, button: .left, at: .zero) { true }
            }
            return id
        }
        func isOpen(_ rig: RouteRig, _ id: String) -> Bool {
            if case .success = rig.store.read(id: id, clientGone: { false }, body: {}) { return true }
            return false
        }
        func read(_ rig: RouteRig, _ id: String?, gone: @escaping () -> Bool, _ body: () -> Void) {
            _ = Router.runRead(id: id, clientGone: gone, store: rig.store, cursor: { _ in }, drawn: { _ in }, used: {}, read: body)
        }

        var rig = RouteRig()
        var id = hold(rig)
        read(rig, id, gone: { false }) {}
        check(rig.held.isHeld(by: id) && rig.ups == 0 && isOpen(rig, id), "a read of a batch keeps the button and the session")
        var gone = false
        read(rig, id, gone: { gone }) { gone = true }
        check(!rig.held.isHeld() && rig.ups == 1 && !isOpen(rig, id), "a client that is gone after a read ends the session")

        // The timer of the store, while the read still runs.
        rig = RouteRig()
        id = hold(rig)
        gone = false
        var upsInRead = 0
        read(rig, id, gone: { gone }) {
            gone = true
            let due = rig.timers
            rig.timers = []
            due.forEach { $0() }
            upsInRead = rig.ups
        }
        check(upsInRead == 1 && rig.ups == 1 && !isOpen(rig, id), "a client that is gone in a long read ends the session at once")

        rig = RouteRig()
        id = hold(rig)
        read(rig, nil, gone: { true }) {}
        check(rig.held.isHeld(by: id) && isOpen(rig, id) && rig.taps == 1, "a single read opens and ends no session")
    }
}
