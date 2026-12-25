import CoreGraphics
import Foundation
import os
#if !HUMAN_ACTIVITY_NO_TAP
import Carbon.HIToolbox
#endif

// Human input detector (Wave 1C). The agent stops its input when the user uses
// the keyboard or the mouse.
//
// Privacy: this file never reads a character or a pointer position. It compares the code
// of a key with the short list `HumanClassifier.systemKeys` (sound, brightness, F14 to F18) and
// its modifiers, and forgets it at once: it never keeps, logs or gives it. It keeps only the time and the
// class of the last human event, and a count of the events. The tap stays on for `linger` after the last session, so
// that the next call knows if the user is idle. The end of the tap clears the
// data. The sum of the move deltas stays in the memory of the classifier. The check for a
// held button or modifier gives only its name. While the Fn flag is on, it asks
// macOS if Fn or one of the keys in `HeldInput.fnKeys` is down. For a key that is
// not Fn, it keeps only "a key", never which one.
//
// Build flag: `-D HUMAN_ACTIVITY_NO_TAP` removes all code that can touch the
// live event stream. HumanActivityTests.swift uses it.

// MARK: - Pure logic

/// The tag in `eventSourceUserData` of each event that the agent posts ("MACU").
let agentEventTag: Int64 = 0x4D41_4355

/// The class of a human event. `held` is a button or a modifier that is down
/// during the wait. `tapDisabled` is not an event of the user: the detector
/// cannot see the user at that time, so it fails closed. The raw value goes to
/// the client as `userInput`.
enum HumanInputClass: String, Equatable, Sendable {
    case key, modifier, click, scroll, held
    case move = "pointer_move"
    case tapDisabled = "tap_disabled"

    /// The `userInput` when the class is not known.
    static let unknown = "unknown"

    static func label(_ kind: HumanInputClass?) -> String {
        switch kind {
        case nil: return unknown
        case .move: return "pointer move"
        case .modifier: return "modifier key"
        case .held: return "held key or button"
        case let kind?: return kind.rawValue
        }
    }
}

/// A modifier or a button that counts as held. The raw value goes to the client.
enum HeldInput: String, Equatable, Sendable {
    case command, shift, option, control, fn
    /// A key that is not a modifier. Nothing tells which one.
    case key
    case leftButton = "left_button"
    case rightButton = "right_button"
    case middleButton = "middle_button"

    var label: String {
        switch self {
        case .command: return "the Command key"
        case .shift: return "the Shift key"
        case .option: return "the Option key"
        case .control: return "the Control key"
        case .fn: return "the Fn key"
        case .key: return "a key"
        case .leftButton: return "the left mouse button"
        case .rightButton: return "the right mouse button"
        case .middleButton: return "the middle mouse button"
        }
    }

    /// kVK_Function
    static let fnKey: CGKeyCode = 0x3F
    /// The other keys that can set the Fn flag (HIToolbox/Events.h): F1 to F20, Help,
    /// Forward Delete, Home, End, Page Up, Page Down and the arrows. 0xA0 is F3 as
    /// Mission Control, which is not in Events.h. F14 to F18 are not here: see
    /// `HumanClassifier.systemKeys`.
    static let fnKeys: [CGKeyCode] = [
        0x7A, 0x78, 0x63, 0x76, 0x60, 0x61, 0x62, 0x64, 0x65, 0x6D,
        0x67, 0x6F, 0x69, 0x50, 0x5A,
        0x72, 0x75, 0x73, 0x77, 0x74, 0x79,
        0x7B, 0x7C, 0x7D, 0x7E,
        0xA0,
    ]

    /// What the user holds. Caps Lock is a state, not a held key.
    ///
    /// The Fn flag can stay on with no key down, so it counts only while Fn or one
    /// of `fnKeys` is down. For the other modifiers the flag is sufficient:
    /// `keyState` can give false for a right modifier key that is down, and the
    /// agent would then act while the user holds it.
    static func held(flags: CGEventFlags, keyDown: (CGKeyCode) -> Bool,
                     buttonDown: (CGMouseButton) -> Bool) -> [HeldInput] {
        var held: [HeldInput] = []
        if flags.contains(.maskCommand) { held.append(.command) }
        if flags.contains(.maskShift) { held.append(.shift) }
        if flags.contains(.maskAlternate) { held.append(.option) }
        if flags.contains(.maskControl) { held.append(.control) }
        if flags.contains(.maskSecondaryFn) {
            if keyDown(fnKey) { held.append(.fn) }
            if fnKeys.contains(where: keyDown) { held.append(.key) }
        }
        if buttonDown(.left) { held.append(.leftButton) }
        if buttonDown(.right) { held.append(.rightButton) }
        if buttonDown(.center) { held.append(.middleButton) }
        return held
    }

    /// The error text. It tells the agent what the user can do.
    static func message(_ held: [HeldInput]) -> String {
        let labels = held.map(\.label)
        let one = labels.count == 1
        let names = one ? labels[0] : labels.dropLast().joined(separator: ", ") + " and " + (labels.last ?? "")
        return "input stopped because \(names) \(one ? "counts" : "count") as held. "
            + "Ask the user to press and release \(one ? "it" : "them")"
    }
}

/// Why the agent must send no more input. A release of a button or a key that
/// the agent holds is always permitted.
enum InputStop: Error, Equatable, Sendable {
    /// The class of the last input of the user, or nil when it is not known.
    case yieldedToHuman(HumanInputClass?)
    /// As `yieldedToHuman`, with the same code: these were still held at the end
    /// of the quiet wait. Never empty.
    case inputHeld([HeldInput])
    case secureInput
    /// No Input Monitoring access. The detector never asks for it.
    case permissionMissing
    /// No tap, a blind tap, a locked screen, a different user, or a shutdown.
    case detectorUnavailable
    /// An input session that ended, expired or never existed.
    case sessionExpired
    /// The client closed its connection, so nobody reads the response.
    case clientGone

    var status: Int {
        switch self {
        case .yieldedToHuman, .inputHeld, .secureInput, .sessionExpired: return 409
        case .permissionMissing: return 403
        case .detectorUnavailable: return 503
        case .clientGone: return 499
        }
    }

    var code: String {
        switch self {
        case .yieldedToHuman, .inputHeld: return "yielded_to_human"
        case .secureInput: return "secure_input"
        case .permissionMissing: return "permission_denied_403"
        case .detectorUnavailable: return "human_detector_unavailable"
        case .sessionExpired: return "session_expired"
        case .clientGone: return "client_gone"
        }
    }

    var message: String {
        switch self {
        case .yieldedToHuman(let kind):
            return "input stopped because the user is active. Last input of the user: \(HumanInputClass.label(kind))"
        case .inputHeld(let held): return HeldInput.message(held)
        case .secureInput:
            return "secure input is on; input stopped. Either a password field has the focus, "
                + "or a terminal app has Secure Keyboard Entry on"
        case .permissionMissing: return "Input Monitoring permission not granted"
        case .detectorUnavailable: return "cannot watch for user input; input stopped"
        case .sessionExpired: return "the input session ended, expired or is unknown; input stopped. "
                + "Read the screen again. Try again from the step that stopped"
        case .clientGone: return "the client closed the connection; input stopped"
        }
    }

    /// When to try again. The numbers are the ones that the quiet wait uses.
    static let retryHint = "Read the screen before you try again. The next call itself waits, "
        + "\(Int(QuietPolicy().maxWait)) s maximum, until the user makes no input for \(QuietPolicy.defaultQuietPeriod) s"

    /// The response body. `completed` counts the full operations before the stop.
    func json(completed: Int = 0) -> [String: Any] {
        var body: [String: Any] = ["ok": false, "code": code, "error": message, "completed": completed]
        if self == .permissionMissing { body["missing"] = "input_monitoring" }
        if case .yieldedToHuman(let kind) = self {
            body["userInput"] = kind?.rawValue ?? HumanInputClass.unknown
            body["hint"] = Self.retryHint
        }
        if case .inputHeld(let held) = self {
            body["userInput"] = HumanInputClass.held.rawValue
            body["held"] = held.map(\.rawValue)
        }
        return body
    }
}

/// True when the peer of the socket `fd` closed it. It never blocks and removes
/// no data. A peer that closes only its write side also counts as closed.
func peerClosed(_ fd: Int32) -> Bool {
    var byte: UInt8 = 0
    let n = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
    if n == 0 { return true }
    return n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR
}

/// The data that the detector keeps about the last human event.
struct HumanEvent: Equatable, Sendable {
    let time: TimeInterval
    let kind: HumanInputClass
}

/// Decides if one event of the tap is human. It holds a sum of move deltas, so
/// use one instance for each tap, on one thread.
struct HumanClassifier {
    static let moveThreshold = 12.0
    /// A pause of this length starts a new move, so slow sensor noise does not
    /// add up to a human move.
    static let moveGap: TimeInterval = 0.5

    static let moveTypes: [CGEventType] = [
        .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
    ]
    static let eventTypes: [CGEventType] = moveTypes + [
        .keyDown, .keyUp, .flagsChanged, .scrollWheel,
        .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
        .otherMouseDown, .otherMouseUp,
    ]
    /// Keys that, alone, change only the sound or the display, so they do not stop the agent:
    /// 1. Volume up, volume down and mute (HIToolbox/Events.h), then brightness up and down
    ///    (Cosmo_USB2ADB.c of IOHIDFamily).
    /// 2. F14 to F18. A display app such as BetterDisplay changes the keys of 1 into these,
    ///    and an old Apple keyboard has the brightness on F14 and F15. An app can also use
    ///    one as a shortcut, and that then does not stop the agent.
    static let systemKeys: Set<Int64> = [
        0x48, 0x49, 0x4A, 0x90, 0x91,
        0x6B, 0x71, 0x6A, 0x40, 0x4F,
    ]
    /// With one of these, a system key does more: Option opens System Settings, and
    /// Command with brightness changes the displays.
    static let modifiers: CGEventFlags = [.maskCommand, .maskAlternate, .maskControl, .maskShift]
    static let mask: CGEventMask = eventTypes.reduce(0) { $0 | (CGEventMask(1) << $1.rawValue) }

    private var sumX = 0.0
    private var sumY = 0.0
    private var lastMove: TimeInterval?

    /// The human class, or nil for an agent event, one of `systemKeys` or a move that is
    /// too small. `systemKey` applies only to keys, `dx` and `dy` only to move types.
    mutating func classify(type: CGEventType, userData: Int64, systemKey: Bool = false,
                           dx: Int64 = 0, dy: Int64 = 0, now: TimeInterval) -> HumanInputClass? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { return .tapDisabled }
        if userData == agentEventTag { return nil }
        switch type {
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            if let last = lastMove, now - last > Self.moveGap { sumX = 0; sumY = 0 }
            lastMove = now
            sumX += Double(dx)
            sumY += Double(dy)
            guard (sumX * sumX + sumY * sumY).squareRoot() >= Self.moveThreshold else { return nil }
            sumX = 0
            sumY = 0
            return .move
        case .scrollWheel:
            return .scroll
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
             .otherMouseDown, .otherMouseUp:
            return .click
        case .flagsChanged:
            return .modifier
        case .keyDown, .keyUp:
            return systemKey ? nil : .key
        default:
            return .key
        }
    }

    /// True for one of `systemKeys` with none of `modifiers`.
    static func isSystemKey(_ code: Int64, flags: CGEventFlags) -> Bool {
        systemKeys.contains(code) && flags.isDisjoint(with: modifiers)
    }

    /// Reads only the tag, for a move the two deltas, and for a key its code and modifiers.
    mutating func classify(event: CGEvent, type: CGEventType, now: TimeInterval) -> HumanInputClass? {
        // The event of a disabled tap has no data.
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            return classify(type: type, userData: 0, now: now)
        }
        let isMove = Self.moveTypes.contains(type)
        let isKey = type == .keyDown || type == .keyUp
        return classify(
            type: type,
            userData: event.getIntegerValueField(.eventSourceUserData),
            systemKey: isKey && Self.isSystemKey(event.getIntegerValueField(.keyboardEventKeycode),
                                                 flags: event.flags),
            dx: isMove ? event.getIntegerValueField(.mouseEventDeltaX) : 0,
            dy: isMove ? event.getIntegerValueField(.mouseEventDeltaY) : 0,
            now: now)
    }
}

enum QuietDecision: Equatable, Sendable {
    case proceed
    case waitForQuiet(remaining: TimeInterval)
    case yield
}

/// The rule before the first input of a call: proceed after a quiet period, and
/// yield as soon as a quiet period cannot end before the maximum wait.
struct QuietPolicy: Sendable {
    /// The user must send no input for this time before a call starts.
    static let defaultQuietPeriod: TimeInterval = 0.4
    var quietPeriod: TimeInterval = Self.defaultQuietPeriod
    var maxWait: TimeInterval = 5

    /// - observedSince: the last input that the system knows and the tap did
    ///   not see. When it is unknown, the start of the tap.
    /// - waitStart: when this call started to wait.
    func decide(events: [HumanEvent], observedSince: TimeInterval, waitStart: TimeInterval,
                now: TimeInterval) -> QuietDecision {
        let busyUntil = events.reduce(observedSince) { max($0, $1.time) }
        let quiet = now - busyUntil
        if quiet >= quietPeriod { return .proceed }
        if busyUntil + quietPeriod > waitStart + maxWait { return .yield }
        return .waitForQuiet(remaining: quietPeriod - quiet)
    }
}

/// One entry of the system list of event taps.
struct TapFacts {
    var process: pid_t
    var isSessionListener: Bool
    var enabled: Bool
    var mask: CGEventMask

    /// macOS can clear mask bits with no error. True when `process` has an
    /// enabled session listener, and each one sees all the events of `mask`.
    static func sees(_ taps: [TapFacts], process: pid_t, mask: CGEventMask) -> Bool {
        let own = taps.filter { $0.process == process && $0.isSessionListener && $0.enabled }
        return !own.isEmpty && own.allSatisfy { $0.mask & mask == mask }
    }
}

// MARK: - Monitor

enum HumanActivityError: Error, Equatable, Sendable {
    case permissionMissing
    /// macOS did not make the event tap, made it disabled, or cleared mask bits.
    case tapCreateFailed
    case tapStartTimeout
}

enum QuietResult: Equatable, Sendable {
    /// `humanSeen`: the user was active during the wait, so the focus and the
    /// windows are possibly different now.
    case ready(humanSeen: Bool)
    case stop(InputStop)
}

/// The event source of the monitor. Tests use a fake one.
protocol HumanTap: AnyObject {
    /// Blocks until events arrive or the start fails. Nil means success.
    func start() -> HumanActivityError?
    /// False when the tap was not enabled. It then tries to enable it again.
    func ensureEnabled() -> Bool
    func stop()
    /// True when the thread of the tap ended.
    var finished: Bool { get }
}

/// Owns one tap while one or more sessions are open, and for `linger` after the
/// last one. Thread safe.
final class HumanActivityMonitor: @unchecked Sendable {
    typealias TapFactory = (_ onHuman: @escaping (HumanInputClass) -> Void,
                            _ onExit: @escaping () -> Void) -> HumanTap

    fileprivate struct State {
        var generation: UInt64 = 0
        var alive = false
        var shutDown = false
        var observedSince: TimeInterval = 0
        var humanCount: UInt64 = 0
        var realHumanCount: UInt64 = 0
        var last: HumanEvent?
        /// The class of the last event that is not `.tapDisabled`.
        var lastReal: HumanInputClass?
        /// The time of the last permit to post an event of the agent.
        var ownInputAt = -TimeInterval.infinity
        /// A session can post input, and no human event came after its wait.
        var armed = false
        var onActivity: (() -> Void)?
        /// As `armed`, but it stays after the end of the session, while the tap is on.
        var awaitsHuman = false
        var onHuman: (() -> Void)?

        /// The hook for the first event after a quiet wait, else nil.
        mutating func disarm() -> (() -> Void)? {
            defer { armed = false }
            return armed ? onActivity : nil
        }

        /// The hook for the first real human event after a quiet wait, else nil.
        mutating func noteHuman() -> (() -> Void)? {
            defer { awaitsHuman = false }
            return awaitsHuman ? onHuman : nil
        }
    }

    let policy: QuietPolicy
    private let linger: TimeInterval
    /// Runs a block one time after a delay. It ends the linger.
    private let schedule: (TimeInterval, @escaping () -> Void) -> Void
    /// The seconds since the last input that the system got, possibly also input
    /// of the agent. Nil when it is unknown.
    private let systemIdle: () -> TimeInterval?
    private let makeTap: TapFactory
    fileprivate let clock: () -> TimeInterval
    private let sleep: (TimeInterval) -> Void
    /// Reads secure input. Nil when the read did not end in the time limit.
    fileprivate let secureInputActive: (_ limit: TimeInterval) -> Bool?
    /// False for a locked screen or a switched user.
    fileprivate let userSessionActive: () -> Bool
    /// The buttons and modifiers (not Caps Lock) that are down.
    private let inputHeld: () -> [HeldInput]

    /// Held for a start or a stop of the tap. A checkpoint takes it for a short
    /// time, at most each `HumanActivitySession.sightInterval`.
    private let lifecycle = NSLock()
    private var tap: HumanTap?
    /// A tap whose start did not return. No new thread starts before it ends.
    private var stuckTap: HumanTap?
    private var openSessions = 0
    /// Counts the lingers, so an old timer does not end a new linger.
    private var lingerCount: UInt64 = 0

    /// Held only for a few field reads or writes.
    fileprivate let state = OSAllocatedUnfairLock(uncheckedState: State())

    /// - linger: how long the tap stays on after the last session.
    init(policy: QuietPolicy = QuietPolicy(), linger: TimeInterval = 60, makeTap: @escaping TapFactory,
         clock: @escaping () -> TimeInterval = HumanActivityMonitor.uptime,
         sleep: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
         schedule: @escaping (TimeInterval, @escaping () -> Void) -> Void = { delay, block in
             DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + delay, execute: block)
         },
         systemIdle: @escaping () -> TimeInterval? = { nil },
         secureInputActive: @escaping (_ limit: TimeInterval) -> Bool?,
         userSessionActive: @escaping () -> Bool,
         inputHeld: @escaping () -> [HeldInput]) {
        self.policy = policy
        self.linger = linger
        self.schedule = schedule
        self.systemIdle = systemIdle
        self.makeTap = makeTap
        self.clock = clock
        self.sleep = sleep
        self.secureInputActive = secureInputActive
        self.userSessionActive = userSessionActive
        self.inputHeld = inputHeld
    }

    /// The longest wait for the secure input read before an event. A key can be
    /// down in this wait, and then its release waits too. So keep it below
    /// `InputSessionStore.shutdownWait`.
    static let secureReadLimit: TimeInterval = 0.1
    /// The same at the start of a session or a step. The agent holds no key then,
    /// so a main thread that is busy for a short time does not stop the call.
    static let secureReadStartLimit: TimeInterval = 1

    /// The system can count an event of the agent as input. An event that comes
    /// this soon after a permit to post is from the agent.
    static let ownInputTolerance: TimeInterval = 0.1

    /// The tap and the system give a slightly different time for one event. An input
    /// that is not more than this after the last event of the tap is that event.
    static let seenInputTolerance: TimeInterval = 0.1

    /// macOS can renew its idle time this late (measured: about 0.5 s), so an input that
    /// the tap did not see can be this much newer than the idle time tells.
    static let systemIdleDelay: TimeInterval = 0.5

    /// Monotonic seconds.
    static func uptime() -> TimeInterval {
        TimeInterval(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1_000_000_000
    }

    /// Set the hook for the first human event after a quiet wait, and for a tap
    /// that stops seeing the user. It runs on the tap thread, with no lock: it
    /// must only give the work to a different queue.
    func setOnActivity(_ hook: @escaping () -> Void) {
        state.withLockUnchecked { $0.onActivity = hook }
    }

    /// Set the hook for the first real human event after a quiet wait, also after the
    /// end of that session while the tap stays on. It runs as `setOnActivity`.
    func setOnHuman(_ hook: @escaping () -> Void) {
        state.withLockUnchecked { $0.onHuman = hook }
    }

    /// Open a session, and start the tap if it is not on. On
    /// failure, send no input. Call `end()` on the session in a `defer`.
    /// It reads secure input first, so no tap starts while secure input is on.
    func begin() -> Result<HumanActivitySession, InputStop> {
        switch secureInputActive(Self.secureReadStartLimit) {
        case true?: return .failure(.secureInput)
        case nil: return .failure(.detectorUnavailable)
        case false?: break
        }
        if !userSessionActive() { return .failure(.detectorUnavailable) }
        lifecycle.lock()
        defer { lifecycle.unlock() }

        let current = state.withLockUnchecked { $0 }
        if current.shutDown { return .failure(.detectorUnavailable) }
        // A tap that macOS disabled in the linger missed events: start a new one.
        if let tap, current.alive, openSessions > 0 || tap.ensureEnabled() {
            // The tap gets no keys in secure input, so ask the system too. This makes the
            // gap smaller, and does not close it: after a pause in the typing, macOS can
            // give an older time than that of the last key. What remains: keys during
            // secure input while the tap is on, then a call of the agent in the next 0.4 s.
            if let idle = systemIdle() {
                state.withLockUnchecked {
                    let now = clock()
                    let inputAt = now - max(0, idle)
                    if inputAt > $0.ownInputAt + Self.ownInputTolerance {
                        // The time of an event that the tap saw is exact.
                        let seen = inputAt <= ($0.last?.time ?? -.infinity) + Self.seenInputTolerance
                        $0.observedSince = max($0.observedSince, seen ? inputAt : min(now, inputAt + Self.systemIdleDelay))
                    }
                }
            }
            openSessions += 1
            return .success(HumanActivitySession(monitor: self, state: current))
        }
        if let stuckTap, !stuckTap.finished { return .failure(.detectorUnavailable) }
        stuckTap = nil

        // No tap, or a dead one. A new generation makes the sessions of a dead
        // tap yield.
        tap?.stop()
        tap = nil
        let generation = current.generation &+ 1
        state.withLockUnchecked {
            $0 = State(generation: generation, alive: true, shutDown: $0.shutDown,
                       observedSince: clock(), onActivity: $0.onActivity, onHuman: $0.onHuman)
        }
        let fresh = makeTap({ [weak self] in self?.record($0, generation: generation) },
                            { [weak self] in self?.tapExited(generation: generation) })
        if let error = fresh.start() {
            fresh.stop()
            state.withLockUnchecked { $0.alive = false }
            if error == .tapStartTimeout { stuckTap = fresh }
            return .failure(error == .permissionMissing ? .permissionMissing : .detectorUnavailable)
        }
        // The tap sees the events from now on, so it watches the full quiet period
        // itself. Do not use `systemIdle` here: macOS can renew it about 0.5 s late,
        // which is longer than the quiet period.
        let started: State? = state.withLockUnchecked { s in
            if s.shutDown {
                s.alive = false
                return nil
            }
            s.observedSince = clock()
            return s
        }
        guard let started else {
            fresh.stop()
            return .failure(.detectorUnavailable)
        }
        tap = fresh
        openSessions += 1
        return .success(HumanActivitySession(monitor: self, state: started))
    }

    /// Each open session stops at its next checkpoint, and no new one opens.
    /// It takes only the short lock, so a tap start does not block it.
    func shutDown() {
        state.withLockUnchecked { $0.shutDown = true }
    }

    /// For tests: true while the monitor keeps data about an event.
    var keepsEvent: Bool { state.withLockUnchecked { $0.last != nil || $0.humanCount != 0 } }

    fileprivate func closeSession() {
        lifecycle.lock()
        defer { lifecycle.unlock() }
        openSessions -= 1
        guard openSessions == 0 else { return }
        let lingers: Bool = state.withLockUnchecked {
            $0.armed = false
            return linger > 0 && $0.alive && !$0.shutDown
        }
        guard lingers else { return stopTap() }
        lingerCount &+= 1
        let count = lingerCount
        schedule(linger) { [weak self] in self?.endLinger(count) }
    }

    /// Stop the tap if no session is open. Call it after `shutDown()`. It can
    /// wait for a tap that starts.
    func stopIdleTap() {
        lifecycle.withLock { if openSessions == 0 { stopTap() } }
    }

    private func endLinger(_ count: UInt64) {
        lifecycle.withLock { if openSessions == 0, lingerCount == count { stopTap() } }
    }

    /// Stop the tap and clear the data. Call it with the lifecycle lock.
    private func stopTap() {
        tap?.stop()
        tap = nil
        state.withLockUnchecked {
            $0.alive = false
            $0.last = nil
            $0.lastReal = nil
            $0.humanCount = 0
            $0.realHumanCount = 0
            $0.armed = false
            $0.awaitsHuman = false
        }
    }

    private func record(_ kind: HumanInputClass, generation: UInt64) {
        let event = HumanEvent(time: clock(), kind: kind)
        let (hook, human): ((() -> Void)?, (() -> Void)?) = state.withLockUnchecked {
            // A late callback after the stop of the tap must store nothing.
            guard $0.generation == generation, $0.alive else { return (nil, nil) }
            $0.humanCount &+= 1
            if kind != .tapDisabled {
                $0.realHumanCount &+= 1
                $0.lastReal = kind
            }
            $0.last = event
            return ($0.disarm(), kind == .tapDisabled ? nil : $0.noteHuman())
        }
        hook?()
        human?()
    }

    private func tapExited(generation: UInt64) {
        let hook: (() -> Void)? = state.withLockUnchecked {
            guard $0.generation == generation else { return nil }
            $0.alive = false
            return $0.disarm()
        }
        hook?()
    }

    /// Count the times when the tap cannot see the user as human activity.
    fileprivate func recordBlindness(generation: UInt64) {
        lifecycle.lock()
        let enabled = tap?.ensureEnabled() ?? false
        lifecycle.unlock()
        if !enabled { record(.tapDisabled, generation: generation) }
    }

    fileprivate func waitForQuiet(_ session: HumanActivitySession,
                                  clientGone: () -> Bool) -> QuietResult {
        // A second wait must not forgive human input after the first one.
        if let humanSeen = state.withLockUnchecked({ _ in session.quietResult }) {
            if let stop = session.startStep(clientGone: clientGone) { return .stop(stop) }
            return .ready(humanSeen: humanSeen)
        }
        let waitStart = clock()
        while true {
            if let stop = session.environmentStop(clientGone: clientGone) { return .stop(stop) }
            recordBlindness(generation: session.generation)
            let held = inputHeld()
            if !held.isEmpty { record(.held, generation: session.generation) }
            let now = clock()
            // The decision and the baseline use one lock, so no event can come
            // between them without notice.
            let (decision, stop): (QuietDecision, InputStop?) = state.withLockUnchecked { s in
                if let stop = session.brokenStop(s) { return (.yield, stop) }
                let d = policy.decide(events: s.last.map { [$0] } ?? [],
                                      observedSince: s.observedSince,
                                      waitStart: waitStart, now: now)
                if d == .proceed {
                    session.baseline = s.humanCount
                    session.realHumanBaseline = s.realHumanCount
                    s.armed = true
                    s.awaitsHuman = true
                    session.quietResult = s.humanCount != session.countAtBegin
                    session.waitInput = s.realHumanCount != session.realHumanAtBegin ? s.lastReal : nil
                }
                if d == .yield {
                    session.stopped = held.isEmpty
                        ? s.activityStop(sinceRealHuman: session.realHumanAtBegin) : .inputHeld(held)
                }
                return (d, session.stopped)
            }
            switch decision {
            case .proceed: return .ready(humanSeen: session.sawHuman)
            case .yield: return .stop(stop ?? .yieldedToHuman(nil))
            case .waitForQuiet(let remaining): sleep(min(max(remaining, 0.001), 0.05))
            }
        }
    }
}

extension HumanActivityMonitor.State {
    /// The stop for activity since `sinceRealHuman`. A real human event always
    /// wins over a later `.tapDisabled` event so a tap timeout never downgrades
    /// a user yield (409) to detector unavailable (503).
    fileprivate func activityStop(sinceRealHuman: UInt64) -> InputStop {
        if realHumanCount != sinceRealHuman { return .yieldedToHuman(lastReal) }
        return last?.kind == .tapDisabled ? .detectorUnavailable : .yieldedToHuman(nil)
    }
}

/// One input session. The first stop stays for the rest of the session. A
/// checkpoint before `waitForQuiet()` gives a stop.
///
/// `clientGone` is an argument, not a field: each request of a batch session has
/// its own connection.
final class HumanActivitySession: @unchecked Sendable {
    private let monitor: HumanActivityMonitor
    fileprivate let generation: UInt64
    fileprivate let countAtBegin: UInt64
    fileprivate let realHumanAtBegin: UInt64
    // The lock `monitor.state` guards these fields.
    fileprivate var baseline: UInt64?
    fileprivate var realHumanBaseline: UInt64?
    fileprivate var quietResult: Bool?
    fileprivate var waitInput: HumanInputClass?
    fileprivate var stopped: InputStop?
    private var ended = false
    private var sightCheckedAt = -TimeInterval.infinity

    /// The shortest time between two tests, in the checkpoints of a long step,
    /// that the tap is on and the user session is active.
    static let sightInterval: TimeInterval = 0.25

    fileprivate init(monitor: HumanActivityMonitor, state: HumanActivityMonitor.State) {
        self.monitor = monitor
        self.generation = state.generation
        self.countAtBegin = state.humanCount
        self.realHumanAtBegin = state.realHumanCount
    }

    deinit { end() }

    fileprivate var sawHuman: Bool {
        monitor.state.withLockUnchecked { _ in quietResult ?? true }
    }

    /// The class of the last input of the user in the quiet wait. Nil when there was
    /// none, or when it is not known.
    var inputInWait: HumanInputClass? { monitor.state.withLockUnchecked { _ in waitInput } }

    /// The stop for a session that cannot continue. Call it with the lock.
    fileprivate func brokenStop(_ s: HumanActivityMonitor.State) -> InputStop? {
        if let stopped { return stopped }
        if ended { return .sessionExpired }
        if s.shutDown || !s.alive || s.generation != generation {
            // The user can act and the tap can then exit before a checkpoint.
            // The counts of a different generation tell nothing about this one.
            let human = s.generation == generation
                && s.realHumanCount != realHumanBaseline ?? realHumanAtBegin
            stopped = human ? .yieldedToHuman(s.lastReal) : .detectorUnavailable
        }
        return stopped
    }

    private func stop(_ reason: InputStop) -> InputStop {
        monitor.state.withLockUnchecked { _ in
            let first = stopped ?? reason
            stopped = first
            return first
        }
    }

    /// The first stops of each check. The secure input check can wait for the
    /// main thread, and a shutdown can keep that thread busy. So read the
    /// shutdown flag first: a caller that holds a key can then release it. A read
    /// that does not end in `limit` is a stop, never "secure input is off".
    private func firstStop(limit: TimeInterval, clientGone: () -> Bool) -> InputStop? {
        if clientGone() { return stop(.clientGone) }
        if let stop = monitor.state.withLockUnchecked({ brokenStop($0) }) { return stop }
        switch monitor.secureInputActive(limit) {
        case false?: return nil
        case true?: return stop(.secureInput)
        case nil: return stop(.detectorUnavailable)
        }
    }

    /// The stops that do not come from a human event.
    fileprivate func environmentStop(clientGone: () -> Bool) -> InputStop? {
        if let stop = firstStop(limit: HumanActivityMonitor.secureReadStartLimit, clientGone: clientGone) { return stop }
        if !monitor.userSessionActive() { return stop(.detectorUnavailable) }
        return nil
    }

    /// Call one time before the first input. It blocks up to `policy.maxWait`.
    /// Do not call it on the main thread.
    func waitForQuiet(clientGone: () -> Bool) -> QuietResult {
        monitor.waitForQuiet(self, clientGone: clientGone)
    }

    /// Call at the start of each later step of the session. It has no quiet wait.
    func startStep(clientGone: () -> Bool) -> InputStop? {
        if let stop = environmentStop(clientGone: clientGone) { return stop }
        monitor.recordBlindness(generation: generation)
        return humanStop()
    }

    /// Call immediately before each event that the agent posts. Nil means
    /// continue. The human check is last, so it is the nearest to the post.
    func checkpoint(clientGone: () -> Bool) -> InputStop? {
        if let stop = firstStop(limit: HumanActivityMonitor.secureReadLimit, clientGone: clientGone) { return stop }
        if sightCheckDue() {
            // First, so a session that stopped does not wait for a tap that starts.
            if let stop = humanStop() { return stop }
            if !monitor.userSessionActive() { return stop(.detectorUnavailable) }
            monitor.recordBlindness(generation: generation)
        }
        if let stop = humanStop() { return stop }
        let now = monitor.clock()
        monitor.state.withLockUnchecked { $0.ownInputAt = now }
        return nil
    }

    private func sightCheckDue() -> Bool {
        let now = monitor.clock()
        return monitor.state.withLockUnchecked { _ in
            guard now - sightCheckedAt >= Self.sightInterval else { return false }
            sightCheckedAt = now
            return true
        }
    }

    /// Only the state of the tap: one short lock and no system call.
    func humanStop() -> InputStop? {
        monitor.state.withLockUnchecked { s in
            if let stop = brokenStop(s) { return stop }
            guard let baseline, let realHumanBaseline else { return .detectorUnavailable }
            if baseline != s.humanCount {
                stopped = s.activityStop(sinceRealHuman: realHumanBaseline)
            }
            return stopped
        }
    }

    /// The user acted after the quiet wait, or the tap cannot tell it. It reads the
    /// counts, because a different stop can come first, and that one stays. Call it with
    /// the lock.
    private func humanActed(_ s: HumanActivityMonitor.State) -> Bool {
        switch stopped {
        case .yieldedToHuman, .detectorUnavailable: return true
        default: break
        }
        return s.shutDown || !s.alive || s.generation != generation || s.humanCount != baseline
    }

    /// `humanActed` for the callers with no lock. It stops nothing.
    var humanActive: Bool { monitor.state.withLockUnchecked { humanActed($0) } }

    /// Run `body` only when the user did not act. The hooks for an act that comes at the
    /// same time run after `body`. The tap waits for it, so `body` must return at once, and
    /// it must not use the monitor.
    func unlessHumanActive(_ body: () -> Void) {
        monitor.state.withLockUnchecked { if !humanActed($0) { body() } }
    }

    /// Safe to call more than one time. The last open session starts the linger.
    func end() {
        let first: Bool = monitor.state.withLockUnchecked { _ in
            defer { ended = true }
            return !ended
        }
        if first { monitor.closeSession() }
    }
}

// MARK: - Main thread read

/// Run `read` on the main thread and wait `limit` seconds maximum. Nil means
/// that the main thread did not run it in time. The block owns its box, so a
/// late result goes to that box only, and nobody reads it. A block that did not
/// start before the limit does nothing.
func onMain<T>(limit: TimeInterval, _ read: @escaping () -> T) -> T? {
    if Thread.isMainThread { return read() }
    let box = MainReadBox<T>()
    DispatchQueue.main.async { box.run(read) }
    return box.take(limit)
}

private final class MainReadBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private let done = DispatchSemaphore(value: 0)
    private var value: T?
    private var expired = false

    func run(_ read: () -> T) {
        if lock.withLock({ expired }) { return }
        let result = read()
        lock.withLock { value = result }
        done.signal()
    }

    func take(_ limit: TimeInterval) -> T? {
        let inTime = done.wait(timeout: .now() + limit) == .success
        return lock.withLock {
            expired = true
            return inTime ? value : nil
        }
    }
}

// MARK: - Live event tap

#if !HUMAN_ACTIVITY_NO_TAP

extension HumanActivityMonitor {
    static let shared = HumanActivityMonitor(
        makeTap: { EventTapRunner(onHuman: $0, onExit: $1) },
        systemIdle: { liveSystemIdle() },
        // CarbonEventsCore.h:3056-3057 marks IsSecureEventInputEnabled() not thread safe.
        secureInputActive: { limit in onMain(limit: limit) { IsSecureEventInputEnabled() } },
        userSessionActive: { liveUserSessionActive() },
        inputHeld: { liveInputHeld() })
}

/// Reads two flags of the login session. The lock key is not in the SDK
/// headers. It is absent when the screen is not locked.
private func liveUserSessionActive() -> Bool {
    guard let info = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    let onConsole = info["kCGSSessionOnConsoleKey"] as? Bool ?? false
    let locked = info["CGSSessionScreenIsLocked"] as? Bool ?? false
    return onConsole && !locked
}

/// The seconds since the last keyboard, mouse or tablet event of the hardware
/// sources. The raw value is `kCGAnyInputEventType` (CGEventTypes.h), which
/// Swift does not import.
private func liveSystemIdle() -> TimeInterval? {
    guard let anyInput = CGEventType(rawValue: ~0) else { return nil }
    return CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyInput)
}

/// Gives only names, and stores nothing. `keyState` gives false for a key that is
/// down while secure input is on, but the quiet wait stops for secure input first.
private func liveInputHeld() -> [HeldInput] {
    HeldInput.held(flags: CGEventSource.flagsState(.hidSystemState),
                   keyDown: { CGEventSource.keyState(.hidSystemState, key: $0) },
                   buttonDown: { CGEventSource.buttonState(.hidSystemState, button: $0) })
}

/// The event taps of the system, or none after an error.
private func liveTaps() -> [TapFacts] {
    var count: UInt32 = 0
    guard CGGetEventTapList(0, nil, &count) == .success, count > 0 else { return [] }
    // Room for taps that start between the two calls.
    var list = [CGEventTapInformation](repeating: CGEventTapInformation(), count: Int(count) + 16)
    guard CGGetEventTapList(UInt32(list.count), &list, &count) == .success else { return [] }
    return list.prefix(Int(count)).map {
        TapFacts(process: $0.tappingProcess,
                 isSessionListener: $0.tapPoint == .cgSessionEventTap && $0.options == .listenOnly,
                 enabled: $0.enabled, mask: $0.eventsOfInterest)
    }
}

/// A listen-only session tap on its own thread and run loop. One instance is
/// for one start and one stop.
private final class EventTapRunner: HumanTap, @unchecked Sendable {
    private static let startTimeout: TimeInterval = 2
    private static let maxConsecutiveDisables = 5

    private let onHuman: (HumanInputClass) -> Void
    private let onExit: () -> Void
    private var classifier = HumanClassifier()  // tap thread only
    private var consecutiveDisables = 0         // tap thread only

    private let lock = NSLock()
    private var port: CFMachPort?
    private var runLoop: CFRunLoop?
    private var stopped = false
    private var ended = false

    init(onHuman: @escaping (HumanInputClass) -> Void, onExit: @escaping () -> Void) {
        self.onHuman = onHuman
        self.onExit = onExit
    }

    func start() -> HumanActivityError? {
        guard CGPreflightListenEventAccess() else { return .permissionMissing }
        let ready = DispatchSemaphore(value: 0)
        // The block keeps `self` alive while the callback can run.
        let thread = Thread { self.run(ready: ready) }
        thread.name = "computeruse.human-activity"
        thread.qualityOfService = .userInteractive
        thread.start()
        guard ready.wait(timeout: .now() + Self.startTimeout) == .success else {
            stop()
            return .tapStartTimeout
        }
        return lock.withLock { port == nil ? .tapCreateFailed : nil }
    }

    var finished: Bool { lock.withLock { ended } }

    func ensureEnabled() -> Bool {
        let activePort: CFMachPort? = lock.withLock {
            guard !stopped else { return nil }
            return port
        }
        guard let activePort else { return false }
        if CGEvent.tapIsEnabled(tap: activePort) { return true }
        guard lock.withLock({ !stopped }) else { return false }
        CGEvent.tapEnable(tap: activePort, enable: true)
        return false
    }

    func stop() {
        let (activePort, activeLoop): (CFMachPort?, CFRunLoop?) = lock.withLock {
            stopped = true
            return (port, runLoop)
        }
        // Perform WindowServer Mach IPC and run loop wake outside `lock`.
        if let activePort { CGEvent.tapEnable(tap: activePort, enable: false) }
        guard let activeLoop else { return }
        // A queued block is not lost when the loop does not run yet.
        CFRunLoopPerformBlock(activeLoop, CFRunLoopMode.defaultMode.rawValue) {
            CFRunLoopStop(activeLoop)
        }
        CFRunLoopWakeUp(activeLoop)
    }

    private func stopForFailure() {
        let (activePort, activeLoop): (CFMachPort?, CFRunLoop?) = lock.withLock {
            (port, runLoop)
        }
        if let activePort { CGEvent.tapEnable(tap: activePort, enable: false) }
        if let activeLoop {
            CFRunLoopStop(activeLoop)
        }
    }

    private func run(ready: DispatchSemaphore) {
        defer { lock.withLock { ended = true } }
        // A HID tap needs root, so use the session tap. The head position sees
        // an event before a different tap can remove it.
        guard let newPort = CGEvent.tapCreate(
            tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
            eventsOfInterest: HumanClassifier.mask, callback: humanTapCallback,
            userInfo: Unmanaged.passUnretained(self).toOpaque())
        else {
            ready.signal()
            return
        }
        defer { CFMachPortInvalidate(newPort) }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, newPort, 0),
              let loop = CFRunLoopGetCurrent() else {
            ready.signal()
            return
        }
        CFRunLoopAddSource(loop, source, .defaultMode)
        defer { CFRunLoopRemoveSource(loop, source, .defaultMode) }
        CGEvent.tapEnable(tap: newPort, enable: true)
        let seesAll = TapFacts.sees(liveTaps(), process: getpid(), mask: HumanClassifier.mask)
        let tapEnabled = CGEvent.tapIsEnabled(tap: newPort)

        let started: Bool = lock.withLock {
            guard !stopped, seesAll, tapEnabled else { return false }
            port = newPort
            runLoop = loop
            return true
        }
        ready.signal()
        guard started else { return }

        CFRunLoopRun()

        let expected: Bool = lock.withLock {
            port = nil
            runLoop = nil
            return stopped
        }
        if !expected { onExit() }
    }

    fileprivate func handle(type: CGEventType, event: CGEvent) {
        let disabled = type == .tapDisabledByTimeout || type == .tapDisabledByUserInput
        let kind = classifier.classify(event: event, type: type, now: HumanActivityMonitor.uptime())
        // Record first, so a checkpoint never sees a gap with no notice.
        if let kind { onHuman(kind) }
        if disabled {
            consecutiveDisables += 1
            if consecutiveDisables > Self.maxConsecutiveDisables {
                // Fail closed cleanly by exiting the tap run loop so `onExit()` runs.
                stopForFailure()
                return
            }
            _ = ensureEnabled()
        } else {
            consecutiveDisables = 0
        }
    }
}

private func humanTapCallback(proxy: CGEventTapProxy, type: CGEventType, event: CGEvent,
                              userInfo: UnsafeMutableRawPointer?) -> Unmanaged<CGEvent>? {
    if let userInfo {
        Unmanaged<EventTapRunner>.fromOpaque(userInfo).takeUnretainedValue()
            .handle(type: type, event: event)
    }
    return Unmanaged.passUnretained(event)
}

#endif
