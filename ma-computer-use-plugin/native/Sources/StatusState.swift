import CoreGraphics
import Foundation

// The state of the status icon, with no drawing and no clock of its own.

/// What the user must know about computer use. No label has a task or an app name.
enum StatusState: CaseIterable, Equatable {
    /// Nobody uses computer use.
    case hidden
    /// The agent used the computer a short time ago, but no action runs.
    case ready
    /// The agent acts, a batch is open, or one of them ended less than
    /// `StatusMachine.engagedTime` ago.
    case engaged
    /// The input stopped because the user is active.
    case paused
    /// The kill switch is on.
    case inputOff

    var label: String {
        switch self {
        case .hidden: return ""
        case .ready: return "Computer use ready"
        case .engaged: return "Computer use on"
        case .paused: return "Paused, you have control"
        case .inputOff: return "Input off"
        }
    }

    /// An SF Symbol of macOS 14 or older. Each state has a different shape, so the
    /// color is never the only sign.
    var symbol: String {
        switch self {
        case .hidden, .ready: return "cursorarrow"
        case .engaged: return "cursorarrow.rays"
        case .paused: return "hand.raised.fill"
        case .inputOff: return "nosign"
        }
    }

    /// True when the icon shows large in the middle first. `engaged` and `ready`
    /// change with each turn of the model, so that change stays small.
    static func isLarge(from old: StatusState, to new: StatusState) -> Bool {
        switch (old, new) {
        case (_, .hidden), (.engaged, .ready), (.ready, .engaged), (.paused, .ready), (.inputOff, .ready): return false
        default: return old != new
        }
    }
}

/// The look of the icon. The user selects it (lib/badge-style.ts), and the model does
/// not see it.
enum BadgeStyle: String, CaseIterable {
    case regular, tinted, clear

    /// The request header that sets it.
    static let header = "x-badge-style"

    /// The style that a request asks for, or nil when it keeps the present one. An
    /// unknown name gives the default.
    static func asked<S: StringProtocol>(headers: [S]) -> BadgeStyle? {
        for line in headers {
            let parts = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, parts[0].lowercased() == header else { continue }
            return BadgeStyle(rawValue: parts[1].trimmingCharacters(in: .whitespaces)) ?? .regular
        }
        return nil
    }
}

enum StatusEvent: Equatable {
    /// An input starts, after its check for an active user.
    case begin
    case end
    /// The user took control.
    case paused
    /// The user acted. No request tells it: it can come between two steps, in a long
    /// read, or after the last input.
    case human
    /// The input stopped for a different reason.
    case stopped
    /// Any other request of a client, for example a screenshot. It never keeps "on":
    /// the agent can read for hours. A read of an open batch gives `begin` and `end`.
    case used
    /// As `used`, but the helper refused an input. Only this shows "Input off" again
    /// after it went away: with the kill switch on, the agent can still read for hours.
    case refused

    /// The event after the reply of a request. Only the kill switch and the rate limit
    /// give 429, and the rate limit counts as `used`, because `off` is false then.
    static func after(status: Int) -> StatusEvent { status == 429 ? .refused : .used }

    /// The one place that maps the events of the helper to the status.
    init?(_ event: CursorEvent) {
        switch event {
        case .begin: self = .begin
        case .end: self = .end
        case .stopped(.yieldedToHuman), .stopped(.inputHeld): self = .paused
        case .stopped: self = .stopped
        // It comes late, and the `begin` and `end` of its request came already.
        case .did: return nil
        }
    }
}

/// Gives the status at a time. Each state ends by itself, so the icon goes away
/// when no client sends a request, also after a crash of the client.
struct StatusMachine {
    /// Same as `InputSessionStore.idleLimit`: an open batch session stays engaged.
    static let engagedTime: TimeInterval = 3
    static let pausedTime: TimeInterval = 12
    static let offTime: TimeInterval = 8
    /// The model can think for this time between two calls.
    static let readyTime: TimeInterval = 45

    private var running = false
    private var off = false
    private var engagedUntil = -TimeInterval.infinity
    private var pausedUntil = -TimeInterval.infinity
    private var offUntil = -TimeInterval.infinity
    private var readyUntil = -TimeInterval.infinity

    mutating func apply(_ event: StatusEvent, off: Bool, now: TimeInterval) {
        // Only a visible "on" can become "paused": the user works all day.
        if event == .human {
            if running || now < engagedUntil { apply(.paused, off: off, now: now) }
            return
        }
        switch event {
        case .begin:
            running = true
            pausedUntil = -.infinity
        case .end:
            if running { engagedUntil = now + Self.engagedTime }
            running = false
        case .paused, .stopped:
            running = false
            engagedUntil = -.infinity
            // A different stop often follows the stop of the user: it ends no pause.
            if event == .paused { pausedUntil = now + Self.pausedTime }
        case .used, .refused, .human: break
        }
        readyUntil = now + Self.readyTime
        setOff(off, now: now)
        if off, event == .refused { offUntil = now + Self.offTime }
    }

    /// The kill switch can change with no request.
    mutating func setOff(_ value: Bool, now: TimeInterval) {
        if value, !off { offUntil = now + Self.offTime }
        off = value
    }

    func state(now: TimeInterval) -> StatusState {
        if off { return now < offUntil ? .inputOff : .hidden }
        if running || now < engagedUntil { return .engaged }
        if now < pausedUntil { return .paused }
        return now < readyUntil ? .ready : .hidden
    }

    /// When the state changes with no event, or nil when it does not.
    func nextChange(now: TimeInterval) -> TimeInterval? {
        if off { return now < offUntil ? offUntil : nil }
        if running { return nil }
        return [engagedUntil, pausedUntil, readyUntil].first { now < $0 }
    }
}

/// Where the small icon stays.
enum StatusPlace {
    case topCenter, topRight, bottomCenter, middle

    static let gap: CGFloat = 12

    /// The center of an icon of `size` in `area` (AppKit, bottom-left origin).
    func center(in area: CGRect, size: CGSize) -> CGPoint {
        let top = area.maxY - Self.gap - size.height / 2
        switch self {
        case .topCenter: return CGPoint(x: area.midX, y: top)
        case .topRight: return CGPoint(x: area.maxX - Self.gap - size.width / 2, y: top)
        case .bottomCenter: return CGPoint(x: area.midX, y: area.minY + Self.gap + size.height / 2)
        case .middle: return CGPoint(x: area.midX, y: area.midY)
        }
    }

    /// The panel that has room for the icon and its glow at the two centers.
    static func panelFrame(large: CGPoint, small: CGPoint, size: CGSize, glow: CGFloat) -> CGRect {
        panelFrame(center: large, size: size, glow: glow).union(panelFrame(center: small, size: size, glow: glow))
    }

    /// The panel for one form. `scale` is the scale of the icon and of its glow.
    static func panelFrame(center p: CGPoint, size: CGSize, glow: CGFloat, scale: CGFloat = 1) -> CGRect {
        let width = (size.width + 2 * glow) * scale, height = (size.height + 2 * glow) * scale
        return CGRect(x: p.x - width / 2, y: p.y - height / 2, width: width, height: height).integral
    }
}
