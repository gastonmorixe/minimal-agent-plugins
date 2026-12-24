import ApplicationServices
import Foundation

// Offline checks of the input routes, with a fake tap and fake effects: no
// event tap starts, no event is posted, and no app or permission is read.

private final class FakeRouteTap: HumanTap {
    let onHuman: (HumanInputClass) -> Void
    var error: HumanActivityError?
    let finished = true
    init(_ onHuman: @escaping (HumanInputClass) -> Void) { self.onHuman = onHuman }
    func start() -> HumanActivityError? { error }
    func ensureEnabled() -> Bool { true }
    func stop() {}
}

/// One fake helper. `log` has each effect in sequence.
private final class RouteRig {
    var now: TimeInterval = 100
    var log: [String] = []
    var taps = 0
    var ups = 0
    var tap: FakeRouteTap?
    var tapError: HumanActivityError?
    var secure = false
    var trusted = true
    var blocked = false
    var killed = false
    var outcome = AXService.ActivateOutcome.ok
    var keyRefused = false
    var pointRefused = false
    var softError = false
    var posted = InputService.Outcome(completed: 1)
    var onActivate: () -> Void = {}
    var onPost: (InputCall) -> Void = { _ in }
    var onSleep: () -> Void = {}

    lazy var held = HeldButton { [unowned self] _ in { _ in self.ups += 1 } }
    lazy var store = InputSessionStore(
        monitor: HumanActivityMonitor(
            makeTap: { [unowned self] human, _ in
                let t = FakeRouteTap(human)
                t.error = tapError
                taps += 1
                log.append("tap")
                tap = t
                return t
            },
            clock: { [unowned self] in now },
            sleep: { [unowned self] in now += $0; onSleep() },
            secureInputActive: { [unowned self] in secure },
            userSessionActive: { true }, inputHeld: { false }),
        held: held, clock: { [unowned self] in now }, schedule: { _, _ in })

    lazy var effects = InputEffects(
        accessibility: { [unowned self] in trusted ? nil : (403, ["error": "ax"]) },
        gate: { [unowned self] _ in blocked ? ["error": "blocked"] : nil },
        disabled: { [unowned self] in killed ? "killed" : nil },
        clamp: { $0.x < 1000 ? $0 : nil },
        activate: { [unowned self] _, _, checkpoint in
            log.append("activate")
            onActivate()
            return checkpoint() == nil ? outcome : .stopped
        },
        keyFocus: { [unowned self] _ in
            log.append("keyFocus")
            return keyRefused ? (409, ["code": "window_not_focused"]) : nil
        },
        point: { [unowned self] _, _ in
            log.append("point")
            return pointRefused ? (409, ["code": "point_not_in_window"]) : nil
        },
        post: { [unowned self] _, call in
            log.append("post")
            onPost(call)
            return posted
        },
        setValue: { [unowned self] _, _, checkpoint in write("setValue", checkpoint) },
        perform: { [unowned self] _, _, checkpoint in write("perform", checkpoint) })

    private func write(_ name: String, _ checkpoint: () -> InputStop?) -> [String: Any] {
        onActivate()
        // A soft error: `wrap` gives it a 200.
        guard checkpoint() == nil else { return ["error": "input stopped"] }
        log.append(name)
        return softError ? ["error": "soft"] : ["ok": true]
    }

    func send(_ route: String, _ body: [String: Any], limit: TimeInterval = 30,
              gone: @escaping () -> Bool = { false }) -> (status: Int, body: [String: Any]) {
        let r = route == "inputSession"
            ? Router.handleSession(Body(body), clientGone: gone, store: store, effects: effects)
            : Router.handleInput(route, Body(body), clientGone: gone, endsAt: now + limit, store: store,
                                 effects: effects)
        return (r.status, r.json as? [String: Any] ?? [:])
    }

    func open() -> String { send("inputSession", ["op": "begin"]).body["session"] as? String ?? "" }
}

extension SelfTest {
    static func inputRouteChecks() {
        badRequestChecks()
        inputOrderChecks()
        inputStopChecks()
        sessionRouteChecks()
        requestTimeChecks()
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
            ("key", [:], "requires combo or key"),
            ("key", ["combo": "cmd+nokey"], "unrecognized key combo"),
            ("keypress", ["key": "nokey"], "unrecognized key"),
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
        check(Set(["mouse", "type", "key", "keypress", "activate", "setValue", "perform"]) == Safety.mutatingRoutes,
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
        order("type", ["text": "ab", "pid": 7], ["tap", "activate", "keyFocus", "post"], "type")
        order("key", ["key": "a", "windowId": 7], ["tap", "activate", "keyFocus", "post"], "key")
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
        rig = RouteRig()
        rig.posted = InputService.Outcome(completed: 3)
        rig.onPost = { [unowned rig] call in rig.secure = true; _ = call.checkpoint() }
        let part = rig.send("type", ["text": "abcd"])
        check(part.status == 409 && part.body["code"] as? String == "secure_input"
              && part.body["completed"] as? Int == 3, "a stop gives the completed count")
        rig = RouteRig()
        rig.posted = InputService.Outcome(completed: 0, failure: .noEvent)
        check(rig.send("type", ["text": "a"]).status == 500, "no event is an error")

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
