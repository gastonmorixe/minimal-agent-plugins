import CoreGraphics
import Foundation

// Offline checks of `mouse` `op:"path"`. The real plan and the real
// `InputService.stroke` run with a fake button and a fake clock: no event is
// posted, and no window is read.

extension SelfTest {
    /// Three strokes of 3 points each.
    private static let three: [[Double]] = [[10, 10, 20, 20, 30, 10], [40, 40, 50, 50, 60, 40], [70, 70, 80, 80, 90, 70]]

    private static func path(_ strokes: Any = three, _ more: [String: Any] = [:]) -> [String: Any] {
        ["op": "path", "windowId": 7, "strokes": strokes].merging(more) { _, b in b }
    }

    /// One stroke of `count` points.
    private static func line(_ count: Int) -> [Double] {
        (0..<count).flatMap { i -> [Double] in [Double(i) * 10 + 10, 50] }
    }

    /// Each stroke has one down, and the button is up at the end.
    private static func buttonIsUp(_ rig: RouteRig) -> Bool {
        rig.mouse.filter { $0.kind == "down" }.count == rig.ups && !rig.held.isHeld()
            && (rig.mouse.isEmpty || rig.mouse.last?.kind == "up")
    }

    static func pathChecks() {
        badPathChecks()
        fullPathChecks()
        pathStopChecks()
        pathWindowChecks()
        pathFieldChecks()
        pathTimeChecks()
        pathCursorChecks()
        pathPointerChecks()
        pathReadTimeChecks()
        pathPauseChecks()
    }

    private static func badPathChecks() {
        let line: [Double] = [1, 1, 2, 2]
        let bad: [([String: Any], String)] = [
            (["op": "path", "strokes": [line]], "requires windowId or pid"),
            (["op": "path", "bundleId": "a.b", "strokes": [line]], "requires windowId or pid"),
            (["op": "path", "windowId": 7], "requires strokes"),
            (path([[Double]]()), "requires strokes"),
            (path("1,2"), "requires strokes"),
            (path([line, 5] as [Any]), "stroke 1 must be a flat list"),
            (path([line, [1, "2", 3, 4] as [Any]] as [Any]), "stroke 1 has a value"),
            (path([line, [1, true, 3, 4] as [Any]] as [Any]), "stroke 1 has a value"),
            (path([line, [1, 2, Double.infinity, 4]]), "stroke 1 has a value"),
            (path([line, line, [1, 2, 3]]), "stroke 2 has a point with no y"),
            (path([line, [1, 2]]), "stroke 1 needs 2 points"),
            (path([line, [1, 1, 5000, 1]]), "stroke 1, point 1 must be on-screen"),
            (path(Array(repeating: line, count: PathPlan.maxStrokes + 1)), "strokes maximum"),
            (path([line], ["given": 1]), "given must have"),
            (path([line], ["given": [[0, 1], [0, 1]]]), "given must have"),
            (path([line, line], ["given": [[0, 1], [0, 2]]]), "given must have"),
            (path([line], ["given": [[-1]]]), "given must have"),
            (path([line], ["given": [[0.5]]]), "given must have"),
            (path([line], ["given": [[true]]]), "given must have"),
        ]
        for (body, text) in bad {
            let rig = RouteRig()
            let r = rig.send("mouse", body)
            check(r.status == 400 && (r.body["error"] as? String)?.contains(text) == true && rig.log.isEmpty && rig.mouse.isEmpty,
                  "path: bad input is 400 with no tap: \(text)")
        }
    }

    private static func fullPathChecks() {
        for target in ["windowId", "pid"] {
            let rig = RouteRig()
            let r = rig.send("mouse", ["op": "path", target: 7, "strokes": three])
            check(r.status == 200 && r.body["ok"] as? Bool == true && r.body["completed"] as? Int == 3
                  && r.body["total"] as? Int == 3 && r.body["warning"] == nil, "path: a full plan with \(target)")
            check(rig.mouse.map(\.kind) == Array(repeating: ["down", "move", "move", "up"], count: 3).flatMap { $0 }
                  && buttonIsUp(rig), "path: each stroke is a down, its moves and an up")
            let want = three.flatMap { s in [0, 2, 4, 4].map { CGPoint(x: s[$0], y: s[$0 + 1]) } }
            check(rig.mouse.map(\.at) == want, "path: the points are not changed")
            check(rig.log == ["tap", "activate", "point", "point", "point"] && rig.fieldReads == 3,
                  "path: the target check and the password check run for each stroke")
        }
        // One request is one entry of the rate gate, as a `drag` or a `type`.
        let rig = RouteRig()
        var gates = 0
        rig.effects.gate = { _ in
            gates += 1
            return nil
        }
        _ = rig.send("mouse", path())
        check(gates == 1, "path: one request passes the rate gate one time")
        // In a batch, the next step can use the session.
        let batch = RouteRig()
        let id = batch.open()
        check(batch.send("mouse", path(three, ["inputSession": id])).status == 200
              && batch.send("mouse", ["op": "click", "x": 1, "y": 1, "inputSession": id]).status == 200,
              "path: a step of a batch keeps the session open")
        // A press moves the focus, so the next text waits.
        check(batch.store.focusMoves.age() < 1, "path: it counts as a focus move")
    }

    private static func pathStopChecks() {
        // Each place in stroke 1: after its down, its first move and its last move.
        for events in [5, 6, 7] {
            for (name, code) in [("human", "yielded_to_human"), ("secure input", "secure_input"),
                                 ("client", "client_gone"), ("shutdown", "human_detector_unavailable")] {
                // After the last move, only the up comes, and an up needs no permit.
                let afterLast = events == 7
                let rig = RouteRig()
                var gone = false
                rig.onMouse = { [unowned rig] in
                    guard rig.mouse.count == events else { return }
                    switch name {
                    case "human": rig.tap?.onHuman(.move)
                    case "secure input": rig.secure = true
                    case "client": gone = true
                    default: rig.store.shutDown()
                    }
                }
                let r = rig.send("mouse", path(), gone: { gone })
                // A shutdown releases the button itself, at the last point.
                let full = afterLast
                check(r.body["code"] as? String == code && r.body["completed"] as? Int == (full ? 2 : 1)
                      && r.body["total"] as? Int == 3 && (r.body["partial"] as? Bool == true) == !full,
                      "path: \(name) after event \(events) stops with the count: \(r.body)")
                check(rig.mouse.count == events + 1 && buttonIsUp(rig), "path: \(name) after event \(events) leaves the button up")
            }
        }
        // The timer after an act of the user releases the button before the up.
        for (events, done) in [(5, 1), (6, 1), (7, 2)] {
            let rig = RouteRig()
            rig.onMouse = { [unowned rig] in
                guard rig.mouse.count == events else { return }
                rig.timers = []
                rig.tap?.onHuman(.move)
                rig.timers.forEach { $0() }
            }
            let r = rig.send("mouse", path())
            let end = CGPoint(x: three[1][4], y: three[1][5])
            check(r.body["code"] as? String == "yielded_to_human" && r.body["completed"] as? Int == done
                  && (r.body["partial"] as? Bool == true) == (done == 1) && rig.mouse.count == events + 1 && buttonIsUp(rig)
                  && (rig.mouse.last?.at == end) == (done == 2),
                  "path: a stroke counts only when its last point was posted, release after event \(events): \(r.body)")
        }
        // The session of a batch ends with the stop.
        let batch = RouteRig()
        let id = batch.open()
        batch.onMouse = { [unowned batch] in if batch.mouse.count == 6 { batch.tap?.onHuman(.click) } }
        check(batch.send("mouse", path(three, ["inputSession": id])).status == 409 && buttonIsUp(batch)
              && batch.send("mouse", path(three, ["inputSession": id])).body["code"] as? String == "session_expired",
              "path: a stop ends the session of the batch")
        // macOS makes no move event.
        let broken = RouteRig()
        broken.onMouse = { [unowned broken] in broken.moveFails = broken.mouse.count == 5 }
        let r = broken.send("mouse", path())
        check(r.status == 500 && r.body["completed"] as? Int == 1 && r.body["partial"] as? Bool == true && buttonIsUp(broken),
              "path: no event is an error, with the button up")
        // In a batch, the end of the call does not release the button: `stroke` must do it.
        let step = RouteRig()
        let stepId = step.open()
        step.onMouse = { [unowned step] in step.moveFails = step.mouse.count == 5 }
        let b = step.send("mouse", path(three, ["inputSession": stepId]))
        check(b.status == 500 && !step.held.isHeld() && buttonIsUp(step), "path: no event in a batch leaves the button up")
        check(step.send("mouse", ["op": "move", "x": 1, "y": 1, "inputSession": stepId]).status == 200,
              "path: the batch is still open after no event")
        // The kill switch comes between two strokes.
        let killed = RouteRig()
        killed.onMouse = { [unowned killed] in killed.killed = true }
        let k = killed.send("mouse", path())
        check(k.status == 429 && k.body["completed"] as? Int == 1 && buttonIsUp(killed), "path: the kill switch stops the next stroke")
        // The user was active in the wait.
        let stale = RouteRig()
        stale.onSleep = { [unowned stale] in if stale.now < 100.5 { stale.tap?.onHuman(.click) } }
        check(stale.send("mouse", path()).status == 409 && stale.mouse.isEmpty, "path: nothing is drawn after a focus change")
    }

    private static func pathWindowChecks() {
        let changes: [(String, String, (RouteRig) -> Void)] = [
            ("moved", "window_changed", { $0.windowFrame = { CGRect(x: 5, y: 0, width: 900, height: 700) } }),
            ("changed its size", "window_changed", { $0.windowFrame = { CGRect(x: 0, y: 0, width: 900, height: 600) } }),
            ("closed", "window_changed", { $0.windowFrame = { nil } }),
            ("came to the front", "window_changed", { $0.front = { 501 } }),
            ("came to the front", "window_changed", { $0.front = { nil } }),
            ("not in the target window", "point_not_in_window", { $0.pointRefused = true }),
        ]
        for (text, code, change) in changes {
            let rig = RouteRig()
            rig.onMouse = { [unowned rig] in if rig.mouse.count == 6 { change(rig) } }
            let r = rig.send("mouse", path())
            let error = r.body["error"] as? String ?? ""
            check(r.status == 409 && r.body["code"] as? String == code && r.body["completed"] as? Int == 2
                  && r.body["total"] as? Int == 3 && error.contains(text) && error.contains("from index 2")
                  && rig.ups == 2 && buttonIsUp(rig), "path: a window that \(text) stops the next stroke: \(error)")
        }
        // Also in the middle of a long stroke, at the next check.
        for (text, change) in [("moved", { $0.windowFrame = { CGRect(x: 5, y: 0, width: 900, height: 700) } }),
                               ("closed", { $0.windowFrame = { nil } }), ("came to the front", { $0.front = { 501 } }),
                               ("kill switch", { $0.killed = true })] as [(String, (RouteRig) -> Void)] {
            let rig = RouteRig()
            rig.onMouse = { [unowned rig] in if rig.mouse.count == 10 { change(rig) } }
            let r = rig.send("mouse", path([line(80)]))
            let error = r.body["error"] as? String ?? ""
            check(r.status == (text == "kill switch" ? 429 : 409) && r.body["completed"] as? Int == 0
                  && r.body["partial"] as? Bool == true && error.contains(text == "kill switch" ? "killed" : text) && error.contains("a part of stroke 0 is drawn")
                  && rig.mouse.count == InputService.strokeCheckInterval + 2 && buttonIsUp(rig),
                  "path: a long stroke stops when the window \(text): \(rig.mouse.count) events, \(error)")
        }
        // The same in a batch: `stroke` releases the button, not the end of the call.
        let step = RouteRig()
        let id = step.open()
        step.onMouse = { [unowned step] in if step.mouse.count == 10 { step.windowFrame = { nil } } }
        let changed = step.send("mouse", path([line(80)], ["inputSession": id]))
        check(changed.body["code"] as? String == "window_changed" && !step.held.isHeld() && buttonIsUp(step),
              "path: a window change in a batch leaves the button up")
        check(step.send("mouse", ["op": "move", "x": 1, "y": 1, "inputSession": id]).status == 200,
              "path: the batch is still open after a window change")
        // The app hangs in a long stroke: the button does not stay down for the full read.
        let hung = RouteRig()
        var hungAt: TimeInterval = 0
        hung.onMouse = { [unowned hung] in
            guard hung.mouse.count == 10 else { return }
            hung.frameReadTime = 4
            hungAt = hung.now
        }
        let h4 = hung.send("mouse", path([three[0], line(80)]))
        check(h4.status == 409 && h4.body["code"] as? String == "window_changed" && h4.body["completed"] as? Int == 1
              && h4.body["partial"] as? Bool == true && hung.now - hungAt < 1 && buttonIsUp(hung),
              "path: an app that hangs in a long stroke ends it: \(hung.now - hungAt) s, \(h4.body)")
        // The user moved the window: the user is the cause.
        let human = RouteRig()
        var reads = 0
        human.windowFrame = { [unowned human] in
            reads += 1
            if reads == 3 { human.tap?.onHuman(.click) }
            return reads < 3 ? CGRect(x: 0, y: 0, width: 900, height: 700) : nil
        }
        let h = human.send("mouse", path())
        check(h.body["code"] as? String == "yielded_to_human" && h.body["completed"] as? Int == 1 && buttonIsUp(human),
              "path: a user who moves the window is the cause of the stop")
        // After the last stroke there is no next check, so the result has a warning.
        let last = RouteRig()
        last.onMouse = { [unowned last] in if last.mouse.count == 11 { last.windowFrame = { nil } } }
        let l = last.send("mouse", path())
        check(l.status == 200 && l.body["completed"] as? Int == 3 && l.body["warning"] != nil,
              "path: a window that changes in the last stroke gives a warning")

        // Before the first press.
        for (i, p, strokes) in [(0, 0, [[950, 10, 20, 20]]), (2, 1, [three[0], three[1], [10, 10, 20, 750]])]
            as [(Int, Int, [[Double]])] {
            let rig = RouteRig()
            let r = rig.send("mouse", path(strokes))
            check(r.status == 409 && r.body["code"] as? String == "point_not_in_window" && r.body["completed"] as? Int == 0
                  && (r.body["error"] as? String)?.contains("stroke \(i), point \(p) is outside the target window") == true
                  && rig.mouse.isEmpty, "path: a point outside the window is refused before the first stroke")
        }
        let gone = RouteRig()
        gone.windowFrame = { nil }
        check(gone.send("mouse", path()).body["code"] as? String == "window_not_found" && gone.mouse.isEmpty,
              "path: a window that cannot be read is refused")
        let back = RouteRig()
        back.outcome = .notFrontmost
        check(back.send("mouse", path()).body["code"] as? String == "not_frontmost" && back.mouse.isEmpty,
              "path: a failed activate draws nothing")
    }

    private static func pathFieldChecks() {
        for verdict: SecureField.Verdict in [.secure, .insideSecure] {
            for i in 0..<3 {
                let rig = RouteRig()
                rig.fieldAt = { $0 == CGPoint(x: three[i][0], y: three[i][1]) ? verdict : .plain }
                let r = rig.send("mouse", path())
                check(r.status == 409 && r.body["code"] as? String == "secure_field" && r.body["completed"] as? Int == i
                      && rig.ups == i && buttonIsUp(rig), "path: no press on a password field at stroke \(i): \(verdict)")
            }
        }
        for verdict: SecureField.Verdict? in [nil, .unreadable] {
            let rig = RouteRig()
            rig.fieldAt = { _ in verdict }
            check(rig.send("mouse", path()).status == 200, "path: an element that cannot be read is permitted, as for a drag")
        }
        // An earlier click on a password field still blocks the keys.
        let rig = RouteRig()
        rig.fieldAt = { $0 == CGPoint(x: 5, y: 5) ? .secure : .plain }
        _ = rig.send("mouse", ["op": "click", "x": 5, "y": 5])
        _ = rig.send("mouse", path())
        check(rig.send("type", ["text": "ab"]).body["code"] as? String == "secure_field" && rig.typedText.isEmpty,
              "path: it does not end the block after a click on a password field")
    }

    /// `path` with the drawn cursor and the status icon.
    private static func pathCursorChecks() {
        let ends = [CGPoint(x: 30, y: 10), CGPoint(x: 60, y: 40), CGPoint(x: 90, y: 70)]
        var rig = RouteRig()
        check(rig.send("mouse", path()).status == 200
              && rig.cursor.map(\.1) == [.begin(.moving, at: CGPoint(x: 10, y: 10))] + ends.map { .begin(.drawing, at: $0) } + [.end],
              "path: the cursor goes to the end of each stroke and shows that the agent draws")
        check(statusStates(rig.status) == [.engaged, .ready, .hidden], "path: the icon shows on during the drawing")
        check(CursorState.drawing.label == "drawing..." && CursorState.labels.contains("drawing..."), "path: the cursor has its label")

        // The user acts in stroke 1: paused, and no "on" after it.
        for events in [4, 5, 6, 7] {
            rig = RouteRig()
            rig.onMouse = { [unowned rig] in if rig.mouse.count == events { rig.tap?.onHuman(.scroll) } }
            let r = rig.send("mouse", path())
            guard events != 4 else {
                check(r.status == 200, "path: event 4 is an up, which runs no hook")
                continue
            }
            check(r.body["code"] as? String == "yielded_to_human" && r.body["userInput"] as? String == "scroll"
                  && (r.body["error"] as? String)?.contains("Last input of the user: scroll") == true,
                  "path: the stop after event \(events) names the input of the user")
            check(rig.cursor.last?.1 == .stopped(.yieldedToHuman(.scroll))
                  && statusStates(rig.status) == [.engaged, .paused, .ready, .hidden]
                  && cursorState(rig.cursor, at: rig.now) == .hidden, "path: a stop after event \(events) shows paused")
        }
        // The user acts in the checks of stroke 1.
        rig = RouteRig()
        rig.onFieldRead = { [unowned rig] in if rig.fieldReads == 2 { rig.tap?.onHuman(.click) } }
        _ = rig.send("mouse", path())
        check(rig.ups == 1 && rig.cursor.filter { $0.1 == .begin(.drawing, at: ends[1]) }.isEmpty
              && statusStates(rig.status) == [.engaged, .paused, .ready, .hidden], "path: an act in the checks gives no flash of on")

        // A refused stroke shows no drawing.
        rig = RouteRig()
        rig.fieldAt = { _ in .secure }
        check(rig.send("mouse", path()).body["code"] as? String == "secure_field" && rig.mouse.isEmpty
              && rig.cursor.map(\.1) == [.begin(.moving, at: CGPoint(x: 10, y: 10)), .end],
              "path: a stroke on a password field shows no drawing")
    }

    /// The pointer of the user comes back one time, as with a `drag`.
    private static func pathPointerChecks() {
        let home = CGPoint(x: 500, y: 500)
        /// - act: runs after mouse event `at`.
        func draw(_ at: Int = 0, _ act: @escaping (RouteRig) -> Void = { _ in }) -> (warps: [CGPoint], rig: RouteRig, body: [String: Any]) {
            let rig = RouteRig()
            var warps: [CGPoint] = []
            var user: CGPoint?
            let effects = ClickEffects(
                element: { _, _ in nil }, facts: { _ in ClickFacts() }, press: { _ in .success }, focus: { _ in false },
                pointer: { [unowned rig] in user ?? rig.mouse.last { $0.kind != "up" }?.at ?? home },
                warp: { warps.append($0) }, wait: { _ in }, buttonHeld: { false })
            rig.effects.aroundPath = { AgentClick.aroundPath($0, effects: effects, trail: $1, $2) }
            rig.onMouse = { [unowned rig] in
                guard rig.mouse.count == at else { return }
                act(rig)
                if rig.pointRefused { user = CGPoint(x: 300, y: 300) }
            }
            let r = rig.send("mouse", path())
            return (warps, rig, r.body)
        }
        let full = draw()
        check(full.warps == [home] && full.body["via"] as? String == "pointer", "path: the pointer goes back one time after all strokes")
        let cut = draw(6) { $0.secure = true }
        check(cut.body["code"] as? String == "secure_input" && cut.warps == [home] && buttonIsUp(cut.rig),
              "path: the pointer goes back after a stop in a stroke")
        let changed = draw(6) { $0.windowFrame = { nil } }
        check(changed.body["code"] as? String == "window_changed" && changed.warps == [home],
              "path: the pointer goes back after a refusal between two strokes")
        let human = draw(6) { $0.tap?.onHuman(.move) }
        check(human.body["code"] as? String == "yielded_to_human" && human.warps.isEmpty, "path: the pointer stays with the user")
        let moved = draw(6) { $0.pointRefused = true }
        check(moved.body["completed"] as? Int == 2 && moved.warps.isEmpty, "path: a pointer at a different place stays there")
        let none = RouteRig()
        none.fieldAt = { _ in .secure }
        var warps = 0
        none.effects.aroundPath = {
            AgentClick.aroundPath($0, effects: ClickEffects(
                element: { _, _ in nil }, facts: { _ in ClickFacts() }, press: { _ in .success }, focus: { _ in false },
                pointer: { home }, warp: { _ in warps += 1 }, wait: { _ in }, buttonHeld: { false }), trail: $1, $2)
        }
        _ = none.send("mouse", path())
        check(warps == 0, "path: no stroke, no move of the pointer")
    }

    /// Each stroke has `InputCall.pointTime` for its reads, as one click.
    private static func pathReadTimeChecks() {
        var rig = RouteRig()
        rig.pointReadTime = 0.4
        let r = rig.send("mouse", path())
        check(r.status == 200 && r.body["completed"] as? Int == 3 && rig.pointLimits.count == 6
              && zip(rig.pointLimits, [2, 1.6, 2, 1.6, 2, 1.6]).allSatisfy { abs($0 - $1) < 0.001 },
              "path: the reads of each stroke have their own time: \(rig.pointLimits)")
        rig = RouteRig()
        rig.pointReadTime = 1.2
        let slow = rig.send("mouse", path())
        check(slow.status == 409 && slow.body["code"] as? String == "point_no_answer" && slow.body["completed"] as? Int == 0
              && rig.mouse.isEmpty && (slow.body["error"] as? String)?.contains("nothing was drawn") == true,
              "path: a password check with no answer in time gives no press: \(slow.body)")
    }

    private static func pathTimeChecks() {
        func plain(_ count: Int) -> PathStroke { PathStroke(points: Array(repeating: .zero, count: count)) }
        // 10 ms, 2 moves of 20 + 2 ms, and 8 ms.
        check(abs(PathPlan.strokeTime(plain(3)) - 0.062) < 0.000_1, "path: the planned time of a stroke")
        let long = InputService.strokeCheckInterval + 2
        check(abs(PathPlan.strokeTime(plain(long)) - PathPlan.strokeTime(plain(long - 1)) - 0.032) < 0.000_1,
              "path: the plan has the checks of a long stroke")
        let one = PathPlan.checkTime + PathPlan.strokeTime(plain(3))
        let same = [plain(3), plain(3), plain(3)]
        check(PathPlan.strokesThatFit(same, seconds: 3 * one) == 3
              && PathPlan.strokesThatFit(same, seconds: 3 * one - 0.001) == 2
              && PathPlan.strokesThatFit([plain(3)], seconds: 0) == 0 && PathPlan.strokesThatFit([], seconds: 0) == 0,
              "path: the count of strokes that fit")

        // 1.5 s, minus the margin of 1 s and the quiet wait of 0.4 s.
        let short = RouteRig()
        let r = short.send("mouse", path(), limit: 1.5)
        check(r.status == 400 && r.body["code"] as? String == "path_too_long_for_time" && r.body["fits"] as? Int == 1
              && r.body["completed"] as? Int == 0 && (r.body["error"] as? String)?.contains("only 1 of 3 strokes fit") == true
              && short.mouse.isEmpty, "path: a plan that does not fit draws nothing: \(r.body)")
        // A plan that is longer than each session gets the count, not a display error.
        let tooLong = RouteRig()
        let huge = Array(repeating: Array(repeating: 5.0, count: 400), count: 100)
        let h = tooLong.send("mouse", path(huge))
        check(h.body["code"] as? String == "path_too_long_for_time" && (1..<100).contains(h.body["fits"] as? Int ?? 0)
              && tooLong.mouse.isEmpty, "path: a very long plan gives the count that fits")
        // The checks take longer than planned.
        let slow = RouteRig()
        // Less than `InputCall.pointTime`, which has its own error.
        slow.onFieldRead = { [unowned slow] in slow.now += 1.9 }
        let s = slow.send("mouse", path(), limit: 6)
        check(s.status == 409 && s.body["code"] as? String == "path_too_long_for_time" && s.body["completed"] as? Int == 2
              && buttonIsUp(slow), "path: slow checks stop the plan between two strokes: \(s.body)")

        // The app gets slow in a long stroke: the reply comes before the client stops.
        let slowStroke = RouteRig()
        slowStroke.onMouse = { [unowned slowStroke] in slowStroke.now += 0.2 }
        let from = slowStroke.now
        let t = slowStroke.send("mouse", path([three[0], line(80)]), limit: 6)
        check(t.status == 409 && t.body["code"] as? String == "path_too_long_for_time" && t.body["completed"] as? Int == 1
              && t.body["total"] as? Int == 2 && t.body["partial"] as? Bool == true && buttonIsUp(slowStroke)
              && slowStroke.now - from < 5.5, "path: a slow stroke stops when the time ends: \(slowStroke.now - from) s, \(t.body)")

        // The pauses of 60 strokes of 12 points.
        let sixty = RouteRig()
        let stroke = line(12)
        let id = sixty.open()
        let start = sixty.now
        let done = sixty.send("mouse", path(Array(repeating: stroke, count: 60), ["inputSession": id]))
        let planned = 60 * (PathPlan.checkTime + PathPlan.strokeTime(plain(12)))
        check(done.body["completed"] as? Int == 60 && abs(sixty.now - start - 14.28) < 0.001 && abs(planned - 17.4) < 0.001,
              "path: 60 strokes of 12 points: \(sixty.now - start) s of pauses, \(planned) s planned")
    }

    /// No given point is lost: the next event comes more than one frame of 60 Hz later.
    private static func pathPauseChecks() {
        let frame = 1.0 / 60
        /// Draw, and give the time from each event to the next one of its stroke, in ms.
        func gaps(_ body: [String: Any]) -> (gaps: [Int], pauses: TimeInterval, status: Int) {
            let rig = RouteRig()
            var times: [TimeInterval] = []
            rig.onMouse = { [unowned rig] in times.append(rig.now) }
            // The up of a stroke has no hook, so read the clock at the release.
            let up = rig.strokeOut.up
            rig.strokeOut.up = { [unowned rig] p, call in
                times.append(rig.now)
                return up(p, call)
            }
            let id = rig.open()
            let start = rig.now
            let r = rig.send("mouse", body.merging(["inputSession": id]) { a, _ in a })
            return (zip(times.dropFirst(), times).map { Int((($0 - $1) * 1000).rounded()) }, rig.now - start, r.status)
        }
        // A down, 3 moves and an up.
        let all = gaps(path([line(4)]))
        check(all.status == 200 && all.gaps == [10, 20, 20, 20] && all.gaps.dropFirst().allSatisfy { Double($0) / 1000 > frame },
              "path: each given point has more than one frame: \(all.gaps)")
        // The points 1, 2 and 4 come from the curve.
        let curve = gaps(path([line(7)], ["given": [[0, 3, 5, 6]]]))
        check(curve.status == 200 && curve.gaps == [10, 8, 8, 20, 8, 20, 20], "path: an added point is faster: \(curve.gaps)")
        // The last point is the end of the line, also when the list does not have it.
        check(gaps(path([line(3)], ["given": [[0]]])).gaps == [10, 8, 20], "path: the last point has the long pause")

        // The plan has the same pauses as the drawing, plus only its budgets.
        for (strokes, given) in [([12], nil), ([2, 40, 7], nil), ([30, 5], [[0, 9, 18, 29], [0, 4]])] as [([Int], [[Int]]?)] {
            let real = gaps(path(strokes.map(line), given.map { ["given": $0] } ?? [:]))
            var planned: TimeInterval = 0
            for (i, count) in strokes.enumerated() {
                let points = Array(repeating: CGPoint.zero, count: count)
                planned += PathPlan.strokeTime(PathStroke(points: points, given: given.map { Set($0[i]) }))
                    - Double(count - 1) * PathPlan.moveTime
                    - Double((count - 2) / InputService.strokeCheckInterval) * PathPlan.windowCheckTime
            }
            check(real.status == 200 && abs(real.pauses - planned) < 0.000_01,
                  "path: the pauses of the plan and of the drawing agree: \(planned) s, \(real.pauses) s")
        }

        // Only a helper with its own socket reads the test value, and only in its limits.
        let own = "/private/x.sock"
        let cases: [([String: String], useconds_t)] = [
            ([:], 20_000), (["CUD_PATH_PAUSE_MS": "25"], 20_000), (["CUD_SOCK": own], 20_000),
            (["CUD_SOCK": Paths.socketPath(env: [:]), "CUD_PATH_PAUSE_MS": "25"], 20_000),
            (["CUD_SOCK": own, "CUD_PATH_PAUSE_MS": "25"], 25_000), (["CUD_SOCK": own, "CUD_PATH_PAUSE_MS": "17"], 17_000),
            (["CUD_SOCK": own, "CUD_PATH_PAUSE_MS": "7"], 20_000), (["CUD_SOCK": own, "CUD_PATH_PAUSE_MS": "51"], 20_000),
            (["CUD_SOCK": own, "CUD_PATH_PAUSE_MS": "x"], 20_000),
        ]
        for (env, want) in cases {
            check(Paths.pathPointPause(env: env) == want, "path: the pause for \(env.keys.sorted()) is \(want)")
        }
    }
}
