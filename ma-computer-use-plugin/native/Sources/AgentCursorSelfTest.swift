import AppKit
import ApplicationServices

// Offline checks of the drawn cursor and of the click ways. No window comes to
// the screen, no event is posted, and the real pointer does not move.

private final class QuietTap: HumanTap {
    let finished = true
    func start() -> HumanActivityError? { nil }
    func ensureEnabled() -> Bool { true }
    func stop() {}
}

/// A fake Mac with a pointer at 10,10. The agent clicks at 300,200.
private final class ClickRig {
    static let user = CGPoint(x: 10, y: 10)
    static let target = CGPoint(x: 300, y: 200)

    var now: TimeInterval = 100
    var human: (HumanInputClass) -> Void = { _ in }
    var facts = ClickFacts(role: "AXButton", actions: ["AXPress"], inWeb: false, inFrontWindow: true)
    var pressResult = AXError.success
    var focusWorks = true
    var held = false
    var secure = false
    var pointer = ClickRig.user
    var log: [String] = []
    var onPost: () -> Void = {}
    var onWait: () -> Void = {}

    func run(_ request: InputRequest, before: () -> Void = {}) -> InputService.Outcome? {
        let store = InputSessionStore(
            monitor: HumanActivityMonitor(
                makeTap: { [unowned self] onHuman, _ in
                    human = onHuman
                    return QuietTap()
                },
                clock: { [unowned self] in now }, sleep: { [unowned self] in now += $0 },
                secureInputActive: { [unowned self] _ in secure }, userSessionActive: { true }, inputHeld: { false }),
            held: HeldButton { _ in { _ in } }, clock: { [unowned self] in now }, schedule: { _, _ in })
        let effects = ClickEffects(
            element: { _ in AXUIElementCreateApplication(getpid()) },
            facts: { [unowned self] _ in facts },
            press: { [unowned self] _ in
                log.append("press")
                return pressResult
            },
            focus: { [unowned self] _ in
                log.append("focus")
                return focusWorks
            },
            pointer: { [unowned self] in pointer },
            warp: { [unowned self] in
                log.append("warp")
                pointer = $0
            },
            wait: { [unowned self] _ in onWait() },
            buttonHeld: { [unowned self] in held })
        let result = store.input(id: nil, needsSameFocus: false, endsAt: now + 30, clientGone: { false }) { call in
            before()
            return AgentClick.run(request, call, effects: effects) {
                guard call.checkpoint() == nil else { return InputService.Outcome() }
                log.append("post")
                if case .drag(_, let to, _, _) = request { pointer = to } else { pointer = ClickRig.target }
                onPost()
                return InputService.Outcome(completed: 1)
            }
        }
        focusAge = store.focusMoves.age()
        return try? result.get()
    }

    var focusAge = TimeInterval.infinity
}

extension SelfTest {
    static func agentCursorChecks() {
        cursorPanelChecks()
        clickWayChecks()
        restoreChecks()
        clickRunChecks()
    }

    private static func cursorPanelChecks() {
        // The primary display is 982 high. AppKit starts at its bottom left.
        let origin = AgentCursor.panelOrigin(for: CGPoint(x: 100, y: 200), primaryHeight: 982)
        check(origin.x + AgentCursor.tip.x == 100 && origin.y + AgentCursor.tip.y == 782, "cursor tip on the primary display")
        let above = AgentCursor.panelOrigin(for: CGPoint(x: -50, y: -300), primaryHeight: 982)
        check(above.x + AgentCursor.tip.x == -50 && above.y + AgentCursor.tip.y == 1282, "cursor tip on a display above and left")

        let panel = AgentCursorPanel(size: AgentCursor.size)
        check(!panel.canBecomeKey && !panel.canBecomeMain && panel.becomesKeyOnlyIfNeeded, "cursor panel never key or main")
        check(panel.ignoresMouseEvents && !panel.isOpaque && !panel.hidesOnDeactivate, "cursor panel lets clicks through")
        check(panel.styleMask.contains(.nonactivatingPanel) && !panel.styleMask.contains(.titled), "cursor panel style")
        check(panel.collectionBehavior.isSuperset(of: [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]),
              "cursor panel on all Spaces")
        check(panel.level.rawValue > ScreenshotService.maxCoverLayer, "cursor panel never counts as a cover")
        check(!panel.isAccessibilityElement(), "cursor panel is no accessibility element")

        let gate = CursorThrottle(interval: 0.25)
        check(gate.pass(now: 1) && !gate.pass(now: 1.2) && gate.pass(now: 1.25), "typing badge limit")
    }

    private static func clickWayChecks() {
        let button = ClickFacts(role: "AXButton", actions: ["AXPress"], inWeb: false, inFrontWindow: true)
        let field = ClickFacts(role: "AXTextField", inWeb: false, inFrontWindow: true, focusSettable: true, characters: 0)
        func with(_ f: ClickFacts, _ change: (inout ClickFacts) -> Void) -> AgentClick.Way {
            var copy = f
            change(&copy)
            return AgentClick.way(copy)
        }
        check(AgentClick.way(button) == .press, "a native button gets AXPress")
        check(AgentClick.way(field) == .focus, "an empty text field gets the focus")
        check(with(button) { $0.actions = [] } == .pointer, "no AXPress gives the pointer")
        check(with(button) { $0.enabled = false } == .pointer, "a disabled button gives the pointer")
        check(with(button) { $0.inWeb = true } == .pointer, "web content gives the pointer")
        check(with(button) { $0.inWeb = nil } == .pointer, "an unknown parent gives the pointer")
        check(with(button) { $0.inFrontWindow = false } == .pointer, "a back window gives the pointer")
        for role in [nil, "AXLink", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXRow", "AXImage", "AXGroup"] {
            check(with(button) { $0.role = role } == .pointer, "role \(role ?? "nil") gives the pointer")
        }
        check(with(field) { $0.characters = 3 } == .pointer, "a field with text gives the pointer")
        check(with(field) { $0.characters = nil } == .pointer, "a field of unknown length gives the pointer")
        check(with(field) { $0.secure = true } == .pointer, "a password field gives the pointer")
        check(with(field) { $0.focusSettable = false } == .pointer, "a field with no settable focus gives the pointer")
    }

    private static func restoreChecks() {
        let user = CGPoint(x: 10, y: 10), agent = CGPoint(x: 300.4, y: 200)
        func back(_ now: CGPoint?, before: CGPoint? = user, human: Bool = false) -> CGPoint? {
            AgentClick.restorePoint(before: before, agentPoint: agent, now: now, humanActive: human)
        }
        check(back(CGPoint(x: 300, y: 200)) == user, "restore when the pointer did not move")
        check(back(CGPoint(x: 304, y: 200)) == nil, "no restore after a move of the user")
        check(back(agent, human: true) == nil, "no restore while the user is active")
        check(back(nil) == nil && back(agent, before: nil) == nil, "no restore with an unknown pointer")
    }

    private static func clickRunChecks() {
        let click = InputRequest.click(at: ClickRig.target, button: .left, clicks: 1)

        var rig = ClickRig()
        var out = rig.run(click)
        check(out?.via == "ax" && out?.completed == 1 && rig.log == ["press"] && rig.pointer == ClickRig.user,
              "a press posts no event and moves no pointer")
        check(rig.focusAge == 0, "a press counts as a focus move")

        rig = ClickRig()
        rig.pressResult = .actionUnsupported
        out = rig.run(click)
        check(out?.via == "pointer" && rig.log == ["press", "post", "warp"] && rig.pointer == ClickRig.user,
              "a press that did not occur falls back to the pointer")

        rig = ClickRig()
        rig.pressResult = .cannotComplete
        out = rig.run(click)
        check(out?.via == "ax" && out?.warning != nil && rig.log == ["press"], "an unsure press gives no second click")

        rig = ClickRig()
        rig.facts = ClickFacts(role: "AXTextArea", inWeb: false, inFrontWindow: true, focusSettable: true, characters: 0)
        rig.focusWorks = false
        out = rig.run(click)
        check(out?.via == "pointer" && rig.log == ["focus", "post", "warp"], "a focus that did not move falls back")

        rig = ClickRig()
        out = rig.run(click) { rig.human(.key) }
        check(out?.completed == 0 && rig.log.isEmpty, "an active user stops the press and the click")

        rig = ClickRig()
        out = rig.run(click) { rig.secure = true }
        check(out?.completed == 0 && rig.log.isEmpty, "secure input stops the press")

        rig = ClickRig()
        rig.held = true
        _ = rig.run(click)
        check(!rig.log.contains("press"), "no press while a button is held")

        let others: [(InputRequest, String)] = [
            (.click(at: ClickRig.target, button: .left, clicks: 2), "double click"),
            (.click(at: ClickRig.target, button: .right, clicks: 1), "right click"),
            (.drag(from: .zero, to: CGPoint(x: 400, y: 400), button: .left, steps: 5), "drag"),
        ]
        for (request, name) in others {
            rig = ClickRig()
            out = rig.run(request)
            check(out?.via == "pointer" && rig.log == ["post", "warp"] && rig.pointer == ClickRig.user,
                  "\(name) uses the pointer and puts it back")
        }

        rig = ClickRig()
        rig.onWait = { rig.pointer.x += 40 }
        _ = rig.run(others[2].0)
        check(!rig.log.contains("warp"), "no restore when the user moved the pointer")

        rig = ClickRig()
        rig.onPost = { rig.human(.click) }
        _ = rig.run(others[0].0)
        check(!rig.log.contains("warp"), "no restore when the user clicked")

        rig = ClickRig()
        out = rig.run(.move(ClickRig.target))
        check(out?.via == nil && rig.pointer == ClickRig.target, "a move keeps the pointer at its point")
    }
}
