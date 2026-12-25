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
    var gone = false
    /// The secure input read does not end in time: `detectorUnavailable`.
    var mainBusy = false
    var pointer = ClickRig.user
    var log: [String] = []
    var onPost: () -> Void = {}
    /// The number of full operations of a post.
    var completed = 1
    var onWait: () -> Void = {}
    /// The time that the app needs for the hit test of the click.
    var elementTime: TimeInterval = 0

    func run(_ request: InputRequest, before: () -> Void = {}) -> InputService.Outcome? {
        let store = InputSessionStore(
            monitor: HumanActivityMonitor(
                makeTap: { [unowned self] onHuman, _ in
                    human = onHuman
                    return QuietTap()
                },
                clock: { [unowned self] in now }, sleep: { [unowned self] in now += $0 },
                secureInputActive: { [unowned self] _ in mainBusy ? nil : secure }, userSessionActive: { true }, inputHeld: { [] }),
            held: HeldButton { _ in { _ in } }, clock: { [unowned self] in now }, schedule: { _, _ in })
        let effects = ClickEffects(
            element: { [unowned self] _, limit in
                now += min(elementTime, limit)
                return elementTime < limit ? AXUIElementCreateApplication(getpid()) : nil
            },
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
        let result = store.input(id: nil, needsSameFocus: false, endsAt: now + 30, clientGone: { [unowned self] in gone }) { call in
            before()
            return AgentClick.run(request, call, effects: effects) {
                guard call.checkpoint() == nil else { return InputService.Outcome() }
                log.append("post")
                if case .drag(_, let to, _, _) = request { pointer = to } else { pointer = ClickRig.target }
                onPost()
                // As the checkpoint before the next event.
                _ = call.checkpoint()
                return InputService.Outcome(completed: completed)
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
        cursorStateChecks()
        cursorHoldChecks()
        clickWayChecks()
        restoreChecks()
        clickRunChecks()
    }

    private static func cursorPanelChecks() {
        // AppKit frames: the primary display is 982 high, and one is above and left.
        let screens = [CGRect(x: 0, y: 0, width: 1512, height: 982), CGRect(x: -400, y: 982, width: 1920, height: 1080)]
        func at(_ x: CGFloat, _ y: CGFloat) -> (screen: CGRect, local: CGPoint)? {
            AgentCursor.locate(CGPoint(x: x, y: y), screens: screens)
        }
        check(at(100, 200)?.screen == screens[0] && at(100, 200)?.local == CGPoint(x: 100, y: 782),
              "cursor tip on the primary display")
        check(at(0, 0)?.screen == screens[0] && at(0, 0)?.local == CGPoint(x: 0, y: 982), "cursor tip in the top left corner")
        check(at(-50, -300)?.screen == screens[1] && at(-50, -300)?.local == CGPoint(x: 350, y: 300),
              "cursor tip on a display above and left")
        check(AgentCursor.locate(.zero, screens: []) == nil, "no cursor with no display")

        let panel = AgentCursorPanel(frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        check(!panel.canBecomeKey && !panel.canBecomeMain && panel.becomesKeyOnlyIfNeeded, "cursor panel never key or main")
        check(panel.ignoresMouseEvents && !panel.isOpaque && !panel.hidesOnDeactivate, "cursor panel lets clicks through")
        check(panel.styleMask.contains(.nonactivatingPanel) && !panel.styleMask.contains(.titled), "cursor panel style")
        check(panel.collectionBehavior.isSuperset(of: [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]),
              "cursor panel on all Spaces")
        check(panel.level.rawValue > ScreenshotService.maxCoverLayer, "cursor panel never counts as a cover")
        check(!panel.isAccessibilityElement() && panel.isAccessibilityHidden(), "cursor panel is no accessibility element")
        belowPanelChecks()
        hitTestChecks()
        MainActor.assumeIsolated { cursorDisplayChecks() }
    }

    /// The real cursor, which never comes to the screen here.
    @MainActor private static func cursorDisplayChecks() {
        let cursor = AgentCursor.shared
        check(NSScreen.screens.allSatisfy { cursor.isDrawn($0.backingScaleFactor) },
              "each label is drawn for each display before the first action")
        let old = CGRect(x: 0, y: 0, width: 1512, height: 982), new = CGRect(x: 0, y: 0, width: 1000, height: 700)
        let point = CGPoint(x: 100, y: 200)
        cursor.position(point, screens: [(old, 2)], 0)
        check(cursor.spot == (old, CGPoint(x: 100, y: 782), 2), "the cursor is at its point")
        NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil)
        cursor.position(point, screens: [(new, 1)], 1)
        check(cursor.spot == (new, CGPoint(x: 100, y: 500), 1), "the same point has a new place after a change of the displays")
        NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil)
        cursor.position(point, screens: [(new, 2)], 2)
        check(cursor.spot.scale == 2, "a new scale of the same display shows its labels")
        check(cursor.isDrawn(1) && cursor.isDrawn(2), "a change of the display keeps the labels of the other scale")
        check(!cursor.isDrawn(3), "no label for a scale that no display has")
        cursor.draw(3)
        check(cursor.isDrawn(3) && cursor.spot.scale == 2, "labels for one more scale do not change the visible ones")
    }

    private static func window(_ pid: Int32, _ bounds: CGRect, alpha: Double = 1) -> TargetsService.CGInfo {
        TargetsService.CGInfo(id: 1, pid: pid, owner: nil, name: nil, bounds: bounds, layer: 0, onScreen: true, alpha: alpha)
    }

    /// The full hit test, with fake reads.
    private static func hitTestChecks() {
        let own = getpid(), all = CGRect(x: 0, y: 0, width: 1000, height: 800)
        func run(_ system: AXService.HitReads.Answer, _ windows: [Int32]) -> (hit: AXService.HitReads.Answer, asked: [pid_t]) {
            var asked: [pid_t] = []
            let hit = AXService.hitTest(CGPoint(x: 50, y: 50), reads: AXService.HitReads(
                system: { _ in system },
                app: { pid, _ in
                    asked.append(pid)
                    return (AXUIElementCreateApplication(pid), .success)
                },
                windows: { windows.map { window($0, all) } }))
            return (hit, asked)
        }
        func element(_ pid: pid_t) -> AXService.HitReads.Answer { (AXUIElementCreateApplication(pid), .success) }

        var r = run(element(8), [own, 9])
        check(r.hit.element?.pid == 8 && r.asked.isEmpty, "hit test: the element of an app is the answer")
        r = run(element(own), [own, own, 8, 9])
        check(r.hit.element?.pid == 8 && r.asked == [8], "hit test: an own panel gives the app below it")
        r = run(element(own), [own])
        check(r.hit.element == nil && r.hit.error == .noValue && r.asked.isEmpty, "hit test: never an own panel")
        r = run((nil, .noValue), [own, 8])
        check(r.hit.element?.pid == 8, "hit test: a miss asks the app below the panels")
        for system in [(nil, .noValue), (nil, .failure), element(own)] as [AXService.HitReads.Answer] {
            r = run(system, [9, own, 8])
            check(r.hit.element == nil && r.asked.isEmpty, "hit test: a window above the panels makes the answer not known")
        }
        r = run((nil, .cannotComplete), [own, 8])
        check(r.hit.element == nil && r.hit.error == .cannotComplete && r.asked.isEmpty,
              "hit test: no second read after a read with no answer")
        r = run((nil, .noValue), [8])
        check(r.hit.element == nil && r.asked.isEmpty, "hit test: a miss with no panel stays a miss")

        let start = ProcessInfo.processInfo.systemUptime
        let late: Int? = AXService.bounded(0.05) {
            Thread.sleep(forTimeInterval: 1)
            return 1
        }
        check(late == nil && ProcessInfo.processInfo.systemUptime - start < 0.8,
              "hit test: a read with no answer ends at its limit")
        check(AXService.bounded(5) { 8 } == 8, "hit test: a read in time gives its answer")
        var reads = 0
        check(AXService.bounded(0) { reads += 1 } == nil && reads == 0, "hit test: no read when no time is left")
    }

    private static func belowPanelChecks() {
        let all = CGRect(x: 0, y: 0, width: 1000, height: 800), corner = CGRect(x: 0, y: 0, width: 100, height: 100)
        func below(_ windows: [TargetsService.CGInfo], _ x: CGFloat = 50) -> pid_t? {
            AXService.pidBelowPanels(at: CGPoint(x: x, y: 50), own: 7, windows: windows)
        }
        check(below([window(7, all), window(7, corner), window(8, all)]) == 8, "the app below the cursor and the pill")
        check(below([window(9, all), window(7, all), window(8, all)]) == nil,
              "a window above the panels gets the click, so the app below them is not the answer")
        check(below([window(9, all, alpha: 0), window(9, corner), window(7, all), window(8, all)], 500) == 8
              && below([window(7, all), window(9, all, alpha: 0), window(9, corner), window(8, all)], 500) == 8,
              "a clear window or a window at a different place does not count")
        check(below([window(9, all), window(8, all)]) == nil && below([window(7, corner), window(8, all)], 500) == nil,
              "no panel at the point keeps the normal answer")
        check(below([window(7, all)]) == nil, "nothing below the panel gives no app")
    }

    /// The states that the cursor shows for some events, each one time. It uses the
    /// timers of the machine, as `AgentCursor.refresh` does.
    static func cursorStates(_ events: [(TimeInterval, CursorEvent)]) -> [CursorState] {
        var machine = CursorStateMachine()
        var out: [CursorState] = []
        var now = -TimeInterval.infinity
        func note() {
            let state = machine.state(now: now)
            if state != out.last ?? .hidden { out.append(state) }
        }
        for (time, event) in events {
            while let next = machine.nextChange(now: now), next < time {
                now = next
                note()
            }
            now = time
            _ = machine.apply(event, now: now)
            note()
        }
        while let next = machine.nextChange(now: now) {
            now = next
            note()
        }
        return out
    }

    /// The state at `time`, after the events that came before it.
    static func cursorState(_ events: [(TimeInterval, CursorEvent)], at time: TimeInterval) -> CursorState {
        var machine = CursorStateMachine()
        for (at, event) in events where at <= time { _ = machine.apply(event, now: at) }
        return machine.state(now: time)
    }

    /// The label is true, also in a wait, between two calls and after a delay.
    private static func cursorStayChecks() {
        let p = CGPoint(x: 5, y: 5)
        let key: [(TimeInterval, CursorEvent)] = [(9.9, .begin(.pressingKeys, at: nil)), (10, .end)]
        let read: [(TimeInterval, CursorEvent)] = [(11, .begin(.working, at: nil)), (21, .end)]
        check([11, 16.5, 20.9, 21, 26.9].allSatisfy { cursorState(key + read, at: $0) == .working }
              && cursorState(key + read, at: 27.1) == .hidden, "a long read after an action keeps working")
        check(cursorStates(read).isEmpty && cursorStates(key + [(17, .begin(.working, at: nil)), (30, .end)])
              == [.pressingKeys, .working, .hidden], "a read shows no hidden cursor")
        check(cursorStates(key + [(14.9, .begin(.clicking, at: p)), (15, .end)])
              == [.pressingKeys, .working, .clicking, .working, .hidden], "the cursor stays between two calls")

        var m = CursorStateMachine()
        check(m.apply(.did(.clicking, at: p, started: 10, finished: 10), now: 10.1)
              && m.apply(.did(.clicking, at: .zero, started: 10.05, finished: 10.05), now: 10.11), "a fast second press is not old after a delay")
        check(!m.apply(.did(.clicking, at: p, started: 10.02, finished: 10.02), now: 10.12), "a press before the last one is old")
        m = CursorStateMachine()
        _ = m.apply(.begin(.moving, at: p), sent: 10, now: 10.2)
        check(m.apply(.did(.clicking, at: p, started: 10.05, finished: 10.05), now: 10.21), "a press after a delayed action is not old")
        _ = m.apply(.stopped(.yieldedToHuman(nil)), sent: 10.3, now: 10.5)
        check(!m.apply(.did(.clicking, at: p, started: 10.25, finished: 10.4), now: 10.51),
              "a press that started before the stop is old, also when it ended after it")
        check(m.apply(.did(.clicking, at: p, started: 10.35, finished: 10.4), now: 10.52),
              "a press that started after the stop is not old")
        m = CursorStateMachine()
        check(m.apply(.did(.clicking, at: p, started: 10, finished: 10), now: 10.8) && m.state(now: 10.8) == .working,
              "a press of long ago has no clicking label")
        m = CursorStateMachine()
        _ = m.apply(.begin(.working, at: nil), now: 10.02)
        _ = m.apply(.did(.clicking, at: p, started: 10.01, finished: 10.01), now: 10.03)
        check(m.state(now: 40) == .working, "a press that comes in the next long read stays working")
        m = CursorStateMachine()
        _ = m.apply(.begin(.scrolling(.down), at: p), now: 10)
        _ = m.apply(.end, now: 10.01)
        _ = m.apply(.stopped(.yieldedToHuman(nil)), now: 10.05)
        check(m.state(now: 10.05) == .hidden, "an act of the user hides each label at once")
    }

    /// The user acts while the app still handles a press or a new value, and then the
    /// call gives ok. It uses the real `around`, with its clock.
    private static func cursorTakeoverChecks() {
        func uptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }
        for (action, name) in [("AXPress", "perform"), ("AXConfirm", "perform with no label"), (nil, "setValue")] as [(String?, String)] {
            let state = InputRequest.cursorState(axAction: action)
            func run(_ work: () -> Void) -> (TimeInterval, CursorEvent)? {
                var late: (TimeInterval, CursorEvent)?
                let came = DispatchSemaphore(value: 0)
                _ = AgentCursor.around(state, frame: { CGRect(x: 0, y: 0, width: 10, height: 10) }, send: {
                    late = (uptime(), $0)
                    came.signal()
                }, work: { work(); return true }, worked: { $0 })
                return came.wait(timeout: .now() + 5) == .success ? late : nil
            }
            var events: [(TimeInterval, CursorEvent)] = [(uptime(), .begin(.working, at: nil))]
            let blocked = run {
                Thread.sleep(forTimeInterval: 0.002)
                InputEffects.userActed(cursor: { events.append((uptime(), $0)) }, status: { _ in })
                Thread.sleep(forTimeInterval: 0.002)
            }
            guard let blocked else {
                check(false, "\(name): the event of the action comes")
                continue
            }
            let end = (blocked.0, CursorEvent.end)
            check(cursorStates(events + [blocked, end]).isEmpty && cursorStates(events + [end, blocked]).isEmpty,
                  "\(name): ok after an act of the user does not bring the cursor back")
            let next = run {}
            check(next.map { !cursorStates(events + [end, blocked, $0]).isEmpty } == true,
                  "\(name): the next action shows the cursor again")
        }
    }

    private static func cursorStateChecks() {
        cursorStayChecks()
        cursorTakeoverChecks()
        let p = CGPoint(x: 5, y: 5)
        let requests: [(InputRequest, CursorState, CursorState, CursorState)] = [
            // The state with no button, with a button down, and after a drag move.
            (.move(p), .moving, .dragging, .dragging),
            (.click(at: p, button: .left, clicks: 1), .clicking, .clicking, .clicking),
            (.click(at: p, button: .left, clicks: 2), .clicking, .clicking, .clicking),
            (.click(at: p, button: .right, clicks: 1), .clicking, .clicking, .clicking),
            (.down(at: p, button: .left), .clicking, .clicking, .clicking),
            (.up(at: p), .clicking, .clicking, .dragging),
            (.drag(from: p, to: .zero, button: .left, steps: 5), .dragging, .dragging, .dragging),
            (.scroll(dy: 1, dx: 0, at: p), .scrolling(.up), .scrolling(.up), .scrolling(.up)),
            (.scroll(dy: -1, dx: 0, at: nil), .scrolling(.down), .scrolling(.down), .scrolling(.down)),
            (.scroll(dy: 0, dx: 1, at: p), .scrolling(.other), .scrolling(.other), .scrolling(.other)),
            (.type("abc"), .typing, .typing, .typing),
            (.key(code: 0, flags: [], holdMs: 0), .pressingKeys, .pressingKeys, .pressingKeys),
            (.activate, .working, .working, .working),
            (.setValue(el: "e1", value: "abc"), .working, .working, .working),
            (.perform(el: "e1", action: "AXPress"), .working, .working, .working),
        ]
        for (request, free, pressed, dragged) in requests {
            check(request.cursorState(.none) == free && request.cursorState(.pressed) == pressed
                  && request.cursorState(.dragged) == dragged, "cursor state of \(request)")
        }
        check(InputRequest.cursorState(axAction: "AXPress") == .clicking
              && InputRequest.cursorState(axAction: "AXShowMenu") == .clicking, "cursor state of an element press")
        for action in ["AXConfirm", "AXRaise", nil] {
            check(InputRequest.cursorState(axAction: action) == .working, "\(action ?? "setValue") is no move")
        }
        check(CursorState.typing.label == "typing..." && CursorState.pressingKeys.label == "pressing keys...",
              "cursor labels have no typed text and no key name")

        func begin(_ s: CursorState) -> CursorEvent { .begin(s, at: p) }
        check(cursorStates([(10, begin(.clicking)), (10.09, .end), (10.1, begin(.typing)), (10.2, .end),
                            (10.21, begin(.pressingKeys)), (10.23, .end)])
              == [.clicking, .typing, .pressingKeys, .working, .hidden], "cursor states of a fast batch")

        let down = begin(.scrolling(.down))
        check(cursorStates([(10, down), (10.01, .end), (10.4, .begin(.working, at: nil)), (10.5, down), (10.51, .end),
                            (11, down), (11.01, .end)]) == [.scrolling(.down), .working, .hidden],
              "scroll steps that follow each other are one scrolling state")
        check(cursorStates([(10, down), (10.01, .end), (10.1, begin(.clicking)), (10.11, .end)])
              == [.scrolling(.down), .clicking, .working, .hidden], "a click replaces a scrolling label at once")
        check(cursorStates([(10, down), (10.01, .end), (10.4, .stopped(.yieldedToHuman(nil)))]) == [.scrolling(.down), .hidden],
              "a stop ends the longer scrolling label")

        var m = CursorStateMachine()
        check(m.state(now: 0) == .hidden && m.nextChange(now: 0) == nil, "the cursor starts hidden")
        check(!m.apply(.begin(.working, at: nil), now: 1) && m.state(now: 1) == .hidden, "working shows no hidden cursor")
        _ = m.apply(.end, now: 1.1)
        check(m.state(now: 1.1) == .hidden, "the end of a hidden request shows nothing")

        _ = m.apply(begin(.clicking), now: 10)
        _ = m.apply(.end, now: 10.01)
        check(m.state(now: 10.2) == .clicking && m.state(now: 10.25) == .working, "a short label stays for its minimum time")
        check(m.nextChange(now: 10.01) == 10.25 && m.nextChange(now: 10.25) == 10.01 + CursorStateMachine.workingTime, "the times of the next changes")
        check(m.state(now: 16) == .working && m.state(now: 16.01) == .hidden, "working ends")

        _ = m.apply(begin(.typing), now: 20)
        check(m.state(now: 29) == .typing && m.nextChange(now: 29) == nil, "a long text stays typing")
        _ = m.apply(.end, now: 30)
        check(m.state(now: 30) == .working, "typing ends at once after a long text")
        _ = m.apply(.begin(.working, at: nil), now: 31)
        check(m.state(now: 50) == .working && m.nextChange(now: 50) == nil, "a long read of a batch keeps working")
        _ = m.apply(.stopped(.yieldedToHuman(nil)), now: 51)
        check(m.state(now: 51) == .hidden, "a stop hides the cursor")

        check(!m.apply(.did(.clicking, at: p, started: 50.9, finished: 50.9), now: 51.1), "an old press does not come back after a stop")
        check(m.apply(.did(.clicking, at: p, started: 51.1, finished: 51.2), now: 51.3) && m.state(now: 51.4) == .clicking
              && m.state(now: 51.6) == .working, "a press on an element shows clicking, then working")
    }

    private static func cursorHoldChecks() {
        let button = HeldButton { _ in { _ in } }
        check(button.hold(of: "a") == .none, "no hold at the start")
        _ = button.press(owner: "a", button: .left, at: .zero) { true }
        check(button.hold(of: "a") == .pressed && button.hold(of: "b") == .none, "a hold is only of its owner")
        _ = button.move(owner: "a", to: CGPoint(x: 9, y: 9)) { _ in }
        check(button.hold(of: "a") == .dragged, "a move of a held button is a drag")
        button.release(owner: "a")
        check(button.hold(of: "a") == .none, "no hold after the release")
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
        let end = CGPoint(x: 100, y: 0)
        check(AgentClick.nearest(to: CGPoint(x: 40, y: 30), from: .zero, to: end) == CGPoint(x: 40, y: 0)
              && AgentClick.nearest(to: CGPoint(x: 140, y: 0), from: .zero, to: end) == end
              && AgentClick.nearest(to: end, from: .zero, to: .zero) == .zero, "the nearest point of a drag")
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

        for (result, name) in [(AXError.cannotComplete, "cannotComplete"), (.invalidUIElement, "invalidUIElement")] {
            rig = ClickRig()
            rig.pressResult = result
            out = rig.run(click)
            check(out?.via == "ax" && out?.warning != nil && rig.log == ["press"] && rig.pointer == ClickRig.user,
                  "a press that gives \(name) has a warning and no mouse event")
        }

        rig = ClickRig()
        rig.elementTime = 1.9
        check(rig.run(click)?.via == "ax", "a slow app that answers in time gets the click")
        rig = ClickRig()
        rig.elementTime = 60
        out = rig.run(click)
        check(out == InputService.Outcome(failure: .pointNoAnswer) && rig.log.isEmpty && rig.now < 103,
              "an app that does not answer gets no press and no mouse event")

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

        // The drag is complete, so the pointer was at its end.
        rig = ClickRig()
        rig.onWait = { rig.pointer = CGPoint(x: 395, y: 395) }
        _ = rig.run(others[2].0)
        check(rig.log == ["post"], "no restore when the user moved back along the line of a complete drag")

        rig = ClickRig()
        rig.onPost = { rig.human(.click) }
        _ = rig.run(others[0].0)
        check(!rig.log.contains("warp"), "no restore when the user clicked")

        rig = ClickRig()
        rig.onPost = { rig.secure = true }
        out = rig.run(others[0].0)
        check(rig.log == ["post", "warp"] && rig.pointer == ClickRig.user, "restore after a stop that is not the user")

        rig = ClickRig()
        rig.completed = 0
        rig.onPost = {
            rig.pointer = CGPoint(x: 200, y: 200)
            rig.secure = true
        }
        out = rig.run(others[2].0)
        check(out?.via == nil && rig.log == ["post", "warp"] && rig.pointer == ClickRig.user,
              "restore after a stop in the middle of a drag")

        rig = ClickRig()
        rig.onPost = { rig.mainBusy = true }
        _ = rig.run(others[0].0)
        check(rig.log == ["post"], "no restore when the helper cannot see the user")

        rig = ClickRig()
        rig.completed = 0
        rig.onPost = {
            rig.pointer = CGPoint(x: 200, y: 200)
            rig.human(.click)
        }
        _ = rig.run(others[2].0)
        check(rig.log == ["post"], "no restore after a drag that the user stopped")

        // The checkpoint gives a different stop first, but the user has the pointer.
        for (name, stop) in [("secure input", { rig.secure = true }), ("a client that is gone", { rig.gone = true })] {
            for act in ["no act", "an act before", "an act after"] {
                rig = ClickRig()
                rig.completed = 0
                rig.onPost = {
                    rig.pointer = CGPoint(x: 200, y: 200)
                    if act == "an act before" { rig.human(.move) }
                    stop()
                }
                rig.onWait = { if act == "an act after" { rig.human(.move) } }
                _ = rig.run(others[2].0)
                check(rig.log == (act == "no act" ? ["post", "warp"] : ["post"]), "the pointer after \(name) with \(act)")
            }
        }

        rig = ClickRig()
        out = rig.run(.move(ClickRig.target))
        check(out?.via == nil && rig.pointer == ClickRig.target, "a move keeps the pointer at its point")
    }
}
