import CoreGraphics
import Foundation

/// What the keyboard and click functions use of macOS. The self-test gives its
/// own, so it runs the real functions and posts nothing. Never make `live` a
/// default argument: a test that forgets it would post real events.
struct EventOut {
    var post: (CGEvent) -> Void
    var sleep: (_ microseconds: useconds_t) -> Void
    /// Make a key event. Nil when macOS makes none, or with no event source.
    var key: (_ code: CGKeyCode, _ down: Bool) -> CGEvent?
    /// The modifier state of the user.
    var userFlags: () -> CGEventFlags

    static let live = EventOut(
        post: { $0.post(tap: .cghidEventTap) },
        sleep: { usleep($0) },
        key: { code, down in
            EventSuppression.sharedSource.flatMap {
                CGEvent(keyboardEventSource: $0, virtualKey: code, keyDown: down)
            }
        },
        userFlags: { CGEventSource.flagsState(.hidSystemState) })
}

/// Low-level mouse + keyboard synthesis via Quartz Event Services (CGEvent).
/// This is the "last resort" surface: prefer AX actions when available. All
/// coordinates are logical points in CG top-left global space (same as AX).
///
/// Each function gets the `InputCall` of its request and calls `checkpoint()`
/// immediately before each post. A release is always permitted, so it has no
/// checkpoint. A test (lib/human-input-source.test.ts) reads this file for that
/// rule. The names `up` and `modifiersUp` are only for a release.
enum InputService {
    enum Failure: Equatable {
        case noEvent
        case buttonHeld
        case noButton
        /// The reads at the point of a click used all of `InputCall.pointTime`, or all of
        /// the time that the call had left when that was less.
        case pointNoAnswer

        var status: Int {
            switch self {
            case .noEvent: return 500
            case .buttonHeld, .noButton: return 400
            case .pointNoAnswer: return 409
            }
        }

        var code: String? { self == .pointNoAnswer ? "point_no_answer" : nil }

        var message: String {
            switch self {
            case .noEvent: return "macOS did not make the input event; input stopped"
            case .buttonHeld: return "a button is held already; use up first"
            case .noButton: return "no button is held"
            case .pointNoAnswer:
                return "the app at the point did not answer in time; no input was sent"
            }
        }
    }

    /// `completed` counts the full operations. After a stop of the call,
    /// `failure` is nil: `InputCall.stopped` has the reason.
    struct Outcome: Equatable {
        var completed = 0
        var failure: Failure?
        /// The way of a click or a drag, and its warning. `AgentClick` sets them.
        var via: String?
        var warning: String?
        /// The button of a stroke went down, also when the stroke is not complete.
        var pressed = false
    }

    /// The single shared event source. Tagged with `agentEventTag` and configured
    /// to disable local hardware event suppression. With no source there is no
    /// tag, so the caller fails closed and posts nothing.
    private static func source() -> CGEventSource? {
        EventSuppression.sharedSource
    }

    private static let tap: CGEventTapLocation = .cghidEventTap

    /// The result when `HeldButton` refused. A stop of the call wins, because
    /// the release of a stop is the usual cause.
    private static func refused(_ failure: Failure, _ call: InputCall) -> Outcome {
        call.checkpoint() == nil ? Outcome(failure: failure) : Outcome()
    }

    // MARK: - Mouse

    /// The down, up and dragged types of a button.
    static func types(_ button: CGMouseButton) -> (down: CGEventType, up: CGEventType, dragged: CGEventType) {
        switch button {
        case .left: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
        case .right: return (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
        default: return (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
        }
    }

    private static func mouseEvent(_ source: CGEventSource, _ type: CGEventType, _ p: CGPoint,
                                   _ button: CGMouseButton) -> CGEvent? {
        CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
    }

    /// Post a dragged event while this call holds a button. Nil when it holds
    /// none, and false when macOS made no event.
    private static func dragged(to p: CGPoint, _ source: CGEventSource, _ call: InputCall) -> Bool? {
        var made = false
        guard call.checkpoint() == nil else { return nil }
        let holds = HeldButton.shared.move(owner: call.owner, to: p) { button in
            guard let event = mouseEvent(source, types(button).dragged, p, button) else { return }
            made = true
            event.post(tap: tap)
        }
        return holds ? made : nil
    }

    static func move(to p: CGPoint, call: InputCall) -> Outcome {
        guard let source = source(), let event = mouseEvent(source, .mouseMoved, p, .left) else {
            return Outcome(failure: .noEvent)
        }
        if let made = dragged(to: p, source, call) {
            return made ? Outcome(completed: 1) : Outcome(failure: .noEvent)
        }
        guard call.checkpoint() == nil else { return Outcome() }
        event.post(tap: tap)
        return Outcome(completed: 1)
    }

    static func click(at p: CGPoint, button: CGMouseButton, clicks: Int, call: InputCall,
                      out: EventOut) -> Outcome {
        let type = types(button)
        guard let source = source(),
              let down = mouseEvent(source, type.down, p, button),
              let up = mouseEvent(source, type.up, p, button) else { return Outcome(failure: .noEvent) }
        // The up of the click would release any held button with no notice.
        if HeldButton.shared.isHeld() { return refused(.buttonHeld, call) }
        let count = max(1, clicks)
        for state in 1...count {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            guard call.checkpoint() == nil else { return Outcome(completed: state - 1) }
            out.post(down)
            out.post(up)
            // Also after the last click, so the app has time for it before the
            // next step. `waitForFocus` has the longer wait before keyboard input.
            out.sleep(20_000)
        }
        return Outcome(completed: count)
    }

    /// Post a down that `HeldButton` releases, at the latest when the session ends.
    static func mouseDown(at p: CGPoint, button: CGMouseButton, call: InputCall) -> Outcome {
        guard let source = source(), let down = mouseEvent(source, types(button).down, p, button) else {
            return Outcome(failure: .noEvent)
        }
        guard call.checkpoint() == nil else { return Outcome() }
        let pressed = HeldButton.shared.press(owner: call.owner, button: button, at: p) {
            down.post(tap: tap)
            return true
        }
        if pressed { return Outcome(completed: 1) }
        // With no held button, macOS did not make the up event.
        return refused(HeldButton.shared.isHeld() ? .buttonHeld : .noEvent, call)
    }

    /// Release the button that this session holds.
    static func mouseUp(at p: CGPoint, call: InputCall) -> Outcome {
        HeldButton.shared.release(owner: call.owner, at: p) ? Outcome(completed: 1) : refused(.noButton, call)
    }

    static func drag(from a: CGPoint, to b: CGPoint, button: CGMouseButton, steps: Int,
                     call: InputCall) -> Outcome {
        guard let source = source() else { return Outcome(failure: .noEvent) }
        let pressed = mouseDown(at: a, button: button, call: call)
        guard pressed.completed == 1 else { return pressed }
        usleep(10_000)
        let n = max(1, steps)
        for i in 1...n {
            let t = CGFloat(i) / CGFloat(n)
            let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
            guard let made = dragged(to: p, source, call) else { return refused(.noButton, call) }
            guard made else {
                HeldButton.shared.release(owner: call.owner)
                return Outcome(failure: .noEvent)
            }
            usleep(8_000)
        }
        return mouseUp(at: b, call: call)
    }

    /// The pause after a move of a `path` to a given point, in microseconds. AppKit and
    /// browsers can join the moves of one frame and keep only the last one. So the next
    /// event must come more than one frame later: 16.7 ms at 60 Hz, plus a reserve.
    static let pathPointPause = Paths.pathPointPause()

    /// The pause after a move to a point that the curve added, and after the up. A lost
    /// point of the curve changes the line by a small distance only.
    static let curvePointPause: useconds_t = 8_000

    /// The time between the down and the first move of a stroke, as in `drag`.
    static let pressPause: useconds_t = 10_000

    /// The number of moves between two checks of the window in a long stroke. With the
    /// long pause, 11 moves take about the same time as 25 moves with 8 ms.
    static let strokeCheckInterval = 11

    /// Draw one stroke of a `path`. After a stop or an error, the
    /// button is up. `completed` is 1 only for a full stroke.
    /// - goesOn: checks the time and the window again in a long stroke, and also as soon
    ///   as no time is left. False ends the stroke.
    static func stroke(_ stroke: PathStroke, button: CGMouseButton, call: InputCall, out: StrokeOut,
                       goesOn: () -> Bool) -> Outcome {
        let points = stroke.points
        guard let first = points.first, let last = points.last else { return Outcome() }
        let down = out.down(first, button, call)
        guard down.completed == 1 else { return down }
        func ended(_ outcome: Outcome) -> Outcome {
            var result = outcome
            result.pressed = true
            return result
        }
        out.sleep(pressPause)
        for (i, p) in points.dropFirst().enumerated() {
            if i > 0, i % strokeCheckInterval == 0 || call.secondsLeft() <= 0, !goesOn() {
                out.release(call)
                return ended(Outcome())
            }
            guard let made = out.drag(p, call) else { return ended(refused(.noButton, call)) }
            guard made else {
                out.release(call)
                return ended(Outcome(failure: .noEvent))
            }
            out.sleep(stroke.pause(after: i + 1))
        }
        let raised = out.up(last, call)
        // Also after the last stroke, so the app has time for the up.
        out.sleep(curvePointPause)
        // A stop released the button after the last move, thus at the last point: the
        // stroke is complete.
        return ended(raised.failure == nil ? Outcome(completed: 1) : raised)
    }

    /// What `stroke` uses. The self-test gives its own, with a fake button. Never
    /// make `live` a default argument.
    struct StrokeOut {
        var down: (CGPoint, CGMouseButton, InputCall) -> Outcome
        /// As `dragged`: nil when the call holds no button, false with no event.
        var drag: (CGPoint, InputCall) -> Bool?
        var up: (CGPoint, InputCall) -> Outcome
        /// Release the button after an error.
        var release: (InputCall) -> Void
        var sleep: (_ microseconds: useconds_t) -> Void

        static let live = StrokeOut(
            down: { mouseDown(at: $0, button: $1, call: $2) },
            drag: { p, call in source().map { dragged(to: p, $0, call) } ?? false },
            up: { mouseUp(at: $0, call: $1) },
            release: { HeldButton.shared.release(owner: $0.owner) },
            sleep: { usleep($0) })
    }

    /// A new scroll event has the location of the pointer at that time, and macOS
    /// scrolls what is at the location of the event. So set it to `p`: a move of
    /// the pointer after this does not change the event.
    static func scrollEvent(dyLines: Int32, dxLines: Int32, at p: CGPoint?) -> CGEvent? {
        guard let source = source(),
              let event = CGEvent(scrollWheelEvent2Source: source, units: .line,
                                  wheelCount: dxLines == 0 ? 1 : 2,
                                  wheel1: dyLines, wheel2: dxLines, wheel3: 0) else { return nil }
        if let p { event.location = p }
        return event
    }

    static func scroll(dyLines: Int32, dxLines: Int32, at p: CGPoint?, call: InputCall) -> Outcome {
        guard let event = scrollEvent(dyLines: dyLines, dxLines: dxLines, at: p) else {
            return Outcome(failure: .noEvent)
        }
        if let p {
            let moved = move(to: p, call: call)
            guard moved.completed == 1 else { return moved }
            usleep(5_000)
        }
        guard call.checkpoint() == nil else { return Outcome() }
        event.post(tap: tap)
        return Outcome(completed: 1)
    }

    // MARK: - Keyboard

    /// Splits a string's UTF-16 code units into chunks of at most `maxUnits`
    /// without splitting a UTF-16 surrogate pair across chunk boundaries.
    static func unicodeChunks(for text: String, maxUnits: Int = 20) -> [[UniChar]] {
        let limit = max(2, maxUnits)
        let units = Array(text.utf16)
        guard !units.isEmpty else { return [] }
        var chunks: [[UniChar]] = []
        var i = 0
        while i < units.count {
            var end = min(i + limit, units.count)
            if end < units.count,
               units[end - 1] >= 0xD800 && units[end - 1] <= 0xDBFF,
               units[end] >= 0xDC00 && units[end] <= 0xDFFF {
                end -= 1
            }
            chunks.append(Array(units[i..<end]))
            i = end
        }
        return chunks
    }

    /// Maps control characters that apps expect as virtual key events instead
    /// of Unicode strings on `virtualKey: 0`.
    static func controlKeyCode(for ch: Character) -> CGKeyCode? {
        switch ch {
        case "\n", "\r", "\r\n": return 0x24  // kVK_Return
        case "\t": return 0x30                // kVK_Tab
        default: return nil
        }
    }

    /// The shortest time between an action that can move the focus and the next
    /// focus check (see `FocusMoves` for the actions). The app must process the
    /// action and move the focus first. 80 ms is about 5 frames at 60 Hz. It is a
    /// guess about the app, so `focusWatch` comes after it.
    static let focusSettle: TimeInterval = 0.08

    /// For this time after such an action, there is a focus check before each
    /// character. It finds a focus that moves late, before the next character.
    static let focusWatch: TimeInterval = 0.5

    /// The number of characters between two focus checks after `focusWatch`. An
    /// app or a page can move the focus by itself. Known limit: up to this number
    /// of characters can go to the new field, also when a different app came to
    /// the front. Only the secure input test of each checkpoint is faster.
    static let focusCheckInterval = 25

    /// The longest part of the wait in `waitForFocus` between two checkpoints.
    static let settlePart: TimeInterval = 0.02

    /// The time in ms between a key down and its key up with no `holdMs`, also
    /// for a Return or a Tab in a text. Events with no gap drop in apps that
    /// debounce.
    static let keyGapMs = 20

    /// The planned time of one focus check, for `charactersThatFit`. It is a
    /// budget, not a measured value.
    static let focusCheckTime: TimeInterval = 0.02

    /// The same for one check in `focusWatch`. A check took 0.5 ms (median), and
    /// 39 ms maximum for a first read. A slower app gives fewer checks, not a
    /// longer watch, so the watch adds `focusWatch` maximum for each action.
    static let watchCheckTime: TimeInterval = 0.003

    /// Wait until `focusSettle` is over since the last action that can move the
    /// focus. With no such action there is no wait. False after a stop: the user,
    /// the client, secure input and a shutdown all end the wait.
    static func waitForFocus(call: InputCall, pause: (TimeInterval) -> Void) -> Bool {
        while true {
            let left = focusSettle - call.focusMoves.age()
            // The small part is for the rounding of the sum.
            guard left > 0.000_001 else { return true }
            pause(min(left, settlePart))
            guard call.checkpoint() == nil else { return false }
        }
    }

    /// What `typeString` does between two characters.
    enum TypeStep: Equatable {
        case next
        case check
        case settleThenCheck
    }

    /// The step after `ch`. There is no check after the last character: the next
    /// request starts with `waitForFocus` and a check.
    /// - watching: the last action that can move the focus is not older than
    ///   `focusWatch`.
    static func typeStep(after ch: Character, sinceCheck: Int, more: Bool, watching: Bool) -> TypeStep {
        guard more else { return .next }
        if controlKeyCode(for: ch) != nil { return .settleThenCheck }
        return watching || sinceCheck >= focusCheckInterval ? .check : .next
    }

    /// The number of characters at the start of `text` that `typeString` can type
    /// in `seconds`, with the waits and the focus checks.
    /// - watch: `FocusMoves.watchLeft` before the first character.
    static func charactersThatFit(_ text: String, seconds: TimeInterval, watch: TimeInterval = 0) -> Int {
        let count = text.count
        var used: TimeInterval = 0
        /// The value of `used` at the end of the watch.
        var watchEnd = watch
        var typed = 0
        var sinceCheck = 0
        for ch in text {
            used += InputCall.secondsPerCharacter
            if controlKeyCode(for: ch) != nil { used += Double(keyGapMs) / 1000 }
            // The small part is for the rounding of the sum.
            if used > seconds + 0.000_001 { return typed }
            typed += 1
            sinceCheck += 1
            let watching = used < watchEnd
            switch typeStep(after: ch, sinceCheck: sinceCheck, more: typed < count, watching: watching) {
            case .next: continue
            case .check: used += watching ? watchCheckTime : focusCheckTime
            case .settleThenCheck:
                watchEnd = max(watchEnd, used + focusWatch)
                used += focusSettle + focusCheckTime
            }
            sinceCheck = 0
        }
        return typed
    }

    /// The result of one typed character.
    enum CharacterResult {
        case posted
        /// The character does not count. One of more than 20 UTF-16 units has two
        /// or more events, so its first part is possibly typed.
        case stopped
        case noEvent
    }

    /// Type a text. `completed` is the number of characters. The self-test gives
    /// its own `post` and `pause`, so this loop is the same in the test.
    /// - focusAllows: checks the focus again. False stops the text.
    static func typeString(_ string: String, call: InputCall,
                           post: (Character, InputCall) -> CharacterResult,
                           pause: (TimeInterval) -> Void,
                           focusAllows: () -> Bool) -> Outcome {
        let count = string.count
        var typed = 0
        var sinceCheck = 0
        for ch in string {
            switch post(ch, call) {
            case .posted: break
            case .stopped: return Outcome(completed: typed)
            case .noEvent: return Outcome(completed: typed, failure: .noEvent)
            }
            typed += 1
            sinceCheck += 1
            let step = typeStep(after: ch, sinceCheck: sinceCheck, more: typed < count,
                                watching: call.focusMoves.age() < focusWatch)
            if step == .next { continue }
            if step == .settleThenCheck {
                call.focusMoves.note()
                guard waitForFocus(call: call, pause: pause) else { return Outcome(completed: typed) }
            }
            // First, so an active user wins over a focus that the user moved.
            guard call.checkpoint() == nil, focusAllows() else { return Outcome(completed: typed) }
            sinceCheck = 0
        }
        return Outcome(completed: typed)
    }

    /// Post one character of a text. `keyPress` posts a Return or a Tab, with a
    /// gap between the down and the up.
    static func typeCharacter(_ ch: Character, call: InputCall, out: EventOut) -> CharacterResult {
        if let keyCode = controlKeyCode(for: ch) {
            let pressed = keyPress(code: keyCode, flags: [], holdMs: 0, call: call, out: out)
            if pressed.failure != nil { return .noEvent }
            return pressed.completed == 1 ? .posted : .stopped
        }
        var pairs: [(CGEvent, CGEvent)] = []
        for chunk in unicodeChunks(for: String(ch)) {
            guard let down = out.key(0, true), let up = out.key(0, false) else { return .noEvent }
            down.flags = []
            up.flags = []
            down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            pairs.append((down, up))
        }
        for (down, up) in pairs {
            guard call.checkpoint() == nil else { return .stopped }
            out.post(down)
            out.post(up)
        }
        out.sleep(2_000)
        return .posted
    }

    /// Ordered modifier keys for multi-modifier chords. Each active modifier
    /// gets its own `flagsChanged` press and reverse-order release event so
    /// apps tracking individual modifier keycodes observe every transition.
    private static let orderedModifiers: [(flag: CGEventFlags, keyCode: CGKeyCode)] = [
        (.maskCommand, 0x37),      // kVK_Command
        (.maskShift, 0x38),        // kVK_Shift
        (.maskAlternate, 0x3A),    // kVK_Option
        (.maskControl, 0x3B),      // kVK_Control
        (.maskSecondaryFn, 0x3F),  // kVK_Function
        (.maskAlphaShift, 0x39),   // kVK_CapsLock
    ]

    private static let modifierMask: CGEventFlags = [
        .maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn, .maskAlphaShift,
    ]

    /// Pure description of the `flagsChanged` press and release sequence for a
    /// modifier chord, preserving unrelated baseline flags such as Caps Lock.
    static func modifierSequence(
        for mods: CGEventFlags,
        preserved: CGEventFlags
    ) -> (down: [(keyCode: CGKeyCode, flags: CGEventFlags)], up: [(keyCode: CGKeyCode, flags: CGEventFlags)]) {
        let active = orderedModifiers.filter { mods.contains($0.flag) }
        guard !active.isEmpty else { return ([], []) }

        var downs: [(keyCode: CGKeyCode, flags: CGEventFlags)] = []
        var accumulated = preserved
        for item in active {
            accumulated.insert(item.flag)
            downs.append((item.keyCode, accumulated))
        }

        var ups: [(keyCode: CGKeyCode, flags: CGEventFlags)] = []
        for item in active.reversed() {
            // A flag that was on before the chord stays on after it.
            if !preserved.contains(item.flag) { accumulated.remove(item.flag) }
            ups.append((item.keyCode, accumulated))
        }
        return (downs, ups)
    }

    /// The flags of one key press. `key` is for the key down and the key up: only
    /// the flags of the request, so Caps Lock of the user does not change "a" to
    /// "A". `preserved` is for the `flagsChanged` events, so they do not tell the
    /// apps that Caps Lock of the user went off.
    static func keyPressFlags(_ requested: CGEventFlags, userState: CGEventFlags)
        -> (key: CGEventFlags, preserved: CGEventFlags) {
        (requested, userState.intersection(.maskAlphaShift))
    }

    private static func buildModifierEvents(
        _ out: EventOut,
        mods: CGEventFlags,
        preserved: CGEventFlags
    ) -> (down: [CGEvent], up: [CGEvent])? {
        let seq = modifierSequence(for: mods, preserved: preserved)
        var downs: [CGEvent] = []
        downs.reserveCapacity(seq.down.count)
        for step in seq.down {
            guard let e = out.key(step.keyCode, true) else { return nil }
            e.type = .flagsChanged
            e.flags = step.flags
            downs.append(e)
        }
        var ups: [CGEvent] = []
        ups.reserveCapacity(seq.up.count)
        for step in seq.up {
            guard let e = out.key(step.keyCode, false) else { return nil }
            e.type = .flagsChanged
            e.flags = step.flags
            ups.append(e)
        }
        return (downs, ups)
    }

    /// The longest time between two checks while a key is down. The helper
    /// waits only `InputSessionStore.shutdownWait` for the release at its exit.
    static let holdPartMs = 20

    /// Press one key. After the down, each path posts the key up and the
    /// modifiers up, so `completed` is then 1, also after a stop.
    static func keyPress(code: CGKeyCode, flags: CGEventFlags, holdMs: Int, call: InputCall,
                         out: EventOut) -> Outcome {
        let mods = flags.intersection(modifierMask)
        let (keyFlags, preserved) = keyPressFlags(flags, userState: out.userFlags())
        // All events first: a missing release must not leave a key down.
        guard let modEvents = buildModifierEvents(out, mods: mods, preserved: preserved),
              let down = out.key(code, true), let up = out.key(code, false) else {
            return Outcome(failure: .noEvent)
        }
        // Always set them: a new event from the hardware state table can start
        // with the modifier flags of the user.
        down.flags = keyFlags
        up.flags = keyFlags
        let modifierUps = modEvents.up
        var pressedModifiers = 0
        // Release pressed modifiers AFTER the key goes up (or on an early stop).
        defer {
            if pressedModifiers > 0 {
                for modifiersUp in modifierUps.suffix(pressedModifiers) {
                    out.post(modifiersUp)
                }
            }
        }
        // Tell apps the modifiers are held BEFORE the key goes down, with a
        // small pause so the modifier state settles before the key event.
        for modDown in modEvents.down {
            guard call.checkpoint() == nil else { return Outcome() }
            out.post(modDown)
            pressedModifiers += 1
        }
        if pressedModifiers > 0 { out.sleep(5_000) }
        guard call.checkpoint() == nil else { return Outcome() }
        out.post(down)
        // A small gap so keyDown and keyUp are distinct events. Back-to-back
        // events with no gap drop in apps that debounce.
        var left = holdMs > 0 ? min(holdMs, 5000) : keyGapMs
        while left > 0 {
            let part = min(left, holdPartMs)
            out.sleep(useconds_t(part * 1000))
            left -= part
            if call.checkpoint() != nil { break }
        }
        out.post(up)
        return Outcome(completed: 1)
    }
}
