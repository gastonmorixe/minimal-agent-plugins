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

    /// The source of each event. The tag tells the detector that the event is
    /// not human. With no source there is no tag, so the caller posts nothing.
    private static func source() -> CGEventSource? {
        let source = CGEventSource(stateID: .hidSystemState)
        source?.userData = agentEventTag
        return source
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
        // The up of the click would release the held button with no notice.
        if HeldButton.shared.isHeld(by: call.owner) { return refused(.buttonHeld, call) }
        let count = max(1, clicks)
        for state in 1...count {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(state))
            guard call.checkpoint() == nil else { return Outcome(completed: state - 1) }
            down.post(tap: tap)
            up.post(tap: tap)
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

    /// `completed` is the number of characters.
    static func typeString(_ string: String, call: InputCall) -> Outcome {
        guard let source = source() else { return Outcome(failure: .noEvent) }
        var typed = 0
        for ch in string {
            let utf16 = Array(String(ch).utf16)
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                return Outcome(completed: typed, failure: .noEvent)
            }
            down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            guard call.checkpoint() == nil else { return Outcome(completed: typed) }
            down.post(tap: tap)
            up.post(tap: tap)
            typed += 1
            usleep(2_000)
        }
        return Outcome(completed: typed)
    }

    /// The modifier bits in `flags` that need a flagsChanged down/up pair so
    /// apps that read live modifier state (browsers, native menus) see the
    /// chord held. Without this, `cmd+l` and similar chords drop.
    private static let modifierMask: CGEventFlags = [
        .maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn,
    ]

    /// Make a flagsChanged event so an app observing live modifier state
    /// (browsers, native menus) registers the chord held.
    /// `virtualKey: 0` would be read as `kVK_ANSI_A` ('a') and
    /// fire Cmd+A, so use the real modifier keycode and set the event type to
    /// flagsChanged. On release, clear the flags. The event's `flags` field
    /// carries the full modifier mask, so a chord like Cmd+Shift reports both
    /// modifiers even though the virtualKey names only one of them.
    private static func modifierEvent(_ source: CGEventSource, _ flags: CGEventFlags, down: Bool) -> CGEvent? {
        let modKey: CGKeyCode
        if flags.contains(.maskCommand) { modKey = 0x37 }        // kVK_Command
        else if flags.contains(.maskShift) { modKey = 0x38 }     // kVK_Shift
        else if flags.contains(.maskAlternate) { modKey = 0x3A } // kVK_Option
        else if flags.contains(.maskControl) { modKey = 0x3B }   // kVK_Control
        else if flags.contains(.maskSecondaryFn) { modKey = 0x3F } // kVK_Function
        else { modKey = 0x37 }
        let e = CGEvent(keyboardEventSource: source, virtualKey: modKey, keyDown: down)
        e?.type = .flagsChanged
        e?.flags = down ? flags : []
        return e
    }

    /// The longest time between two checks while a key is down. The helper
    /// waits only `InputSessionStore.shutdownWait` for the release at its exit.
    static let holdPartMs = 20

    /// Press one key. After the down, each path posts the key up and the
    /// modifiers up, so `completed` is then 1, also after a stop.
    static func keyPress(code: CGKeyCode, flags: CGEventFlags, holdMs: Int, call: InputCall) -> Outcome {
        let mods = flags.intersection(modifierMask)
        // All events first: a missing release must not leave a key down.
        guard let source = source(),
              let modifiersDown = modifierEvent(source, mods, down: true),
              let modifiersUp = modifierEvent(source, mods, down: false),
              let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            return Outcome(failure: .noEvent)
        }
        down.flags = flags
        up.flags = flags
        // Tell apps the modifiers are held BEFORE the key goes down, with a
        // small pause so the modifier state settles before the key event.
        if !mods.isEmpty {
            guard call.checkpoint() == nil else { return Outcome() }
            modifiersDown.post(tap: tap)
            usleep(5_000)
        }
        // Release the modifiers AFTER the key goes up.
        defer { if !mods.isEmpty { modifiersUp.post(tap: tap) } }
        guard call.checkpoint() == nil else { return Outcome() }
        down.post(tap: tap)
        // A small gap so keyDown and keyUp are distinct events. Back-to-back
        // events with no gap drop in apps that debounce.
        var left = holdMs > 0 ? min(holdMs, 5000) : 20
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
