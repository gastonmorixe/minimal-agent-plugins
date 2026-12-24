import CoreGraphics
import Foundation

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

        var status: Int { self == .noEvent ? 500 : 400 }

        var message: String {
            switch self {
            case .noEvent: return "macOS did not make the input event; input stopped"
            case .buttonHeld: return "a button is held already; use up first"
            case .noButton: return "no button is held"
            }
        }
    }

    /// `completed` counts the full operations. After a stop of the call,
    /// `failure` is nil: `InputCall.stopped` has the reason.
    struct Outcome: Equatable {
        var completed = 0
        var failure: Failure?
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

    static func click(at p: CGPoint, button: CGMouseButton, clicks: Int, call: InputCall) -> Outcome {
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
            down.post(tap: tap)
            up.post(tap: tap)
            // Also after the last click. The next step of a batch can read the
            // focus, and the app needs time to move it.
            usleep(20_000)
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

    static func scroll(dyLines: Int32, dxLines: Int32, at p: CGPoint?, call: InputCall) -> Outcome {
        guard let source = source(),
              let event = CGEvent(scrollWheelEvent2Source: source, units: .line,
                                  wheelCount: dxLines == 0 ? 1 : 2,
                                  wheel1: dyLines, wheel2: dxLines, wheel3: 0) else {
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

    /// The wait between a Return or a Tab and the next focus check. The app must
    /// process the key and move the focus first. 80 ms is about 5 frames at
    /// 60 Hz. Known limit: only the next interval check, or the secure input test
    /// of each checkpoint, finds a focus change that comes later.
    static let focusSettle: TimeInterval = 0.08

    /// The number of characters between two focus checks when no key moves the
    /// focus. An app or a page can move it by itself.
    static let focusCheckInterval = 25

    /// The time in ms between a key down and its key up with no `holdMs`, also
    /// for a Return or a Tab in a text. Events with no gap drop in apps that
    /// debounce.
    static let keyGapMs = 20

    /// The planned time of one focus check, for `charactersThatFit`. It is a
    /// budget, not a measured value.
    static let focusCheckTime: TimeInterval = 0.02

    /// What `typeString` does between two characters.
    enum TypeStep: Equatable {
        case next
        case check
        case settleThenCheck
    }

    /// The step after `ch`. There is no check after the last character.
    static func typeStep(after ch: Character, sinceCheck: Int, more: Bool) -> TypeStep {
        guard more else { return .next }
        if controlKeyCode(for: ch) != nil { return .settleThenCheck }
        return sinceCheck >= focusCheckInterval ? .check : .next
    }

    /// The number of characters at the start of `text` that `typeString` can type
    /// in `seconds`, with the waits and the focus checks.
    static func charactersThatFit(_ text: String, seconds: TimeInterval) -> Int {
        let count = text.count
        var used: TimeInterval = 0
        var typed = 0
        var sinceCheck = 0
        for ch in text {
            used += InputCall.secondsPerCharacter
            if controlKeyCode(for: ch) != nil { used += Double(keyGapMs) / 1000 }
            // The small part is for the rounding of the sum.
            if used > seconds + 0.000_001 { return typed }
            typed += 1
            sinceCheck += 1
            switch typeStep(after: ch, sinceCheck: sinceCheck, more: typed < count) {
            case .next: continue
            case .check: used += focusCheckTime
            case .settleThenCheck: used += focusSettle + focusCheckTime
            }
            sinceCheck = 0
        }
        return typed
    }

    /// The result of one typed character.
    enum CharacterResult {
        case posted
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
            let step = typeStep(after: ch, sinceCheck: sinceCheck, more: typed < count)
            if step == .next { continue }
            if step == .settleThenCheck { pause(focusSettle) }
            // First, so an active user wins over a focus that the user moved.
            guard call.checkpoint() == nil, focusAllows() else { return Outcome(completed: typed) }
            sinceCheck = 0
        }
        return Outcome(completed: typed)
    }

    /// Post one character of a text. `keyPress` posts a Return or a Tab, with a
    /// gap between the down and the up.
    static func typeCharacter(_ ch: Character, call: InputCall) -> CharacterResult {
        if let keyCode = controlKeyCode(for: ch) {
            let pressed = keyPress(code: keyCode, flags: [], holdMs: 0, call: call)
            if pressed.failure != nil { return .noEvent }
            return pressed.completed == 1 ? .posted : .stopped
        }
        guard let source = source() else { return .noEvent }
        var pairs: [(CGEvent, CGEvent)] = []
        for chunk in unicodeChunks(for: String(ch)) {
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                return .noEvent
            }
            down.flags = []
            up.flags = []
            down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            pairs.append((down, up))
        }
        for (down, up) in pairs {
            guard call.checkpoint() == nil else { return .stopped }
            down.post(tap: tap)
            up.post(tap: tap)
        }
        usleep(2_000)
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
        _ source: CGEventSource,
        mods: CGEventFlags,
        preserved: CGEventFlags
    ) -> (down: [CGEvent], up: [CGEvent])? {
        let seq = modifierSequence(for: mods, preserved: preserved)
        var downs: [CGEvent] = []
        downs.reserveCapacity(seq.down.count)
        for step in seq.down {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: step.keyCode, keyDown: true) else {
                return nil
            }
            e.type = .flagsChanged
            e.flags = step.flags
            downs.append(e)
        }
        var ups: [CGEvent] = []
        ups.reserveCapacity(seq.up.count)
        for step in seq.up {
            guard let e = CGEvent(keyboardEventSource: source, virtualKey: step.keyCode, keyDown: false) else {
                return nil
            }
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
    static func keyPress(code: CGKeyCode, flags: CGEventFlags, holdMs: Int, call: InputCall) -> Outcome {
        let mods = flags.intersection(modifierMask)
        let (keyFlags, preserved) = keyPressFlags(flags, userState: CGEventSource.flagsState(.hidSystemState))
        // All events first: a missing release must not leave a key down.
        guard let source = source(),
              let modEvents = buildModifierEvents(source, mods: mods, preserved: preserved),
              let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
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
                    modifiersUp.post(tap: tap)
                }
            }
        }
        // Tell apps the modifiers are held BEFORE the key goes down, with a
        // small pause so the modifier state settles before the key event.
        for modDown in modEvents.down {
            guard call.checkpoint() == nil else { return Outcome() }
            modDown.post(tap: tap)
            pressedModifiers += 1
        }
        if pressedModifiers > 0 { usleep(5_000) }
        guard call.checkpoint() == nil else { return Outcome() }
        down.post(tap: tap)
        // A small gap so keyDown and keyUp are distinct events. Back-to-back
        // events with no gap drop in apps that debounce.
        var left = holdMs > 0 ? min(holdMs, 5000) : keyGapMs
        while left > 0 {
            let part = min(left, holdPartMs)
            usleep(useconds_t(part * 1000))
            left -= part
            if call.checkpoint() != nil { break }
        }
        up.post(tap: tap)
        return Outcome(completed: 1)
    }
}
