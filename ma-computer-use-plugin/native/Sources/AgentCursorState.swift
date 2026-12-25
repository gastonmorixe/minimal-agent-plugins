import CoreGraphics
import Foundation

// The state of the drawn cursor, with no drawing and no clock of its own.
// `InputRequest.cursorState` in InputRoutes.swift maps each action to a state.

/// What the agent does now. The label never has a text, a key or an element name.
enum CursorState: Equatable {
    case hidden, moving, clicking, dragging, drawing, typing, pressingKeys
    case scrolling(ScrollWay)
    /// Between two actions, and for `CursorStateMachine.workingTime` after one.
    case working

    /// Each label that the cursor can show.
    static let labels = [moving, clicking, dragging, drawing, typing, pressingKeys, working,
                         scrolling(.up), scrolling(.down), scrolling(.other)].map(\.label)

    var label: String {
        switch self {
        case .hidden: return ""
        case .moving: return "moving..."
        case .clicking: return "clicking..."
        case .dragging: return "dragging..."
        case .drawing: return "drawing..."
        case .scrolling(.up): return "scrolling \u{2191}"
        case .scrolling(.down): return "scrolling \u{2193}"
        case .scrolling(.other): return "scrolling..."
        case .typing: return "typing..."
        case .pressingKeys: return "pressing keys..."
        case .working: return "working..."
        }
    }
}

/// The direction of a scroll, for its label.
enum ScrollWay: Equatable {
    case up, down
    /// Horizontal, or no distance.
    case other

    /// A positive `dy` scrolls up, as in `InputService.scroll`.
    init(dy: Int32) { self = dy > 0 ? .up : dy < 0 ? .down : .other }
}

enum CursorEvent: Equatable {
    /// An action starts. With no point, the cursor stays where it is.
    case begin(CursorState, at: CGPoint?)
    /// An action on an element ran from `started` to `finished` (system uptime). Its
    /// point comes late, because nothing waits for the read of the frame.
    case did(CursorState, at: CGPoint, started: TimeInterval, finished: TimeInterval)
    /// The request ended, also with an error. The agent possibly continues.
    case end
    /// The input stopped: the user is active, or the session cannot continue.
    case stopped(InputStop)
}

/// Gives the state to show at a time. One label, with no queue:
/// 1. A new action replaces the label at once.
/// 2. The label of an action that ended stays until `minLabelTime` after its
///    start, so a click of a few ms is readable.
///    A scroll label stays `scrollJoin` after its end, so the scroll steps of a
///    batch show one label.
/// 3. Then it is `working`, and then `hidden`.
/// 4. A stop hides it at once.
struct CursorStateMachine {
    static let minLabelTime: TimeInterval = 0.25
    static let scrollJoin: TimeInterval = 0.6
    /// Longer than most turns of the model, so the cursor stays between two calls.
    static let workingTime: TimeInterval = 6
    /// A `did` that comes later than this moves the cursor, but its label is
    /// `working`: the action is over for too long.
    static let lateDid: TimeInterval = 0.5

    /// The action that runs now, or `working` for a request with no own label.
    private var active: CursorState?
    /// A request runs, also when the cursor is hidden.
    private var running = false
    /// The last action.
    private var label = CursorState.hidden
    private var labelUntil = -TimeInterval.infinity
    private var workingUntil = -TimeInterval.infinity
    /// A `did` that finished before this time is old.
    private var newest = -TimeInterval.infinity
    /// The last stop. The user can act while an app still handles a press, so a `did`
    /// that started before this time is old, also when it finished after it.
    private var stoppedAt = -TimeInterval.infinity

    /// False when the event has nothing to draw.
    /// - sent: when the event occurred, if the main thread was late. A `did` that
    ///   finished between the `sent` and the `now` of a `begin` is not old.
    mutating func apply(_ event: CursorEvent, sent: TimeInterval? = nil, now: TimeInterval) -> Bool {
        switch event {
        case .begin(.working, _):
            running = true
            // It keeps a visible cursor, and does not show a hidden one.
            if state(now: now) != .hidden { active = .working }
            return false
        case .begin(let state, _):
            running = true
            active = state
            newest = sent ?? now
            show(state, now)
            return true
        case .did(let state, _, let started, let finished):
            guard started > stoppedAt, finished >= newest else { return false }
            newest = finished
            // The next request, for example a long read, started before this came.
            if running, active == nil { active = .working }
            show(now - finished <= Self.lateDid ? state : .working, now)
            workingUntil = now + Self.workingTime
            return true
        case .end:
            if active != nil { workingUntil = now + Self.workingTime }
            if case .scrolling = active { labelUntil = max(labelUntil, now + Self.scrollJoin) }
            active = nil
            running = false
            return false
        case .stopped:
            active = nil
            running = false
            workingUntil = -.infinity
            labelUntil = -.infinity
            stoppedAt = sent ?? now
            return false
        }
    }

    private mutating func show(_ state: CursorState, _ now: TimeInterval) {
        label = state
        labelUntil = now + Self.minLabelTime
    }

    func state(now: TimeInterval) -> CursorState {
        if let active, active != .working { return active }
        if now < labelUntil { return label }
        return active == .working || now < workingUntil ? .working : .hidden
    }

    /// When the state changes with no event, or nil when it does not.
    func nextChange(now: TimeInterval) -> TimeInterval? {
        if let active, active != .working { return nil }
        if now < labelUntil { return labelUntil }
        return active == nil && now < workingUntil ? workingUntil : nil
    }
}
