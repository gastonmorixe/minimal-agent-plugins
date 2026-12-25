import ApplicationServices
import Foundation

// How a click reaches an element, so the agent does not take the real pointer of
// the user (`via` in the reply):
// 1. `ax`: AXPress on a native control, or the focus for an empty text field.
//    The pointer does not move.
// 2. `pointer`: the mouse events of `InputService`. Then the pointer goes back.

/// What the choice needs to know about the element at the point.
struct ClickFacts {
    var role: String?
    var actions: [String] = []
    var enabled = true
    /// The element is in web content. Nil when the way up could not be read.
    var inWeb: Bool?
    /// The app is the front app, and the window is its main or focused window.
    var inFrontWindow = false
    var secure = false
    var focusSettable = false
    /// The number of characters in a text field. It is not the text.
    var characters: Int?
}

/// The parts that touch the Mac. The self-test uses fakes.
struct ClickEffects {
    /// The element at a point, read in `limit` seconds maximum.
    var element: (_ point: CGPoint, _ limit: TimeInterval) -> AXUIElement?
    var facts: (AXUIElement) -> ClickFacts
    var press: (AXUIElement) -> AXError
    /// Set the focus. True only when the element then has the keyboard focus.
    var focus: (AXUIElement) -> Bool
    var pointer: () -> CGPoint?
    /// Move the pointer with no event, so the human detector sees nothing.
    var warp: (CGPoint) -> Void
    var wait: (TimeInterval) -> Void
    var buttonHeld: () -> Bool
}

enum AgentClick {
    enum Way: Equatable {
        case press, focus, pointer
    }

    /// Native controls where AXPress does the same as a click. Not in the list:
    /// 1. AXLink and all web content: a page can ignore AXPress, and macOS then
    ///    still gives a success, so no fallback is possible.
    /// 2. AXPopUpButton, AXMenuButton and menu items: the app can hold the answer
    ///    until its menu closes.
    /// 3. Rows, cells, images, groups and custom roles: a click selects, and
    ///    AXPress does something different or nothing.
    static let pressRoles: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXDisclosureTriangle"]
    static let textRoles: Set<String> = ["AXTextField", "AXTextArea"]

    /// The time for the app to get the last up of a drag before the pointer goes
    /// back. A click needs none: `InputService.click` waits after each up.
    static let dragSettle: TimeInterval = 0.02
    /// The pointer is still where the agent put it.
    static let restoreTolerance: CGFloat = 1.5
    static let axTimeout: Float = 1

    // MARK: - Pure

    /// The way for one left click. Each unknown fact gives the pointer.
    static func way(_ f: ClickFacts) -> Way {
        guard let role = f.role, f.enabled, f.inWeb == false, f.inFrontWindow, !f.secure else { return .pointer }
        if pressRoles.contains(role), f.actions.contains(kAXPressAction as String) { return .press }
        // Only an empty field: AppKit can select all the text of a field that gets
        // the focus, and the next `type` would then replace it. A click also puts
        // the caret at the point.
        if textRoles.contains(role), f.focusSettable, f.characters == 0 { return .focus }
        return .pointer
    }

    /// True when the app certainly did not get the press, so a mouse click is not
    /// a second click. Not `invalidUIElement`: a press that closes a dialog can give
    /// it, and a mouse click would then go to what is below the dialog.
    static func notPressed(_ e: AXError) -> Bool {
        [.actionUnsupported, .notImplemented, .apiDisabled].contains(e)
    }

    /// Where to put the pointer back, or nil to leave it.
    /// - before: the pointer before the action.
    /// - agentPoint: where the agent put it.
    /// - now: the pointer now. A different point is a move of the user.
    static func restorePoint(before: CGPoint?, agentPoint: CGPoint, now: CGPoint?, humanActive: Bool) -> CGPoint? {
        guard !humanActive, let before, let now else { return nil }
        let still = abs(now.x - agentPoint.x) <= restoreTolerance && abs(now.y - agentPoint.y) <= restoreTolerance
        return still ? before : nil
    }

    /// The point of the line `a` to `b` that is the nearest to `p`. A drag that stops
    /// in the middle leaves the pointer on this line.
    static func nearest(to p: CGPoint, from a: CGPoint, to b: CGPoint) -> CGPoint {
        let dx = b.x - a.x, dy = b.y - a.y
        let length = dx * dx + dy * dy
        guard length > 0 else { return a }
        let t = min(1, max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length))
        return CGPoint(x: a.x + dx * t, y: a.y + dy * t)
    }

    // MARK: - Run

    /// Run one request. `post` posts its events with `InputService`.
    static func run(_ request: InputRequest, _ call: InputCall, effects: ClickEffects,
                    post: () -> InputService.Outcome) -> InputService.Outcome {
        switch request {
        case let .click(p, button, clicks):
            // With a held button, the pointer way gives the correct refusal.
            let single = button == .left && clicks == 1 && !effects.buttonHeld()
            let element = single ? effects.element(p, call.pointTimeLeft()) : nil
            if single, element == nil, call.pointTimeLeft() <= 0 { return InputService.Outcome(failure: .pointNoAnswer) }
            clickStarts(at: p, on: element, call: call)
            if let element, let done = accessible(element, call, effects) { return done }
            return withPointer(settle: 0, call, effects, agentPoint: { _, _ in p }, post)
        case let .drag(from, to, _, _):
            // After a complete drag, only its end is correct: a different point of the line
            // is a move of the user.
            return withPointer(settle: dragSettle, call, effects,
                               agentPoint: { $1 ? to : nearest(to: $0, from: from, to: to) }, post)
        default: return post()
        }
    }

    /// Run all strokes of a `path` with the pointer, then put it back one time.
    /// - trail: each point where the agent can have left the pointer, read after `run`.
    static func aroundPath(_ call: InputCall, effects: ClickEffects, trail: () -> [CGPoint],
                           _ run: () -> InputService.Outcome) -> InputService.Outcome {
        withPointer(settle: dragSettle, call, effects, agentPoint: { now, _ in
            trail().min { hypot($0.x - now.x, $0.y - now.y) < hypot($1.x - now.x, $1.y - now.y) }
        }, run)
    }

    /// The one place that knows of each click, for the two ways and for each
    /// button. It runs one time, before the press or the mouse events, so a stop
    /// can still come after it. The store notes the focus move again after the
    /// request.
    /// - element: the element at the point, or nil when nobody read it (a double
    ///   click, a different button, or a failed read).
    static func clickStarts(at point: CGPoint, on element: AXUIElement?, call: InputCall) {
        call.focusMoves.note()
    }

    /// Click with Accessibility. Nil when the mouse events must do it.
    private static func accessible(_ el: AXUIElement, _ call: InputCall,
                                   _ effects: ClickEffects) -> InputService.Outcome? {
        switch way(effects.facts(el)) {
        case .pointer: return nil
        case .focus:
            guard call.checkpoint() == nil else { return InputService.Outcome() }
            return effects.focus(el) ? InputService.Outcome(completed: 1, via: "ax") : nil
        case .press:
            guard call.checkpoint() == nil else { return InputService.Outcome() }
            let err = effects.press(el)
            if notPressed(err) { return nil }
            var outcome = InputService.Outcome(completed: 1, via: "ax")
            if err != .success {
                outcome.warning = "AXPress gave \(axErrorName(err)); the app possibly did the click. "
                    + "Read the screen before you click again"
            }
            return outcome
        }
    }

    /// Post the events, then put the pointer back. Also after an error or a stop in
    /// the middle, but not after a stop by the user, who has the pointer then. With
    /// no event, the pointer is still at `before`, so nothing changes.
    /// - agentPoint: where the agent can have left the pointer, when it is at `now`.
    ///   It is read after `post`.
    private static func withPointer(settle: TimeInterval, _ call: InputCall, _ effects: ClickEffects,
                                    agentPoint: (_ now: CGPoint, _ complete: Bool) -> CGPoint?,
                                    _ post: () -> InputService.Outcome) -> InputService.Outcome {
        let before = effects.pointer()
        var outcome = post()
        if outcome.failure == nil, outcome.completed > 0 { outcome.via = "pointer" }
        if settle > 0 { effects.wait(settle) }
        let now = effects.pointer()
        if let now, now != before, let agent = agentPoint(now, outcome.completed > 0),
           let back = restorePoint(before: before, agentPoint: agent, now: now, humanActive: call.humanActive) {
            effects.warp(back)
        }
        return outcome
    }
}

extension ClickEffects {
    static let live = ClickEffects(
        element: { p, limit in
            let hit = AXService.hitTest(p, limit: limit).element
            if let hit { AXUIElementSetMessagingTimeout(hit, AgentClick.axTimeout) }
            return hit
        },
        facts: { readFacts($0) },
        press: { $0.perform(kAXPressAction as String) },
        focus: { el in
            guard el.set(kAXFocusedAttribute as String, kCFBooleanTrue) == .success else { return false }
            for _ in 0..<4 {
                let focused: AXUIElement? = AXUIElementCreateSystemWide().value(kAXFocusedUIElementAttribute as String)
                if let focused, CFEqual(focused, el) { return true }
                usleep(15_000)
            }
            return false
        },
        pointer: { CGEvent(source: nil)?.location },
        warp: { p in
            guard CGWarpMouseCursorPosition(p) == .success else { return }
            // Without it, macOS can ignore the mouse of the user for a short time
            // after a warp.
            CGAssociateMouseAndMouseCursorPosition(1)
        },
        wait: { usleep(useconds_t($0 * 1_000_000)) },
        buttonHeld: { HeldButton.shared.isHeld() })

    /// Read only what `AgentClick.way` needs, and stop at the first fact that
    /// gives the pointer.
    private static func readFacts(_ el: AXUIElement) -> ClickFacts {
        var f = ClickFacts(role: el.role)
        guard let role = f.role else { return f }
        let isText = AgentClick.textRoles.contains(role)
        guard isText || AgentClick.pressRoles.contains(role) else { return f }
        f.enabled = el.isEnabled
        guard f.enabled, let pid = el.pid, pid == AXService.frontPid(),
              let window: AXUIElement = el.value(kAXWindowAttribute as String) else { return f }
        f.inFrontWindow = window.value(kAXMainAttribute as String) == true
            || window.value(kAXFocusedAttribute as String) == true
        guard f.inFrontWindow else { return f }
        f.inWeb = inWeb(el)
        guard f.inWeb == false else { return f }
        if isText {
            f.secure = el.secureKind().verdict != .plain
            guard !f.secure else { return f }
            f.focusSettable = el.isSettable(kAXFocusedAttribute as String)
            f.characters = el.value(kAXNumberOfCharactersAttribute as String)
        } else {
            f.actions = el.actionNames()
        }
        return f
    }

    /// True below an AXWebArea, false when the way up ends at a window or an app,
    /// and nil when it cannot be read in time.
    private static func inWeb(_ el: AXUIElement) -> Bool? {
        // WebKit and Chromium give it to each element of a page, so one read is
        // sufficient there.
        if el.attributeNames().contains("AXDOMClassList") { return true }
        let deadline = DispatchTime.now() + 0.5
        var next: AXUIElement? = el
        var hops = 0
        while let cur = next, hops < AXService.maxAncestorHops, DispatchTime.now() < deadline {
            AXUIElementSetMessagingTimeout(cur, AgentClick.axTimeout)
            guard let role = cur.role else { return nil }
            if role == "AXWebArea" { return true }
            if role == "AXWindow" || role == "AXApplication" { return false }
            next = cur.parent
            hops += 1
        }
        return nil
    }
}
