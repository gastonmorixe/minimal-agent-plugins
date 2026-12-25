import CoreGraphics
import Foundation

// The input routes and the `inputSession` route (Wave 1C). Each input request
// goes through one `InputSessionStore`, so the helper stops when the user is
// active. The parse part is pure and runs first: a bad request never starts the
// event tap.

/// One input request with all its fields checked.
enum InputRequest {
    case move(CGPoint)
    case click(at: CGPoint, button: CGMouseButton, clicks: Int)
    case down(at: CGPoint, button: CGMouseButton)
    case up(at: CGPoint)
    case drag(from: CGPoint, to: CGPoint, button: CGMouseButton, steps: Int)
    case path(strokes: [PathStroke], button: CGMouseButton)
    case scroll(dy: Int32, dx: Int32, at: CGPoint?)
    case type(String)
    case key(code: CGKeyCode, flags: CGEventFlags, holdMs: Int)
    case activate
    case setValue(el: String, value: Any)
    case perform(el: String, action: String)

    /// The input goes to a screen point or to the focused element, so it is
    /// wrong after the user changed the focus. Also with a target (N4).
    var needsSameFocus: Bool {
        switch self {
        case .activate, .setValue, .perform: return false
        default: return true
        }
    }

    /// The input goes to the element with the keyboard focus.
    var goesToKeyFocus: Bool {
        switch self {
        case .type, .key: return true
        default: return false
        }
    }

    /// The state that the drawn cursor shows while this request runs. It is the one
    /// place that maps an action to a state.
    /// - hold: the button that the session holds before the request.
    func cursorState(_ hold: HeldButton.Hold) -> CursorState {
        switch self {
        case .move: return hold == .none ? .moving : .dragging
        case .click, .down: return .clicking
        case .up: return hold == .dragged ? .dragging : .clicking
        case .drag: return .dragging
        case .path: return .drawing
        case .scroll(let dy, _, _): return .scrolling(ScrollWay(dy: dy))
        case .type: return .typing
        case .key: return .pressingKeys
        case .activate, .setValue, .perform: return .working
        }
    }

    /// The state after an Accessibility write to an element: the cursor goes to it.
    /// - axAction: the action of `perform`, or nil for `setValue`.
    static func cursorState(axAction: String?) -> CursorState {
        axAction == "AXPress" || axAction == "AXShowMenu" ? .clicking : .working
    }

    /// The points of the drawn cursor: before the checks, and for the action.
    var cursorPath: (start: CGPoint?, end: CGPoint?) {
        switch self {
        case .move(let p), .click(let p, _, _), .down(let p, _), .up(let p): return (p, p)
        case let .drag(from, to, _, _): return (from, to)
        // `runPath` tells the end of each stroke.
        case let .path(strokes, _): return (strokes.first?.points.first, nil)
        // No start: `moving` must not come between two scroll steps.
        case .scroll(_, _, let p): return (nil, p)
        default: return (nil, nil)
        }
    }

    /// Escape with no modifiers.
    var isPlainEscape: Bool {
        if case .key(let code, let flags, _) = self { return code == 0x35 && flags.isEmpty }
        return false
    }

    var leavesButtonDown: Bool {
        if case .down = self { return true }
        return false
    }

    /// The point of a press, which can move the focus to the element there.
    var clickPoint: CGPoint? {
        switch self {
        case .click(let p, _, _), .down(let p, _), .drag(let p, _, _, _): return p
        default: return nil
        }
    }

    /// The point that must be in the target, or nil when no check is necessary.
    var pressPoint: CGPoint? {
        switch self {
        case .click(let p, _, _), .down(let p, _), .drag(let p, _, _, _): return p
        case .scroll(_, _, let p): return p
        default: return nil
        }
    }
}

/// The result of `Router.parseInput`.
enum ParsedInput {
    case ok(InputRequest)
    case bad(String)  // the text of the 400
}

/// The parts of an input route that touch the Mac. The self-test uses fakes, so
/// it can check the sequence and post nothing.
struct InputEffects {
    typealias Reply = (status: Int, json: Any)
    typealias Checkpoint = () -> InputStop?

    /// The 503 when macOS runs with no WindowServer. It comes before all other checks.
    var windowServer: () -> Reply?
    /// The 403 when Accessibility is absent.
    var accessibility: () -> Reply?
    /// The kill switch and the rate limit.
    var gate: (_ route: String) -> [String: Any]?
    /// The kill switch only: its error text while it is on.
    var disabled: () -> String?
    /// Nil when the point is on no display.
    var clamp: (CGPoint) -> CGPoint?
    var activate: (Body, inout AXService.InputTarget, @escaping Checkpoint) -> AXService.ActivateOutcome
    var keyFocus: (AXService.InputTarget?) -> Reply?
    /// Read the focused element. `SecureField.keyboardGate` decides.
    var secureFocus: () -> SecureField.FocusAnswer
    /// The two reads of the fallback in `SecureField.FocusReader`.
    var frontPid: () -> pid_t?
    var frontFocus: (pid_t) -> SecureField.FocusAnswer
    /// `limit` is the maximum time of the read here and in `clickedField`.
    var point: (CGPoint, AXService.InputTarget?, _ limit: TimeInterval) -> Reply?
    /// Read the element at the point of a press, before the press.
    var clickedField: (CGPoint, _ limit: TimeInterval) -> (verdict: SecureField.Verdict?, pid: pid_t?)
    /// Post the events of a mouse or key request.
    var post: (InputRequest, InputCall) -> InputService.Outcome
    /// The frame of the target window, or nil when it closed or cannot be read. A
    /// target with no window gets the focused window of its app.
    /// - limit: the maximum time of the read, or nil for the usual limits of each message.
    var windowFrame: (inout AXService.InputTarget, _ limit: TimeInterval?) -> CGRect?
    /// Draw one stroke of a `path`: down, moves, up.
    /// - goesOn: false ends a long stroke, with the button up.
    var stroke: (PathStroke, CGMouseButton, InputCall, _ goesOn: () -> Bool) -> InputService.Outcome
    /// Run all strokes of a `path`, then put the pointer of the user back.
    /// - trail: each point where the agent can have left the pointer.
    var aroundPath: (_ call: InputCall, _ trail: () -> [CGPoint], _ run: () -> InputService.Outcome) -> InputService.Outcome
    /// Post one character of a `type` request.
    var typeCharacter: (Character, InputCall) -> InputService.CharacterResult
    /// Tell the drawn cursor and the status icon what occurs. It must return at once.
    var cursor: (CursorEvent) -> Void
    /// Wait, in seconds.
    var pause: (TimeInterval) -> Void
    var setValue: (_ el: String, _ value: Any, Checkpoint) -> [String: Any]
    var perform: (_ el: String, _ action: String, Checkpoint) -> [String: Any]

    static let live = InputEffects(
        windowServer: { WindowServer.refusal(absent: WindowServer.isAbsent()) },
        accessibility: { Router.accessibilityError() },
        gate: { Safety.shared.gate(route: $0) },
        disabled: { Safety.shared.disabled ? Safety.shared.disabledMessage() : nil },
        clamp: { Safety.shared.clamp($0) },
        activate: { body, resolved, checkpoint in
            AXService.activate(pid: Router.pidArg(body), bundleId: body.string("bundleId"),
                               windowId: Router.windowIdArg(body), windowEl: body.string("el"),
                               resolved: &resolved, checkpoint: checkpoint)
        },
        keyFocus: { Router.keyFocusError($0) },
        secureFocus: { AXService.focusedAnswer() },
        frontPid: { AXService.frontPid() },
        frontFocus: { AXService.focusedAnswer(ofApp: $0) },
        point: { Router.pointError($0, $1, limit: $2) },
        clickedField: { AXService.clickedField(at: $0, limit: $1) },
        post: { request, call in
            AgentClick.run(request, call, effects: .live) { InputEffects.post(request, call) }
        },
        windowFrame: { target, limit in
            guard let limit else { return AXService.frame(ofTarget: &target) }
            // A late read can continue after the limit, so it has its own copy.
            let own = target
            return AXService.bounded(limit) {
                var copy = own
                return AXService.frame(ofTarget: &copy)
            } ?? nil
        },
        stroke: { InputService.stroke($0, button: $1, call: $2, out: .live, goesOn: $3) },
        aroundPath: { AgentClick.aroundPath($0, effects: .live, trail: $1, $2) },
        typeCharacter: { InputService.typeCharacter($0, call: $1, out: .live) },
        cursor: {
            AgentCursor.send($0)
            StatusFeed.shared.send($0)
        },
        pause: { usleep(useconds_t($0 * 1_000_000)) },
        setValue: { el, value, checkpoint in
            AgentCursor.around(InputRequest.cursorState(axAction: nil), frame: { Registry.shared.get(el)?.frame }) {
                AXService.setValue(handle: el, value: value, checkpoint: checkpoint)
            } worked: { $0["ok"] as? Bool == true }
        },
        perform: { el, action, checkpoint in
            AgentCursor.around(InputRequest.cursorState(axAction: action), frame: { Registry.shared.get(el)?.frame }) {
                AXService.perform(handle: el, action: action, checkpoint: checkpoint)
            } worked: { $0["ok"] as? Bool == true }
        })

    /// The user acted. No request tells it: it can come between two steps. The drawn
    /// cursor goes away together with the change of the status icon.
    /// - cursor: the drawn cursor only. A stop would also show "Paused" when no agent
    ///   was at work, and `human` does not.
    static func userActed(cursor: (CursorEvent) -> Void, status: (StatusEvent) -> Void) {
        cursor(.stopped(.yieldedToHuman(nil)))
        status(.human)
    }

    private static func post(_ request: InputRequest, _ call: InputCall) -> InputService.Outcome {
        switch request {
        case .move(let p): return InputService.move(to: p, call: call)
        case let .click(p, button, clicks):
            return InputService.click(at: p, button: button, clicks: clicks, call: call, out: .live)
        case let .down(p, button): return InputService.mouseDown(at: p, button: button, call: call)
        case .up(let p): return InputService.mouseUp(at: p, call: call)
        case let .drag(from, to, button, steps):
            return InputService.drag(from: from, to: to, button: button, steps: steps, call: call)
        case let .scroll(dy, dx, p):
            return InputService.scroll(dyLines: dy, dxLines: dx, at: p, call: call)
        case let .key(code, flags, holdMs):
            return InputService.keyPress(code: code, flags: flags, holdMs: holdMs, call: call, out: .live)
        // `runInput` types a text with `typeCharacter`, and `runPath` draws with
        // `stroke`. The others post no event.
        case .type, .path, .activate, .setValue, .perform: return InputService.Outcome()
        }
    }
}

extension Router {
    typealias Reply = InputEffects.Reply

    // MARK: - Parse

    /// Check each field of an input request. Pure, but for `clamp`.
    static func parseInput(_ route: String, _ body: Body, clamp: (CGPoint) -> CGPoint?) -> ParsedInput {
        switch route {
        case "activate":
            guard namesTarget(body) else { return .bad("activate requires pid, bundleId, windowId or el") }
            return .ok(.activate)
        case "setValue":
            guard let el = body.string("el"), let value = body.any("value") else {
                return .bad("setValue requires el and value")
            }
            return .ok(.setValue(el: el, value: value))
        case "perform":
            guard let el = body.string("el"), let action = body.string("axAction") else {
                return .bad("perform requires el and axAction")
            }
            return .ok(.perform(el: el, action: action))
        case "type":
            guard let text = body.string("text") else { return .bad("type requires text") }
            return .ok(.type(text))
        case "key", "keypress": return parseKey(body)
        case "mouse": return parseMouse(body, clamp: clamp)
        default: return .bad("unknown input route \(route)")
        }
    }

    private static func parseMouse(_ body: Body, clamp: (CGPoint) -> CGPoint?) -> ParsedInput {
        let op = body.string("op") ?? "move"
        let button = parseButton(body.string("button"))
        let inBatch = body.string("inputSession") != nil
        func point(_ x: String, _ y: String) -> CGPoint? {
            guard let px = body.cgFloat(x), let py = body.cgFloat(y) else { return nil }
            return clamp(CGPoint(x: px, y: py))
        }
        func atPoint(_ make: (CGPoint) -> InputRequest) -> ParsedInput {
            guard let p = point("x", "y") else { return .bad("mouse \(op) requires on-screen x,y") }
            return .ok(make(p))
        }
        switch op {
        case "move": return atPoint { .move($0) }
        case "click", "leftclick":
            let clicks: Int
            if body.any("clicks") != nil {
                guard let c = body.int("clicks"), (1...3).contains(c) else {
                    return .bad("clicks must be an integer from 1 to 3")
                }
                clicks = c
            } else {
                clicks = 1
            }
            return atPoint { .click(at: $0, button: button, clicks: clicks) }
        case "doubleclick": return atPoint { .click(at: $0, button: .left, clicks: 2) }
        case "rightclick": return atPoint { .click(at: $0, button: .right, clicks: 1) }
        case "middleclick": return atPoint { .click(at: $0, button: .center, clicks: 1) }
        case "down":
            // A single call releases its button at its end, so its down has no use.
            guard inBatch else {
                return .bad("mouse down needs a batch; use drag, or put down and up in one batch")
            }
            return atPoint { .down(at: $0, button: button) }
        case "up":
            // A single call never holds a button.
            guard inBatch else { return .bad(InputService.Failure.noButton.message) }
            return atPoint { .up(at: $0) }
        case "drag":
            for name in ["x", "y", "toX", "toY"] where body.cgFloat(name) == nil {
                return .bad("mouse drag requires on-screen x,y,toX,toY")
            }
            guard let from = point("x", "y"), let to = point("toX", "toY") else {
                return .bad("mouse drag points must be on-screen")
            }
            let steps: Int
            if body.any("steps") != nil {
                guard let s = body.int("steps"), (1...100).contains(s) else {
                    return .bad("steps must be an integer from 1 to 100")
                }
                steps = s
            } else {
                steps = 20
            }
            return .ok(.drag(from: from, to: to, button: button, steps: steps))
        case "path": return parsePath(body, button: button, clamp: clamp)
        case "scroll":
            // rangeError already gave 400 for a value that does not fit.
            let dy = body.int("dy").flatMap { Int32(exactly: $0) } ?? 0
            let dx = body.int("dx").flatMap { Int32(exactly: $0) } ?? 0
            let at = point("x", "y")
            if at == nil, body.cgFloat("x") != nil, body.cgFloat("y") != nil {
                return .bad("mouse scroll x,y must be on-screen")
            }
            return .ok(.scroll(dy: dy, dx: dx, at: at))
        default: return .bad("unknown mouse op \(op)")
        }
    }

    private static func parseKey(_ body: Body) -> ParsedInput {
        let holdMs: Int
        if body.any("holdMs") != nil {
            guard let h = body.int("holdMs"), (0...5000).contains(h) else {
                return .bad("holdMs must be an integer from 0 to 5000")
            }
            holdMs = h
        } else {
            holdMs = 0
        }
        if let combo = body.string("combo") {
            switch Keycodes.parseCombo(combo) {
            case .bad(let message): return .bad(message)
            case let .ok(code, flags): return .ok(.key(code: code, flags: flags, holdMs: holdMs))
            }
        }
        guard let key = body.string("key") else { return .bad("key requires combo or key") }
        guard let code = Keycodes.keycode(for: key) else { return .bad("unrecognized key: \(key)") }
        var flags: CGEventFlags = []
        if body.any("modifiers") != nil {
            guard let mods = body.stringArray("modifiers") else {
                return .bad("modifiers must be an array of strings")
            }
            for m in mods {
                guard let f = Keycodes.modifier(for: m) else {
                    return .bad("unrecognized modifier: \(m)")
                }
                flags.insert(f)
            }
        }
        return .ok(.key(code: code, flags: flags, holdMs: holdMs))
    }

    /// The body names an app or a window.
    static func namesTarget(_ body: Body) -> Bool {
        body.string("bundleId") != nil || body.int("pid") != nil
            || body.int("windowId") != nil || body.string("el") != nil
    }

    // MARK: - Run

    /// One request of an input route. Each check of the request comes before the
    /// session, and each check of the screen comes in it, after the quiet wait.
    static func handleInput(_ route: String, _ body: Body, clientGone: @escaping () -> Bool,
                            endsAt: TimeInterval, store: InputSessionStore,
                            effects: InputEffects) -> Reply {
        if let refused = effects.windowServer() { return refused }
        if let refused = effects.accessibility() { return refused }
        if let blocked = effects.gate(route) { return (429, blocked) }
        // A number that does not fit its native type must not trap the daemon.
        if let message = rangeError(body) ?? targetTypeError(body) ?? targetedScrollError(route, body) {
            return (400, ["error": message])
        }
        let request: InputRequest
        switch parseInput(route, body, clamp: effects.clamp) {
        case .bad(let message): return (400, ["error": message])
        case .ok(let parsed): request = parsed
        }
        let result = store.input(id: body.string("inputSession"), needsSameFocus: request.needsSameFocus,
                                 endsAt: endsAt, clientGone: clientGone) { call -> Reply in
            let (reply, completed) = runInput(request, body, call, effects)
            effects.cursor(call.stopped.map { .stopped($0) } ?? .end)
            // The stop is first: after it, `reply` can be a soft error with 200.
            guard let stop = call.stopped else { return reply }
            let stopped = stopReply(stop, completed: completed)
            guard var json = stopped.json as? [String: Any], let facts = reply.json as? [String: Any] else { return stopped }
            // Only a `path` has these two.
            for name in ["total", "partial"] { json[name] = facts[name] }
            return (stopped.status, facts["focusUnknown"] != nil ? withFocusWarning(json) : json)
        }
        switch result {
        case .success(let reply): return reply
        case .failure(let stop):
            tellStop(stop, effects.cursor)
            return stopReply(stop)
        }
    }

    /// The part in the session. The caller tests `call.stopped` first, so the
    /// reply after a stop has no effect.
    private static func runInput(_ request: InputRequest, _ body: Body, _ call: InputCall,
                                 _ effects: InputEffects) -> (reply: Reply, completed: Int) {
        // The kill switch can come during the quiet wait.
        if let message = effects.disabled() { return ((429, ["error": message]), 0) }
        let stopped: (Reply, Int) = ((409, ["error": "input stopped"]), 0)
        guard call.checkpoint() == nil else { return stopped }

        // The drawn cursor goes to the point while the checks run.
        let start = call.hold == .none ? request.cursorPath.start : nil
        call.unlessHumanActive { effects.cursor(.begin(start == nil ? .working : .moving, at: start)) }
        switch request {
        case let .setValue(el, value):
            return (wrap(effects.setValue(el, value, call.checkpoint)), 0)
        case let .perform(el, action):
            return (wrap(effects.perform(el, action, call.checkpoint)), 0)
        case .activate:
            var resolved = AXService.InputTarget()
            let outcome = effects.activate(body, &resolved, call.checkpoint)
            if outcome == .ok { return ((200, ["ok": true]), 1) }
            return ((409, ["ok": false, "error": activateError(outcome), "code": activateCode(outcome),
                           "stale": outcome == .staleElement]), 0)
        default: break
        }

        // Bring the target frontmost first so the keystrokes/clicks land in it.
        // Fail closed: when a target is named but is not frontmost after
        // activation, report it instead of posting input into whichever app
        // happens to be frontmost.
        var target: AXService.InputTarget?
        if namesTarget(body) {
            var resolved = AXService.InputTarget()
            let outcome = effects.activate(body, &resolved, call.checkpoint)
            guard outcome == .ok else {
                return ((409, ["error": activateError(outcome), "code": activateCode(outcome),
                               "activated": false]), 0)
            }
            target = resolved
        }
        if case let .path(strokes, button) = request {
            return runPath(strokes, button: button, target: target, call: call, effects: effects)
        }
        // Set when any check of this request found no field to test.
        var focusUnknown = false
        var focusReader = SecureField.FocusReader(systemWide: effects.secureFocus, frontPid: effects.frontPid,
                                                  frontFocus: effects.frontFocus)
        func focusRefusal() -> Reply? {
            if let refused = effects.keyFocus(target) { return refused }
            switch SecureField.keyboardGate(focusReader.read(), plainEscape: request.isPlainEscape) {
            case .permit: return nil
            case .permitUnchecked:
                focusUnknown = true
                return nil
            case .refuse(let body): return (409, body)
            }
        }
        /// A page can move the focus to a clicked password field late.
        func clickRefusal() -> Reply? {
            guard !request.isPlainEscape, call.focusMoves.passwordClickCounts(frontPid: effects.frontPid),
                  let refused = SecureField.clickedFieldError(.secure) else { return nil }
            return (409, refused)
        }
        func warned(_ json: [String: Any]) -> [String: Any] { focusUnknown ? withFocusWarning(json) : json }

        if request.goesToKeyFocus {
            // An action before this one, also of another call or session, can still
            // move the focus. The activation of the target is such an action.
            if target != nil { call.focusMoves.note() }
            guard InputService.waitForFocus(call: call, pause: effects.pause) else { return stopped }
            // The focus check is the last one, so it stays next to the input.
            if let refused = clickRefusal() ?? focusRefusal() { return (refused, 0) }
        }
        if let p = request.pressPoint, let refused = effects.point(p, target, call.pointTimeLeft()) { return (refused, 0) }

        var typed: Int?
        let outcome: InputService.Outcome
        if case .type(let text) = request {
            let count = text.count
            let seconds = Double(call.charactersThatFit()) * InputCall.secondsPerCharacter
            let fits = InputService.charactersThatFit(text, seconds: seconds, watch: call.focusMoves.watchLeft())
            if count > fits { return (textTooLong(fits: fits), 0) }
            typed = count
            var refused: Reply?
            var showsTyping = false
            outcome = InputService.typeString(text, call: call, post: { ch, call in
                // The app of a password click can come to the front during the text. This
                // reads the front app only while such a click counts.
                if let stop = clickRefusal() {
                    // An active user wins over an app that the user brought to the front.
                    if call.checkpoint() == nil { refused = stop }
                    return .stopped
                }
                let result = effects.typeCharacter(ch, call)
                // Only after a real character, and one time for each text. Not after an
                // act of the user, or "Paused" would change to "on" for a moment.
                if case .posted = result, !showsTyping {
                    call.unlessHumanActive {
                        showsTyping = true
                        effects.cursor(.begin(request.cursorState(.none), at: nil))
                    }
                }
                return result
            }, pause: effects.pause) {
                refused = focusRefusal()
                return refused == nil
            }
            if let refused {
                let body = typeStopped(refused.json, completed: outcome.completed)
                return ((refused.status, warned(body)), outcome.completed)
            }
        } else {
            // Before the press, because the press can change the page.
            var passwordClick = false
            if let p = request.clickPoint {
                let field = effects.clickedField(p, call.pointTimeLeft())
                // The record comes before each refusal below.
                passwordClick = SecureField.clickedFieldError(field.verdict) != nil
                if passwordClick { call.focusMoves.notePasswordClick(pid: field.pid, held: request.leavesButtonDown) }
                // An app that hangs would also not do the click.
                guard call.pointTimeLeft() > 0 else { return (failureReply(.pointNoAnswer), 0) }
            }
            // The user can act during the checks. "Paused" must not change to "on".
            guard call.checkpoint() == nil else { return stopped }
            let state = request.cursorState(call.hold)
            call.unlessHumanActive { effects.cursor(.begin(state, at: request.cursorPath.end)) }
            outcome = effects.post(request, call)
            if passwordClick { call.focusMoves.passwordClickEnded(released: false) }
            if case .up = request, outcome.completed > 0 { call.focusMoves.passwordClickEnded(released: true) }
        }
        if let failure = outcome.failure {
            let reply = failureReply(failure, completed: outcome.completed)
            return ((reply.status, warned(reply.json)), outcome.completed)
        }
        var json: [String: Any] = ["ok": true]
        if let typed { json["typed"] = typed }
        if let via = outcome.via { json["via"] = via }
        if let warning = outcome.warning { json["warning"] = warning }
        return ((200, warned(json)), outcome.completed)
    }

    private static func failureReply(_ failure: InputService.Failure,
                                     completed: Int = 0) -> (status: Int, json: [String: Any]) {
        var json: [String: Any] = ["ok": false, "error": failure.message, "completed": completed]
        if let code = failure.code { json["code"] = code }
        return (failure.status, json)
    }

    /// Add the warning that no check for a password field was possible.
    private static func withFocusWarning(_ json: [String: Any]) -> [String: Any] {
        json.merging(["focusUnknown": true, "focusWarning": SecureField.focusUnknownText]) { a, _ in a }
    }

    /// The body when a focus check stopped a text in the middle. It has the
    /// number of characters, never the text.
    private static func typeStopped(_ refused: Any, completed: Int) -> [String: Any] {
        var json = refused as? [String: Any] ?? [:]
        let reason = (json["error"] as? String ?? "the focus check failed")
            .replacingOccurrences(of: "; no input was sent", with: "")
        json["ok"] = false
        json["completed"] = completed
        json["error"] = "typing stopped after \(completed) characters and the rest was not typed: \(reason)"
        return json
    }

    /// N10: refuse a text that time would cut in the middle.
    static func textTooLong(fits: Int) -> Reply {
        (400, ["ok": false, "code": "text_too_long_for_time", "completed": 0,
               "error": "only \(fits) characters fit in the time that remains; no text was typed. Send the text in parts"])
    }

    /// The response of a stop.
    static func stopReply(_ stop: InputStop, completed: Int = 0) -> Reply {
        var json = stop.json(completed: completed)
        if stop == .permissionMissing {
            json["hint"] = "Call Computer{action:\"perms\",prompt:true,pane:\"input\"}. " + Permissions.grantHint
        }
        // Chromium keeps secure input on after a password field.
        if stop == .secureInput {
            json["hint"] = "If no password field has the focus, bring a different app to the front, then try again."
        }
        return (stop.status, json)
    }

    // MARK: - Session

    /// The `inputSession` route. `end` has no gate: the kill switch and the rate
    /// limit must never keep a tap or a button.
    static func handleSession(_ body: Body, clientGone: () -> Bool, store: InputSessionStore,
                              effects: InputEffects) -> Reply {
        switch body.string("op") {
        case "end":
            if let id = body.string("session") { store.end(id: id) }
            return (200, ["ok": true])
        case "begin":
            if let refused = effects.windowServer() { return refused }
            if let refused = effects.accessibility() { return refused }
            if let message = effects.disabled() { return (429, ["error": message]) }
            switch store.begin(clientGone: clientGone) {
            case .failure(let stop):
                effects.cursor(.stopped(stop))
                return stopReply(stop)
            case .success(let opened):
                // Nobody gets the id, so nobody can send `end`.
                if clientGone() {
                    store.end(id: opened.id)
                    return stopReply(.clientGone)
                }
                return (200, opened.json)
            }
        default: return (400, ["error": "inputSession requires op begin or end"])
        }
    }
}
