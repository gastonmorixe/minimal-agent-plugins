import AppKit
import CoreGraphics
import Foundation

// Checks of the pure logic and of the session rules, with a fake tap. Build
// with `-parse-as-library -D HUMAN_ACTIVITY_NO_TAP`: the binary then has no
// event tap code.

#if !HUMAN_ACTIVITY_NO_TAP
#error("Build the tests with -D HUMAN_ACTIVITY_NO_TAP")
#endif

// Stand-ins for the parts of the helper that Safety.swift and Paths.swift name.
// The real files need the Accessibility and window APIs, which this binary must not have.
enum SecureField {
    static func logBody(_ body: [String: Any]) -> [String: Any] { body }
}
enum Bridge {
    static let defaultTimeout: TimeInterval = 10
}
enum Geometry {
    static func onDisplay(_ p: CGPoint, displays: [CGRect]) -> Bool { displays.contains { $0.contains(p) } }
}
func activeDisplayBounds() -> [CGRect] { [] }
/// InputSessionStore.swift reads only this value.
enum InputService {
    static let focusWatch: TimeInterval = 0.5
}

private final class FakeTap: HumanTap {
    static let lock = NSLock()
    static var running = 0
    static var maxRunning = 0
    static var starts = 0

    let onHuman: (HumanInputClass) -> Void
    let onExit: () -> Void
    var startError: HumanActivityError?
    var enabled = true
    var finished = false
    var onStart: () -> Void = {}
    private var isRunning = false

    init(_ onHuman: @escaping (HumanInputClass) -> Void, _ onExit: @escaping () -> Void) {
        self.onHuman = onHuman
        self.onExit = onExit
    }

    func start() -> HumanActivityError? {
        onStart()
        if let startError { return startError }
        Self.lock.withLock {
            isRunning = true
            Self.starts += 1
            Self.running += 1
            Self.maxRunning = max(Self.maxRunning, Self.running)
        }
        return nil
    }

    func ensureEnabled() -> Bool {
        defer { enabled = true }
        return enabled
    }

    func stop() {
        Self.lock.withLock {
            if isRunning { Self.running -= 1 }
            isRunning = false
        }
    }
}

private extension HumanActivitySession {
    /// The short forms for a client that stays connected.
    func quiet() -> QuietResult { waitForQuiet(clientGone: { false }) }
    func check() -> InputStop? { checkpoint(clientGone: { false }) }
}

private extension InputSessionStore {
    /// The short form for a request with no time limit.
    func input<T>(id: String?, needsSameFocus: Bool, clientGone: @escaping () -> Bool,
                  body: (InputCall) -> T) -> Result<T, InputStop> {
        input(id: id, needsSameFocus: needsSameFocus, endsAt: .infinity, clientGone: clientGone, body: body)
    }
}

private let ready = QuietResult.ready(humanSeen: false)
private let readySeen = QuietResult.ready(humanSeen: true)

/// A monitor, a held button and a store with a fake clock. A sleep moves the
/// clock and calls `onSleep`. `advance` runs the timers of the store.
private final class Rig {
    var now: TimeInterval = 100
    var tap: FakeTap?
    var startError: HumanActivityError?
    var secure = false
    /// Read `secure` on the main queue, as the helper does.
    var mainHop = false
    var userActive = true
    var inputHeld: [HeldInput] = []
    var onSleep: () -> Void = {}
    var onStart: () -> Void = {}
    var ups: [CGPoint] = []
    var timers: [(at: TimeInterval, run: () -> Void)] = []
    lazy var button = HeldButton { [unowned self] _ in { self.ups.append($0) } }
    lazy var store = InputSessionStore(
        monitor: monitor, held: button, clock: { [unowned self] in now },
        schedule: { [unowned self] delay, block in timers.append((now + delay, block)) })
    /// The rules do not depend on these values. `lingers()` tests the real ones.
    var policy = QuietPolicy(quietPeriod: 2, maxWait: 5)
    var linger: TimeInterval = 0
    var idle: TimeInterval?
    lazy var monitor = HumanActivityMonitor(
        policy: policy, linger: linger,
        makeTap: { [unowned self] human, exit in
            let t = FakeTap(human, exit)
            t.startError = startError
            t.onStart = onStart
            tap = t
            return t
        },
        clock: { [unowned self] in now },
        sleep: { [unowned self] in now += $0; onSleep() },
        schedule: { [unowned self] delay, block in timers.append((now + delay, block)) },
        systemIdle: { [unowned self] in idle },
        secureInputActive: { [unowned self] limit in
            mainHop ? onMain(limit: limit) { self.secure } : secure
        },
        userSessionActive: { [unowned self] in userActive },
        inputHeld: { [unowned self] in inputHeld })

    func advance(_ seconds: TimeInterval) {
        let end = now + seconds
        while let i = timers.indices.filter({ timers[$0].at <= end }).min(by: { timers[$0].at < timers[$1].at }) {
            let timer = timers.remove(at: i)
            now = max(now, timer.at)
            timer.run()
        }
        now = end
    }

    func openBatch() -> String {
        guard case .success(let o) = store.begin(clientGone: { false }) else { fatalError("batch failed") }
        return o.id
    }

    /// A mouse down step. True when the down was posted.
    @discardableResult
    func down(_ id: String?) -> Bool {
        let r = store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
            call.checkpoint() == nil
                && button.press(owner: call.owner, button: .left, at: CGPoint(x: 1, y: 2)) { true }
        }
        return (try? r.get()) ?? false
    }

    /// The stop of an empty input step, or nil.
    func step(_ id: String?, sameFocus: Bool = false, gone: @escaping () -> Bool = { false }) -> InputStop? {
        switch store.input(id: id, needsSameFocus: sameFocus, clientGone: gone, body: { $0.checkpoint() }) {
        case .success(let stop): return stop
        case .failure(let stop): return stop
        }
    }

    func read(_ id: String, _ body: () -> Void = {}) -> InputStop? {
        read(id: id, gone: { false }, body)
    }

    func read(id: String, gone: @escaping () -> Bool, _ body: () -> Void = {}) -> InputStop? {
        if case .failure(let stop) = store.read(id: id, clientGone: gone, body: body) { return stop }
        return nil
    }

    func open() -> HumanActivitySession {
        guard case .success(let s) = monitor.begin() else { fatalError("begin failed") }
        return s
    }
}

@main
enum HumanActivityTests {
    static var passed = 0
    static var failed = 0

    static func check(_ name: String, _ ok: Bool) {
        if ok { passed += 1 } else { failed += 1; print("FAIL \(name)") }
    }

    static func main() {
        let args = CommandLine.arguments
        if args.count == 3, args[1] == "--peer" { exit(peerServer(path: args[2])) }
        if args.count == 3, args[1] == "--quit" { quitProbe(args[2]) }
        if args.count == 2, args[1] == "--json" { jsonProbe() }
        if args.count == 3, args[1] == "--log" { logProbe(args[2]) }
        classifier()
        policy()
        sessions()
        lingers()
        parallel()
        speed()
        defects()
        heldInput()
        stopClass()
        held()
        store()
        expiry()
        releases()
        humanRelease()
        humanRace()
        shutdownWait()
        singleLimit()
        textTime()
        socket()
        lostReader()
        blindStep()
        actWithOtherStop()
        stateBeforeAct()
        shutdownDuringTapStartStopsFreshTap()
        humanEventThenTapDisabledYieldsToHuman()
        humanEventThenTapExitYieldsToHuman()
        mainThreadShutdown()
        busyMainThread()
        focusMoves()
        quits()
        json()
        actionLog()
        print("\(passed) passed, \(failed) failed")
        exit(failed == 0 ? 0 : 1)
    }

    static func classifier() {
        var c = HumanClassifier()
        for t in HumanClassifier.eventTypes {
            check("tagged \(t.rawValue) is ignored",
                  c.classify(type: t, userData: agentEventTag, dx: 500, dy: 500, now: 0) == nil)
            check("mask has \(t.rawValue)", HumanClassifier.mask & (1 << t.rawValue) != 0)
        }
        for t in [CGEventType.keyDown, .keyUp] {
            check("key class", c.classify(type: t, userData: 0, now: 0) == .key)
        }
        // Volume up, down and mute, brightness up and down, then F14 to F18.
        let system: Set<Int64> = [0x48, 0x49, 0x4A, 0x90, 0x91, 0x6B, 0x71, 0x6A, 0x40, 0x4F]
        for code in Int64(0)...0xFF {
            check("key \(code) alone", HumanClassifier.isSystemKey(code, flags: []) == system.contains(code))
            check("key \(code) with Fn and Caps Lock",
                  HumanClassifier.isSystemKey(code, flags: [.maskSecondaryFn, .maskAlphaShift]) == system.contains(code))
        }
        for flag in [CGEventFlags.maskCommand, .maskAlternate, .maskControl, .maskShift] {
            check("a system key with modifier \(flag.rawValue) is the user",
                  system.allSatisfy { !HumanClassifier.isSystemKey($0, flags: [flag, .maskSecondaryFn]) })
        }
        for t in [CGEventType.keyDown, .keyUp] {
            check("a system key is not the user", c.classify(type: t, userData: 0, systemKey: true, now: 0) == nil)
        }
        check("a modifier is always the user",
              c.classify(type: .flagsChanged, userData: 0, systemKey: true, now: 0) == .modifier)
        check("modifier class", c.classify(type: .flagsChanged, userData: 0, now: 0) == .modifier)
        check("click class", c.classify(type: .leftMouseDown, userData: 0, now: 0) == .click)
        check("scroll class", c.classify(type: .scrollWheel, userData: 0, now: 0) == .scroll)
        check("a different tag is human", c.classify(type: .keyDown, userData: 1, now: 0) == .key)
        for t in [CGEventType.tapDisabledByTimeout, .tapDisabledByUserInput] {
            check("disabled tap is human",
                  c.classify(type: t, userData: agentEventTag, now: 0) == .tapDisabled)
        }

        c = HumanClassifier()
        check("11 pt is not human", c.classify(type: .mouseMoved, userData: 0, dx: 11, now: 1) == nil)
        check("the sum gets to 12 pt", c.classify(type: .mouseMoved, userData: 0, dx: 1, now: 1.1) == .move)
        check("the sum starts again", c.classify(type: .mouseMoved, userData: 0, dx: 11, now: 1.2) == nil)
        check("a pause resets the sum", c.classify(type: .mouseMoved, userData: 0, dx: 11, now: 2) == nil)
        c = HumanClassifier()
        var noise = false
        for i in 0..<200 where c.classify(type: .mouseMoved, userData: 0, dx: i % 2 == 0 ? 1 : -1,
                                          now: Double(i) * 0.01) != nil { noise = true }
        check("sensor noise is not human", !noise)
        check("a drag of 12 pt is human",
              c.classify(type: .leftMouseDragged, userData: 0, dy: -12, now: 2) == .move)
        c = HumanClassifier()
        _ = c.classify(type: .mouseMoved, userData: agentEventTag, dx: 11, now: 0)
        check("an agent move is not in the sum",
              c.classify(type: .mouseMoved, userData: 0, dx: 1, now: 0) == nil)
    }

    static func policy() {
        let p = QuietPolicy(quietPeriod: 2, maxWait: 10)
        check("the maximum wait is 5 s", QuietPolicy().maxWait == 5)
        func d(_ times: [Double], since: Double = 0, start: Double = 0, now: Double) -> QuietDecision {
            p.decide(events: times.map { HumanEvent(time: $0, kind: .key) },
                     observedSince: since, waitStart: start, now: now)
        }
        check("no event, start", d([], now: 0) == .waitForQuiet(remaining: 2))
        check("no event, 2 s", d([], now: 2) == .proceed)
        check("event at 1, now 2", d([1], now: 2) == .waitForQuiet(remaining: 1))
        check("event at 1, now 3", d([1], now: 3) == .proceed)
        check("the order has no effect", d([3, 1], now: 4) == .waitForQuiet(remaining: 1))
        check("active at the maximum", d([9.5], now: 10) == .yield)
        check("S2 yield when quiet cannot come in time", d([8.1], now: 8.2) == .yield)
        check("S2 wait when quiet can come in time", d([8], now: 9) == .waitForQuiet(remaining: 1))
        check("quiet at the maximum", d([8], now: 10) == .proceed)
        check("nested call, already quiet", d([], since: 0, start: 50, now: 50) == .proceed)
        check("event in the future waits", d([5], now: 4) == .waitForQuiet(remaining: 3))
    }

    static func sessions() {
        for (error, stop) in [(HumanActivityError.permissionMissing, InputStop.permissionMissing),
                              (.tapCreateFailed, .detectorUnavailable)] {
            let r = Rig()
            r.startError = error
            if case .failure(let e) = r.monitor.begin() { check("begin gives \(stop)", e == stop) }
            else { check("begin gives \(stop)", false) }
            r.startError = nil
            r.open().end()
        }

        var r = Rig()
        var s = r.open()
        check("stop before the quiet wait", s.check() != nil)
        check("quiet wait", s.quiet() == ready && r.now >= 102 && r.now < 102.1)
        check("continue", s.check() == nil)
        let inner = r.open()
        let before = r.now
        check("a nested wait is free", inner.quiet() == ready && r.now == before)
        inner.end()
        inner.end()
        check("the outer session stays open", s.check() == nil)
        r.tap?.onHuman(.key)
        check("yield after a human event", s.check() == .yieldedToHuman(.key))
        r.now += 60
        check("the yield stays", s.check() == .yieldedToHuman(.key) && s.quiet() == .stop(.yieldedToHuman(.key)))
        let old = r.tap
        s.end()
        check("no event is kept after end", !r.monitor.keepsEvent)
        old?.onHuman(.key)
        check("S1 a late callback stores nothing", !r.monitor.keepsEvent)
        s = r.open()
        check("a new tap for a new call", r.tap !== old)
        check("quiet again", s.quiet() == ready)
        old?.onHuman(.key)
        check("an event of an old tap is ignored", s.check() == nil)
        r.tap?.onExit()
        check("stop when the tap dies", s.check() == .detectorUnavailable)
        let next = r.open()
        check("a new tap after a dead one", next.quiet() == ready)
        check("the session of the dead tap stops", s.check() == .detectorUnavailable)
        s.end()
        check("the new session stays open", next.check() == nil)
        next.end()
        check("stop after end", next.check() == .sessionExpired)

        r = Rig()
        s = r.open()
        r.onSleep = { r.tap?.onHuman(.move) }
        let start = r.now
        check("active user: yield when 5 s cannot be enough",
              s.quiet() == .stop(.yieldedToHuman(.move)) && r.now - start > 3 && r.now - start < 3.2)
        s.end()

        r = Rig()
        s = r.open()
        r.now += 5
        r.tap?.enabled = false
        let t = r.now
        check("a disabled tap restarts the quiet period", s.quiet() == readySeen && r.now - t >= 2)
        r.tap?.enabled = false
        check("a disabled tap is not a human", s.startStep(clientGone: { false }) == .detectorUnavailable)
        s.end()

        r = Rig()
        do { _ = r.open() }
        check("a lost session stops the tap", FakeTap.running == 0)

        r = Rig()
        s = r.open()
        _ = s.quiet()
        r.monitor.shutDown()
        check("shutdown stops a session", s.check() == .detectorUnavailable)
        s.end()
        if case .failure(.detectorUnavailable) = r.monitor.begin() {} else { check("no session after shutdown", false) }
    }

    /// The tap stays on after the last session, with the real quiet period.
    static func lingers() {
        let quiet = QuietPolicy.defaultQuietPeriod
        func rig(idle: TimeInterval) -> Rig {
            let r = Rig()
            r.policy = QuietPolicy()
            r.linger = 60
            r.idle = idle
            _ = r.store  // sets the activity hook
            return r
        }
        /// The result and the time of the quiet wait of `s`.
        func wait(_ r: Rig, _ s: HumanActivitySession) -> (QuietResult, TimeInterval) {
            let start = r.now
            return (s.quiet(), r.now - start)
        }
        func near(_ got: (QuietResult, TimeInterval), _ time: TimeInterval) -> Bool {
            got.0 == ready && got.1 >= time - 0.0001 && got.1 < time + 0.01
        }

        var r = rig(idle: 10)
        var s = r.open()
        let first = r.tap
        check("linger: a first call watches the quiet period, also with an idle user", near(wait(r, s), quiet) && s.check() == nil)
        s.end()
        check("linger: the tap stays on after the session", FakeTap.running == 1)
        r.advance(1)
        r.idle = 0.98  // the event that the agent posted after its last checkpoint
        s = r.open()
        check("linger: a second call with an idle user has no wait", wait(r, s) == (ready, 0) && s.check() == nil)
        check("linger: the second call uses the same tap", r.tap === first && FakeTap.running == 1)
        r.tap?.onHuman(.key)
        check("linger: human input during the input stops it", s.check() == .yieldedToHuman(.key))
        s.end()

        r.advance(1)
        r.idle = 0.1
        s = r.open()
        check("linger: input that the tap did not see is human", near(wait(r, s), quiet) && s.check() == nil)
        s.end()
        r.idle = nil

        r.advance(1)
        let due = r.timers.filter { $0.at <= r.now }.count
        r.tap?.onHuman(.click)
        check("linger: an event between sessions runs no hook", r.timers.filter { $0.at <= r.now }.count == due)
        r.advance(0.1)
        s = r.open()
        check("linger: a call 0.1 s after an event waits for the rest", near(wait(r, s), quiet - 0.1) && s.check() == nil)
        s.end()
        r.advance(59.9)
        check("linger: an old timer does not stop the tap", FakeTap.running == 1 && r.monitor.keepsEvent)
        r.advance(0.2)
        check("linger: the tap stops after 60 s and keeps no data", FakeTap.running == 0 && !r.monitor.keepsEvent)

        r.idle = 0.1
        s = r.open()
        check("linger: a new tap does not use the system idle time", r.tap !== first && near(wait(r, s), quiet))
        r.advance(100)
        check("linger: no timer stops the tap of an open session", FakeTap.running == 1 && s.check() == nil)
        s.end()

        // The live defect: the user pressed a key 0.1 s before the tap started, and
        // macOS still gave an idle time of 0.5 s, because it renews that value late.
        let stale = rig(idle: 0.5)
        let late = stale.open()
        let watched = wait(stale, late)
        check("linger: a new tap watches the full quiet period itself", near(watched, quiet) && late.check() == nil)
        late.end()
        stale.advance(60)

        // The same late idle time while the tap is on.
        let warm = rig(idle: 10)
        func call() -> (QuietResult, TimeInterval) {
            let session = warm.open()
            let got = wait(warm, session)
            check("linger: a permit after the wait", session.check() == nil)
            session.end()
            return got
        }
        _ = call()
        warm.advance(2)
        warm.idle = 0.5
        check("linger: input that the tap did not see 0.5 s ago waits the full quiet period", near(call(), quiet))
        warm.advance(2)
        warm.idle = 3
        check("linger: old input that the tap did not see has no wait", call() == (ready, 0))
        warm.advance(2)
        warm.tap?.onHuman(.key)
        warm.advance(0.6)
        warm.idle = 0.6
        check("linger: input that the tap saw 0.6 s ago has no wait", call() == (ready, 0))
        warm.advance(0.3)
        warm.idle = 0.25  // the event that the agent posted after its last checkpoint
        check("linger: an event of the agent has no wait", call() == (ready, 0))
        warm.advance(60)

        // A tap that died or was disabled in the linger.
        for name in ["dead", "disabled"] {
            let old = r.tap
            if name == "dead" { old?.onExit() } else { old?.enabled = false }
            s = r.open()
            check("linger: a new tap after a \(name) one", r.tap !== old && FakeTap.running == 1 && near(wait(r, s), quiet))
            s.end()
        }
        r.store.shutDown()
        r.advance(0)
        check("linger: a shutdown stops the tap", FakeTap.running == 0)

        r = rig(idle: 0)
        s = r.open()
        r.onSleep = { r.tap?.onHuman(.move) }
        let active = wait(r, s)
        check("linger: an active user gives a yield before 5 s",
              active.0 == .stop(.yieldedToHuman(.move)) && active.1 > 5 - quiet && active.1 < 5.2 - quiet)
        s.end()
        r.advance(60)
        check("linger: no tap stays", FakeTap.running == 0)
    }

    static func parallel() {
        FakeTap.maxRunning = 0
        FakeTap.starts = 0
        let m = HumanActivityMonitor(policy: QuietPolicy(quietPeriod: 0, maxWait: 1), linger: 0,
                                     makeTap: { FakeTap($0, $1) }, secureInputActive: { _ in false },
                                     userSessionActive: { true }, inputHeld: { [] })
        let lock = NSLock()
        var bad = 0
        DispatchQueue.concurrentPerform(iterations: 2000) { _ in
            guard case .success(let s) = m.begin() else { lock.withLock { bad += 1 }; return }
            if s.quiet() != ready || s.check() != nil { lock.withLock { bad += 1 } }
            s.end()
        }
        check("parallel sessions continue", bad == 0)
        check("one tap at a time", FakeTap.maxRunning == 1)
        check("no tap stays", FakeTap.running == 0)
    }

    static func defects() {
        // C1
        var r = Rig()
        var s = r.open()
        var gone = false
        r.onSleep = { if r.now > 101 { gone = true } }
        check("C1 client gone in the wait",
              s.waitForQuiet(clientGone: { gone }) == .stop(.clientGone) && r.now < 101.1)
        gone = false
        check("C1 client gone stays", s.check() == .clientGone)
        s.end()
        r = Rig()
        var posts = 0
        let result = r.store.input(id: nil, needsSameFocus: false, clientGone: { posts == 1 }) { call in
            for _ in 0..<3 where call.checkpoint() == nil { posts += 1 }
            return call.stopped
        }
        check("C1 client gone between two posts", posts == 1 && (try? result.get()) == .clientGone)

        // W1
        r = Rig()
        s = r.open()
        _ = s.quiet()
        r.secure = true
        check("W1 secure input after the wait", s.check() == .secureInput)
        s.end()
        let starts = FakeTap.starts
        if case .failure(.secureInput) = r.monitor.begin() {} else { check("secure input before begin", false) }
        check("no tap starts in secure input", FakeTap.starts == starts)
        r = Rig()
        s = r.open()
        r.onSleep = { r.secure = true }
        check("secure input in the wait stops at once", s.quiet() == .stop(.secureInput) && r.now < 100.1)
        s.end()
        check("secure input names both causes", InputStop.secureInput.message.contains("password field")
              && InputStop.secureInput.message.contains("Secure Keyboard Entry"))
        check("the 403 names Input Monitoring",
              InputStop.permissionMissing.json()["missing"] as? String == "input_monitoring")

        // W2
        let all = HumanClassifier.mask
        func tap(_ mask: CGEventMask, pid: pid_t = 7, session: Bool = true, on: Bool = true) -> TapFacts {
            TapFacts(process: pid, isSessionListener: session, enabled: on, mask: mask)
        }
        func sees(_ taps: [TapFacts]) -> Bool { TapFacts.sees(taps, process: 7, mask: all) }
        let noKeys = all & ~(1 << CGEventType.keyDown.rawValue)
        check("W2 a full mask", sees([tap(all), tap(noKeys, pid: 8)]))
        check("W2 more bits than the mask", sees([tap(~0)]))
        check("W2 a cleared bit", !sees([tap(noKeys)]))
        check("W2 a full old tap does not hide it", !sees([tap(all), tap(noKeys)]))
        check("W2 no own tap", !sees([]) && !sees([tap(all, pid: 8)]) && !sees([tap(all, session: false)]))
        check("W2 only a disabled tap", !sees([tap(all, on: false)]))

        // W3
        r = Rig()
        r.userActive = false
        if case .failure(.detectorUnavailable) = r.monitor.begin() {} else { check("W3 locked at begin", false) }
        r.userActive = true
        s = r.open()
        _ = s.quiet()
        r.userActive = false
        check("W3 locked at a step", s.startStep(clientGone: { false }) == .detectorUnavailable)
        s.end()

        // W5
        r = Rig()
        s = r.open()
        r.onSleep = { if r.now < 100.5 { r.tap?.onHuman(.click) } }
        check("W5 humanSeen", s.quiet() == readySeen && s.check() == nil)
        s.end()
        for sameFocus in [true, false] {
            r = Rig()
            r.onSleep = { if r.now < 100.5 { r.tap?.onHuman(.click) } }
            check("W5 a call after a focus change, \(sameFocus)",
                  r.step(nil, sameFocus: sameFocus) == (sameFocus ? .yieldedToHuman(.click) : nil))
        }
        r = Rig()
        r.inputHeld = [.command]
        s = r.open()
        check("W5 a held key or button is active", s.quiet() == .stop(.inputHeld([.command])) && s.check() != nil)
        s.end()
        r = Rig()
        r.inputHeld = [.leftButton]
        r.onSleep = { if r.now > 101 { r.inputHeld = [] } }
        s = r.open()
        check("W5 wait after the user lets go", s.quiet() == readySeen && r.now >= 103)
        s.end()

        // W6
        r = Rig()
        s = r.open()
        _ = s.quiet()
        check("W6 a second wait has no delay", s.quiet() == ready && r.now < 102.1)
        r.tap?.onHuman(.key)
        r.now += 10
        check("W6 a second wait does not forgive input", s.quiet() == .stop(.yieldedToHuman(.key)))
        s.end()

        // S4
        r = Rig()
        r.startError = .tapStartTimeout
        _ = r.monitor.begin()
        r.startError = nil
        let stuck = r.tap
        if case .failure(.detectorUnavailable) = r.monitor.begin() {} else { check("S4 refuse", false) }
        check("S4 no new tap while a thread is stuck", r.tap === stuck)
        stuck?.finished = true
        r.open().end()
        check("S4 a new tap after the thread ends", r.tap !== stuck)
    }

    /// Which flags, keys and buttons count as held.
    static func heldInput() {
        func held(_ flags: CGEventFlags, keys: Set<CGKeyCode> = [], buttons: [CGMouseButton] = []) -> [HeldInput] {
            HeldInput.held(flags: flags, keyDown: { keys.contains($0) }, buttonDown: { buttons.contains($0) })
        }
        // The flags of the live defect: Fn (0x800000) and 0x100, with no key down.
        let stale = CGEventFlags(rawValue: 0x800100)
        check("Fn flag with no key down is not held", held(stale).isEmpty)
        check("Fn flag with a different key down is not held", held(stale, keys: [0x00, 0x39]).isEmpty)
        check("the Fn key is held", held(stale, keys: [0x3F]) == [.fn])
        check("an arrow key that is down is only a key", held([.maskSecondaryFn, .maskNumericPad], keys: [0x7B]) == [.key])
        check("F3 as Mission Control is only a key", held(stale, keys: [0xA0]) == [.key])
        check("each other key of the Fn flag is only a key", HeldInput.fnKeys.allSatisfy { held(stale, keys: [$0]) == [.key] })
        // Brightness, volume and mute, also as F14 to F18, can be held during a call.
        for code in [0x48, 0x49, 0x4A, 0x90, 0x91, 0x6B, 0x71, 0x6A, 0x40, 0x4F] as [CGKeyCode] {
            check("the system key \(code) that is down is not held", held(stale, keys: [code]).isEmpty)
        }
        check("two other keys give one entry", held(stale, keys: [0x7B, 0x7C]) == [.key])
        check("Fn and a different key are two entries", held(stale, keys: [0x3F, 0x7B]) == [.fn, .key])
        check("no key code is two times in the Fn list", Set(HeldInput.fnKeys).count == HeldInput.fnKeys.count)

        // `keyState` can miss a right key, so the flag alone counts.
        for (flag, name) in [(CGEventFlags.maskCommand, HeldInput.command), (.maskShift, .shift),
                             (.maskAlternate, .option), (.maskControl, .control)] {
            check("\(name) counts with no key state", held(flag) == [name])
            check("\(name) counts next to a stale Fn flag", held(flag.union(stale)) == [name])
        }
        // The device bits of the left and the right Shift key (IOLLEvent.h).
        check("two keys of one modifier give one name",
              held(CGEventFlags(rawValue: 0x20106), keys: [0x38, 0x3C]) == [.shift])
        check("Caps Lock is not held", held(.maskAlphaShift, keys: [0x39]).isEmpty)
        for (button, name) in [(CGMouseButton.left, HeldInput.leftButton), (.right, .rightButton), (.center, .middleButton)] {
            check("\(name) is held", held([], buttons: [button]) == [name])
            check("\(name) is held next to a stale Fn flag", held(stale, buttons: [button]) == [name])
        }

        // The result of the quiet wait.
        var r = Rig()
        r.inputHeld = held(stale)
        var s = r.open()
        check("a stale Fn flag does not stop the input", s.quiet() == ready && s.check() == nil)
        r.tap?.onHuman(.key)
        check("a key still stops the input after a stale Fn flag", s.check() != nil)
        s.end()
        r = Rig()
        r.inputHeld = held(stale, keys: [0x3F])
        s = r.open()
        check("a real Fn hold stops the input", s.quiet() == .stop(.inputHeld([.fn])) && s.check() != nil)
        s.end()
        r = Rig()
        r.inputHeld = [.fn]
        // The user releases the key, but continues to move the mouse.
        r.onSleep = {
            guard r.now > 102 else { return }
            r.inputHeld = []
            r.tap?.onHuman(.move)
        }
        s = r.open()
        check("a key that went up in the wait has no name in the stop", s.quiet() == .stop(.yieldedToHuman(.move)))
        s.end()

        let one = InputStop.inputHeld([.fn])
        check("the stop names the Fn key", one.message
              == "input stopped because the Fn key counts as held. Ask the user to press and release it")
        let other = InputStop.inputHeld([.key])
        check("the stop does not tell which other key", other.message
              == "input stopped because a key counts as held. Ask the user to press and release it"
              && other.json()["held"] as? [String] == ["key"])
        check("the stop has the code and the name", one.status == 409 && one.code == "yielded_to_human"
              && one.json()["held"] as? [String] == ["fn"] && one.json()["userInput"] as? String == "held")
        check("the stop names two and three", HeldInput.message([.shift, .leftButton])
              == "input stopped because the Shift key and the left mouse button count as held. Ask the user to press and release them"
              && HeldInput.message([.command, .shift, .option]).contains("the Command key, the Shift key and the Option key count"))
    }

    /// A stop has the class of the last real input, and no more.
    static func stopClass() {
        for (kind, name, label) in [
            (HumanInputClass.move, "pointer_move", "pointer move"), (.click, "click", "click"),
            (.scroll, "scroll", "scroll"), (.key, "key", "key"), (.modifier, "modifier", "modifier key"),
            (.held, "held", "held key or button"), (nil, "unknown", "unknown"),
        ] as [(HumanInputClass?, String, String)] {
            let stop = InputStop.yieldedToHuman(kind)
            check("\(name): the text of the stop", stop.message
                  == "input stopped because the user is active. Last input of the user: \(label)")
            check("\(name): the fields of the stop", stop.json()["userInput"] as? String == name
                  && Set(stop.json().keys) == ["ok", "code", "error", "completed", "userInput", "hint"])
        }
        check("only a stop for the user has a class", InputStop.secureInput.json()["userInput"] == nil
              && InputStop.detectorUnavailable.json()["hint"] == nil)

        var r = Rig()
        var s = r.open()
        _ = s.quiet()
        r.tap?.onHuman(.click)
        r.tap?.onHuman(.modifier)
        r.tap?.onHuman(.tapDisabled)
        check("the last real input is named", s.check() == .yieldedToHuman(.modifier))
        s.end()

        // An input before the session is not the cause of a stop in it.
        r = Rig()
        r.linger = 60
        r.open().end()
        r.tap?.onHuman(.scroll)
        r.now += 10
        s = r.open()
        r.onSleep = { if r.now < 111 { r.tap?.onHuman(.tapDisabled) } }
        r.tap?.onHuman(.tapDisabled)
        check("an old input is not named", s.quiet() == readySeen && s.inputInWait == nil)
        s.end()
        r.advance(60)
        check("the class goes away with the tap", FakeTap.running == 0 && !r.monitor.keepsEvent)
    }

    static func held() {
        var ups: [CGPoint] = []
        let b = HeldButton { _ in { ups.append($0) } }
        let p = CGPoint(x: 1, y: 1), q = CGPoint(x: 5, y: 5)
        var posts = 0
        check("press", b.press(owner: "a", button: .left, at: p) { posts += 1; return true })
        check("no second press", !b.press(owner: "a", button: .left, at: p) { posts += 1; return true } && posts == 1)
        check("a different owner", !b.move(owner: "b", to: q) { _ in posts += 1 } && !b.release(owner: "b") && posts == 1)
        check("move", b.move(owner: "a", to: q) { _ in posts += 1 } && posts == 2)
        check("one release at the last point", b.release(owner: "a") && !b.release(owner: "a") && ups == [q])
        check("no move after the release", !b.move(owner: "a", to: p) { _ in posts += 1 } && posts == 2)
        _ = b.press(owner: "a", button: .left, at: p) { true }
        b.close()
        b.close()
        check("close releases one time", ups == [q, p])
        check("no press after close", !b.press(owner: "a", button: .left, at: p) { posts += 1; return true } && posts == 2)

        // S2
        let e = HeldButton { _ in { ups.append($0) } }
        check("S2 no hold when the event is nil", !e.press(owner: "a", button: .left, at: p) { false }
              && !e.release(owner: "a") && ups == [q, p])
        // N5
        var moved: CGMouseButton?
        _ = e.press(owner: "a", button: .right, at: p) { true }
        check("N5 a move gives the held button", e.move(owner: "a", to: q) { moved = $0 } && moved == .right)
        check("isHeld", e.isHeld() && e.isHeld(by: "a") && !e.isHeld(by: "b"))
        e.close()
        check("isHeld after the release", !e.isHeld() && !e.isHeld(by: "a"))

        // The up event comes before the down.
        let none = HeldButton { _ in nil }
        posts = 0
        check("no down when macOS makes no up", !none.press(owner: "a", button: .left, at: p) { posts += 1; return true }
              && posts == 0 && !none.isHeld())

        var count = 0
        let c = HeldButton { _ in { _ in count += 1 } }
        for _ in 0..<200 {
            _ = c.press(owner: "a", button: .left, at: p) { true }
            DispatchQueue.concurrentPerform(iterations: 8) { _ in c.release(owner: "a") }
        }
        check("parallel releases give one up", count == 200)
    }

    static func store() {
        var r = Rig()
        let id = r.openBatch()
        check("a 128 bit id", id.count == 32)
        let t = r.now
        check("steps have no quiet wait", r.step(id) == nil && r.step(id, sameFocus: true) == nil && r.now == t)
        check("an unknown id", r.step("x") == .sessionExpired && r.read("x") == .sessionExpired)
        r.store.end(id: "x")
        check("an unknown end has no effect", r.step(id) == nil)
        r.store.end(id: id)
        r.store.end(id: id)
        check("a double end stops the tap one time", FakeTap.running == 0)
        let starts = FakeTap.starts
        check("no new session for an old id", r.step(id) == .sessionExpired && FakeTap.starts == starts)

        r = Rig()
        var b = r.openBatch()
        r.tap?.onHuman(.key)
        check("human input between steps", r.step(b) == .yieldedToHuman(.key) && FakeTap.running == 0)

        r = Rig()
        r.onSleep = { if r.now < 100.5 { r.tap?.onHuman(.click) } }
        guard case .success(let opened) = r.store.begin(clientGone: { false }) else { return check("begin", false) }
        check("begin gives humanSeen", opened.humanSeen)
        check("a first click after a focus change", r.step(opened.id, sameFocus: true) == .yieldedToHuman(.click))
        r.onSleep = { if r.now < 104 { r.tap?.onHuman(.click) } }
        b = r.openBatch()
        check("N4 an activate step is permitted", r.step(b) == nil)
        check("N4 an activate step does not clear the old focus", r.step(b, sameFocus: true) == .yieldedToHuman(.click))
        check("N4 the batch ends", FakeTap.running == 0)

        r = Rig()
        r.onSleep = { r.tap?.onHuman(.click) }
        if case .failure(.yieldedToHuman(.click?)) = r.store.begin(clientGone: { false }) {} else { check("begin yields", false) }
        check("no tap after a failed begin", FakeTap.running == 0 && r.timers.isEmpty)
    }

    static func expiry() {
        var r = Rig()
        var id = r.openBatch()
        r.advance(2.9)
        check("open before 3 s", FakeTap.running == 1 && r.step(id) == nil)
        r.advance(2.9)
        check("a request restarts the 3 s", r.read(id) == nil)
        r.advance(3)
        check("expiry at 3 s", FakeTap.running == 0 && r.step(id) == .sessionExpired)

        r = Rig()
        id = r.openBatch()
        check("no idle expiry in a request", r.read(id) { r.advance(20) } == nil && FakeTap.running == 1)
        r.advance(2.9)
        check("the idle time starts at the end of the request", r.step(id) == nil)
        r.store.end(id: id)

        r = Rig()
        let start = r.now
        id = r.openBatch()
        while r.now < start + 34 { _ = r.read(id); r.advance(0.5) }
        check("open before 35 s", FakeTap.running == 1 && r.step(id) == nil)
        r.advance(start + 35 - r.now)
        check("expiry at 35 s from begin", FakeTap.running == 0 && r.step(id) == .sessionExpired)

        r = Rig()
        id = r.openBatch()
        let late = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call -> InputStop? in
            r.advance(40)
            return call.checkpoint()
        }
        check("35 s stops a request that runs", (try? late.get()) == .sessionExpired && FakeTap.running == 0)
    }

    static func releases() {
        func one(_ name: String, _ end: (Rig, String) -> Void) {
            let r = Rig()
            let id = r.openBatch()
            check("\(name): down", r.down(id) && r.ups.isEmpty)
            end(r, id)
            check("\(name): one release", r.ups == [CGPoint(x: 1, y: 2)])
            r.store.end(id: id)
            r.advance(60)
            r.store.shutDown()
            check("\(name): no second release", r.ups.count == 1 && FakeTap.running == 0)
        }
        one("end") { r, id in r.store.end(id: id) }
        one("idle expiry") { r, _ in r.advance(3) }
        one("35 s expiry") { r, id in _ = r.read(id) { r.advance(40) } }
        one("yield") { r, id in r.tap?.onHuman(.move); _ = r.step(id) }
        one("yield in a read") { r, id in r.tap?.onHuman(.move); _ = r.read(id) }
        one("secure input") { r, id in r.secure = true; _ = r.step(id) }
        one("client gone") { r, id in _ = r.step(id, gone: { true }) }
        one("shutdown") { r, _ in r.store.shutDown() }
        one("yield in the call") { r, id in
            _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
                r.tap?.onHuman(.move)
                check("the release comes at the checkpoint", call.checkpoint() != nil && r.ups.count == 1)
            }
        }

        var r = Rig()
        check("a single down is released at the end of its call", r.down(nil) && r.ups.count == 1)

        r = Rig()
        let id = r.openBatch()
        _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
            r.advance(40)
            _ = r.button.press(owner: call.owner, button: .left, at: .zero) { true }
        }
        check("a down after the expiry is released", r.ups == [.zero])

        r = Rig()
        let gone = r.openBatch()
        var closed = false
        _ = r.store.input(id: gone, needsSameFocus: false, clientGone: { closed }) { call in
            _ = r.button.press(owner: call.owner, button: .left, at: .zero) { true }
            closed = true
        }
        check("client gone after the last post", r.ups.count == 1 && FakeTap.running == 0)

        r = Rig()
        r.store.shutDown()
        if case .failure = r.store.begin(clientGone: { false }) {} else { check("no batch after shutdown", false) }
    }

    /// N2: `advance(0)` runs the timer queue. The fake tap calls on this thread.
    static func humanRelease() {
        var r = Rig()
        var id = r.openBatch()
        _ = r.down(id)
        r.tap?.onHuman(.move)
        check("N2 no release on the tap thread", r.ups.isEmpty)
        let due = r.timers.filter { $0.at <= r.now }.count
        r.tap?.onHuman(.move)
        check("N2 one hook for the first event", due == 1 && r.timers.filter { $0.at <= r.now }.count == 1)
        r.advance(0)
        check("N2 release between requests", r.ups == [CGPoint(x: 1, y: 2)])
        check("N2 the next step names the user", r.step(id) == .yieldedToHuman(.move) && r.ups.count == 1)

        r = Rig()
        id = r.openBatch()
        _ = r.down(id)
        _ = r.read(id) {
            r.tap?.onHuman(.click)
            r.advance(0)
            check("N2 release in a long read", r.ups.count == 1)
        }
        r.store.end(id: id)

        r = Rig()
        id = r.openBatch()
        _ = r.down(id)
        r.tap?.onExit()
        r.advance(0)
        check("N2 release when the tap dies", r.ups.count == 1)
        r.store.end(id: id)

        r = Rig()
        _ = r.store.input(id: nil, needsSameFocus: false, clientGone: { false }) { call in
            _ = r.button.press(owner: call.owner, button: .left, at: .zero) { true }
            r.tap?.onHuman(.key)
            r.advance(0)
            check("N2 release in a single call", r.ups.count == 1)
        }

        r = Rig()
        id = r.openBatch()
        _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
            guard call.checkpoint() == nil else { return check("N2 setup", false) }
            r.tap?.onHuman(.key)
            r.advance(0)
            _ = r.button.press(owner: call.owner, button: .left, at: .zero) { true }
        }
        check("N2 a press after the hook is released", r.ups.count == 1)
        r.store.end(id: id)
    }

    /// N2 with real threads: a press and a human event at the same time.
    static func humanRace() {
        let queue = DispatchQueue(label: "test.timer")
        let tapThread = DispatchSpecificKey<Bool>()
        queue.setSpecific(key: tapThread, value: true)
        let raceLock = NSLock()
        var tap: FakeTap?
        var downs = 0, ups = 0, wrongQueue = 0, held = 0
        let m = HumanActivityMonitor(policy: QuietPolicy(quietPeriod: 0, maxWait: 1), linger: 0,
                                     makeTap: {
                                         let t = FakeTap($0, $1)
                                         raceLock.withLock { tap = t }
                                         return t
                                     }, secureInputActive: { _ in false },
                                     userSessionActive: { true }, inputHeld: { [] })
        var inBody = false
        let b = HeldButton { _ in
            { _ in
                raceLock.withLock {
                    ups += 1
                    if !inBody, DispatchQueue.getSpecific(key: tapThread) != true { wrongQueue += 1 }
                }
            }
        }
        let store = InputSessionStore(monitor: m, held: b, clock: HumanActivityMonitor.uptime,
                                      schedule: { queue.asyncAfter(deadline: .now() + $0, execute: $1) })
        for _ in 0..<500 {
            guard case .success(let o) = store.begin(clientGone: { false }) else { return check("N2 race begin", false) }
            DispatchQueue.concurrentPerform(iterations: 2) { i in
                if i == 0 {
                    let currentTap = raceLock.withLock { tap }
                    currentTap?.onHuman(.click)
                    return
                }
                raceLock.withLock { inBody = true }
                _ = store.input(id: o.id, needsSameFocus: false, clientGone: { false }) { call in
                    guard call.checkpoint() == nil else { return }
                    _ = b.press(owner: call.owner, button: .left, at: .zero) {
                        raceLock.withLock { downs += 1 }
                        return true
                    }
                }
                raceLock.withLock { inBody = false }
            }
            let limit = HumanActivityMonitor.uptime() + 0.5
            while queue.sync(execute: { raceLock.withLock { downs != ups } }),
                  HumanActivityMonitor.uptime() < limit { usleep(200) }
            raceLock.withLock {
                if downs != ups { held += 1; downs = ups }
            }
            store.end(id: o.id)
        }
        let finalHeld = raceLock.withLock { held }
        let finalWrongQueue = raceLock.withLock { wrongQueue }
        check("N2 no button stays down after a race", finalHeld == 0)
        check("N2 never on a different thread", finalWrongQueue == 0)
        check("N2 the race opens and closes the tap", FakeTap.running == 0)
    }

    /// N3: a body on a different thread, as in the helper.
    static func shutdownWait() {
        func timed(_ body: () -> Void) -> TimeInterval {
            let start = HumanActivityMonitor.uptime()
            body()
            return HumanActivityMonitor.uptime() - start
        }
        let bg = DispatchQueue(label: "test.shutdown")
        // `DispatchQueue.sync` executes on the calling (main) thread as an optimization;
        // use `async` + semaphore so `shutDown()` genuinely runs off the main thread.
        func runOffMain(_ body: @escaping () -> Void) {
            let done = DispatchSemaphore(value: 0)
            bg.async {
                body()
                done.signal()
            }
            done.wait()
        }
        for batch in [true, false] {
            let r = Rig()
            let id = batch ? r.openBatch() : nil
            _ = r.store
            let started = DispatchSemaphore(value: 0), ended = DispatchSemaphore(value: 0)
            let lock = NSLock()
            var keyUp = false
            Thread.detachNewThread {
                _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
                    started.signal()
                    while call.checkpoint() == nil { usleep(2_000) }
                    usleep(50_000)
                    lock.withLock { keyUp = true }
                }
                ended.signal()
            }
            started.wait()
            runOffMain { r.store.shutDown() }
            check("N3 shutdown waits for the key up, batch \(batch)", lock.withLock { keyUp })
            ended.wait()
            r.advance(0)
            check("N3 no tap after shutdown, batch \(batch)", FakeTap.running == 0)
        }

        var r = Rig()
        let id = r.openBatch()
        let started = DispatchSemaphore(value: 0), finish = DispatchSemaphore(value: 0), ended = DispatchSemaphore(value: 0)
        let stuck = r
        Thread.detachNewThread {
            _ = stuck.store.input(id: id, needsSameFocus: false, clientGone: { false }) { _ in
                started.signal()
                finish.wait()
            }
            ended.signal()
        }
        started.wait()
        let t = timed { runOffMain { r.store.shutDown() } }
        check("N3 a stuck body delays the exit 200 ms maximum", t >= 0.19 && t < 0.3)
        finish.signal()
        ended.wait()
        r.advance(0)

        // On the main thread too: the button comes up, and the stall has a limit.
        let mainRig = Rig()
        let mainId = mainRig.openBatch()
        _ = mainRig.down(mainId)
        let mainStarted = DispatchSemaphore(value: 0), mainFinish = DispatchSemaphore(value: 0), mainEnded = DispatchSemaphore(value: 0)
        Thread.detachNewThread {
            _ = mainRig.store.input(id: mainId, needsSameFocus: false, clientGone: { false }) { _ in
                mainStarted.signal()
                mainFinish.wait()
            }
            mainEnded.signal()
        }
        mainStarted.wait()
        let mainElapsed = timed { mainRig.store.shutDown() }
        check("S1 a stuck body stalls a main-thread shutdown 200 ms maximum",
              Thread.isMainThread && mainElapsed >= 0.19 && mainElapsed < 0.3 && mainRig.ups.count == 1)
        mainFinish.signal()
        mainEnded.wait()
        mainRig.advance(0)

        r = Rig()
        _ = r.openBatch()
        check("N3 no wait with no body", timed { runOffMain { r.store.shutDown() } } < 0.05)
        r.advance(0)
        check("N3 the tap stops after shutdown", FakeTap.running == 0)

        // A tap that starts holds the lifecycle lock of the monitor.
        let slow = Rig()
        _ = slow.openBatch()
        slow.tap?.onExit()
        let starting = DispatchSemaphore(value: 0), begun = DispatchSemaphore(value: 0)
        slow.onStart = { starting.signal(); usleep(600_000) }
        Thread.detachNewThread {
            _ = slow.store.begin(clientGone: { false })
            begun.signal()
        }
        starting.wait()
        check("N3 a tap start does not delay the exit", timed { runOffMain { slow.store.shutDown() } } < 0.3)
        begun.wait()
        slow.advance(0)
    }

    static func singleLimit() {
        let r = Rig()
        let stop = r.store.input(id: nil, needsSameFocus: false, clientGone: { false }) { call -> InputStop? in
            _ = r.button.press(owner: call.owner, button: .left, at: .zero) { true }
            r.advance(32.9)
            check("S1 open before 35 s", FakeTap.running == 1 && call.checkpoint() == nil)
            r.advance(0.2)
            check("S1 a single call ends at 35 s", FakeTap.running == 0 && r.ups.count == 1)
            return call.checkpoint()
        }
        check("S1 the stop of a single call", (try? stop.get()) == .sessionExpired && r.ups.count == 1)
        check("S3 an expired session says try again", InputStop.sessionExpired.message.contains("Try again"))
    }

    static func textTime() {
        var r = Rig()
        func holds(_ id: String?, _ n: Int, limit: TimeInterval) -> Bool? {
            try? r.store.input(id: id, needsSameFocus: false, endsAt: r.now + limit, clientGone: { false },
                               body: { n <= $0.charactersThatFit() }).get()
        }
        check("N10 the quiet wait uses request time", holds(nil, 1000, limit: 4.5) == false)
        check("N10 a text that fits", holds(nil, 1000, limit: 8) == true)
        check("N10 an empty text", holds(nil, 0, limit: 6) == true)
        r = Rig()
        let id = r.openBatch()
        while r.now < 130 { _ = r.read(id); r.advance(0.5) }
        check("N10 the 35 s of the session count too", holds(id, 2000, limit: 30) == false)
        check("N10 a short text in the last seconds", holds(id, 500, limit: 30) == true)
        r.store.end(id: id)
    }

    /// Uses a private socket pair, not the socket of the helper.
    static func socket() {
        var fds: [Int32] = [0, 0]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0 else { return check("socketpair", false) }
        check("an open peer", !peerClosed(fds[0]))
        var byte: UInt8 = 1
        write(fds[1], &byte, 1)
        check("peek removes no data", !peerClosed(fds[0]) && read(fds[0], &byte, 1) == 1)
        close(fds[1])
        check("a closed peer", peerClosed(fds[0]))
        close(fds[0])
    }

    /// The client goes away in a slow read. The timers run on a different queue
    /// in the helper, so `advance` in the body shows what they do.
    static func lostReader() {
        var r = Rig()
        var id = r.openBatch()
        _ = r.down(id)
        var gone = false, calls = 0
        _ = r.read(id: id, gone: { calls += 1; return gone }) {
            r.advance(10)
            check("a read with a client stays open", r.ups.isEmpty && FakeTap.running == 1)
            gone = true
            r.advance(3)
            check("a lost client in a read: release and no tap in 3 s", r.ups.count == 1 && FakeTap.running == 0)
        }
        let after = calls
        r.advance(60)
        check("clientGone has no call after the read", calls == after && after > 0)
        check("a step after a lost client", r.step(id) == .sessionExpired && r.ups.count == 1)

        r = Rig()
        id = r.openBatch()
        _ = r.down(id)
        calls = 0
        for _ in 0..<5 { _ = r.read(id: id, gone: { calls += 1; return false }) }
        let quick = calls
        r.advance(2)
        check("no call after quick reads", calls == quick && FakeTap.running == 1)
        _ = r.read(id: id, gone: { true })
        check("a client that is gone at the end of a read", r.ups.count == 1 && FakeTap.running == 0)

        r = Rig()
        id = r.openBatch()
        _ = r.down(id)
        _ = r.read(id) {
            r.store.end(id: id)
            check("end in a read releases at once", r.ups.count == 1 && FakeTap.running == 0)
        }
    }

    /// A long step tests the tap and the user session too.
    static func blindStep() {
        for (name, blind) in [("tap", { $0.tap?.enabled = false }), ("user", { $0.userActive = false })]
            as [(String, (Rig) -> Void)] {
            let r = Rig()
            let id = r.openBatch()
            _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
                check("\(name): continue", call.checkpoint() == nil)
                blind(r)
                r.now += 0.1
                check("\(name): no second test before 250 ms", call.checkpoint() == nil)
                r.now += 0.16
                check("\(name): a blind step stops in 250 ms", call.checkpoint() == .detectorUnavailable)
            }
            check("\(name): the session ends", FakeTap.running == 0)
        }
    }

    /// A different stop must not hide an act of the user, in the two sequences.
    static func actWithOtherStop() {
        let stops: [(String, InputStop, (Rig) -> Void)] = [
            ("client gone", .clientGone, { _ in }), ("secure input", .secureInput, { $0.secure = true }),
        ]
        for (name, want, set) in stops {
            for act in ["no act", "act first", "act last"] {
                let r = Rig()
                let id = r.openBatch()
                var gone = false
                _ = r.store.input(id: id, needsSameFocus: false, clientGone: { gone }) { call in
                    check("\(name): quiet", call.checkpoint() == nil && !call.humanActive)
                    if act == "act first" { r.tap?.onHuman(.move) }
                    set(r)
                    gone = want == .clientGone
                    check("\(name), \(act): the stop stays", call.checkpoint() == want)
                    if act == "act last" { r.tap?.onHuman(.move) }
                    check("\(name), \(act): humanActive", call.humanActive == (act != "no act"))
                }
                check("\(name), \(act): the session ends", FakeTap.running == 0)
            }
        }
    }

    /// An act that comes while a state is sent is told after that state.
    static func stateBeforeAct() {
        let r = Rig()
        let s = r.open()
        check("order: quiet", s.quiet() == ready)
        let lock = NSLock()
        var log: [String] = []
        r.monitor.setOnHuman { lock.withLock { log.append("human") } }
        let told = DispatchSemaphore(value: 0)
        let tap = r.tap
        s.unlessHumanActive {
            Thread.detachNewThread {
                tap?.onHuman(.key)
                told.signal()
            }
            check("order: the act waits for the state", told.wait(timeout: .now() + 0.05) == .timedOut)
            lock.withLock { log.append("on") }
        }
        check("order: the act is told", told.wait(timeout: .now() + 5) == .success)
        s.unlessHumanActive { lock.withLock { log.append("late") } }
        check("order: the state, then the act, then no state", lock.withLock { log } == ["on", "human"])
        s.end()
    }

    /// S8: shutting down while `tap.start()` runs must stop the fresh tap and
    /// fail closed with `.detectorUnavailable`.
    static func shutdownDuringTapStartStopsFreshTap() {
        let r = Rig()
        r.onStart = { r.monitor.shutDown() }
        if case .failure(.detectorUnavailable) = r.monitor.begin() {
            check("S8 shutdown during tap start returns detectorUnavailable", true)
        } else {
            check("S8 shutdown during tap start returns detectorUnavailable", false)
        }
        check("S8 shutdown during tap start stops fresh tap", FakeTap.running == 0)
    }

    /// S8: a real human event followed by `.tapDisabled` must keep yielding to
    /// human (409), not downgrade to detector unavailable (503).
    static func humanEventThenTapDisabledYieldsToHuman() {
        let r = Rig()
        let s = r.open()
        check("S8 quiet before move+disabled", s.quiet() == ready)
        r.tap?.onHuman(.move)
        r.tap?.onHuman(.tapDisabled)
        check("S8 human event then tapDisabled yields to human", s.humanStop() == .yieldedToHuman(.move))
        s.end()

        let r2 = Rig()
        let s2 = r2.open()
        check("S8 quiet before disabled only", s2.quiet() == ready)
        r2.tap?.onHuman(.tapDisabled)
        check("S8 tapDisabled alone is detectorUnavailable", s2.humanStop() == .detectorUnavailable)
        s2.end()
    }

    /// C2: the tap exits after a human event and before the next checkpoint.
    static func humanEventThenTapExitYieldsToHuman() {
        var r = Rig()
        var s = r.open()
        _ = s.quiet()
        r.tap?.onHuman(.move)
        for _ in 0..<6 { r.tap?.onHuman(.tapDisabled) }
        r.tap?.onExit()
        check("C2 a human event then a tap exit yields to human", s.check() == .yieldedToHuman(.move))
        s.end()

        r = Rig()
        s = r.open()
        r.onSleep = { r.tap?.onHuman(.key); r.tap?.onExit() }
        check("C2 the same in the quiet wait", s.quiet() == .stop(.yieldedToHuman(.key)))
        s.end()

        r = Rig()
        s = r.open()
        _ = s.quiet()
        r.tap?.onExit()
        let next = r.open()
        _ = next.quiet()
        r.tap?.onHuman(.key)
        check("C2 an event of a new tap is not for an old session", s.check() == .detectorUnavailable)
        s.end()
        next.end()
    }

    /// Hold a key on a different thread as `keyPress` does: a stop check each
    /// 20 ms, and the check uses the main queue.
    private final class HeldKey: @unchecked Sendable {
        private let lock = NSLock()
        private var down = false
        private var up = false
        private var ended = false
        var isDown: Bool { lock.withLock { down } }
        var isUp: Bool { lock.withLock { up } }
        var isEnded: Bool { lock.withLock { ended } }

        init(_ r: Rig) {
            let id = r.openBatch()
            r.mainHop = true
            Thread.detachNewThread {
                _ = r.store.input(id: id, needsSameFocus: false, clientGone: { false }) { call in
                    guard call.checkpoint() == nil else { return }
                    self.lock.withLock { self.down = true }
                    repeat { usleep(20_000) } while call.checkpoint() == nil
                    self.lock.withLock { self.up = true }
                }
                self.lock.withLock { self.ended = true }
            }
        }
    }

    /// Run the main queue until `done`, 5 s maximum.
    static func runMain(until done: () -> Bool) {
        let limit = HumanActivityMonitor.uptime() + 5
        while !done(), HumanActivityMonitor.uptime() < limit {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.001))
        }
    }

    /// C1: the main queue does not run again after this shutdown.
    static func mainThreadShutdown() {
        let r = Rig()
        let key = HeldKey(r)
        runMain { key.isDown }
        let start = HumanActivityMonitor.uptime()
        r.store.shutDown()
        let elapsed = HumanActivityMonitor.uptime() - start
        check("C1 a main-thread shutdown waits for the key up", key.isDown && key.isUp)
        check("C1 the wait ends with the key up", elapsed < 0.19)
        runMain { key.isEnded }
        r.advance(0)
    }

    /// N2: a busy main thread, with no shutdown. The limit is a stop.
    static func busyMainThread() {
        let r = Rig()
        let key = HeldKey(r)
        runMain { key.isDown }
        let start = HumanActivityMonitor.uptime()
        while !key.isEnded, HumanActivityMonitor.uptime() < start + 2 { usleep(1_000) }
        check("N2 the key comes up while the main thread is busy", key.isDown && key.isUp && key.isEnded)
        check("N2 the key is not down longer than the limit", HumanActivityMonitor.uptime() - start < 0.18)
        r.advance(0)

        // A read that ends late, and one that did not start.
        for startsInTime in [true, false] {
            let lock = NSLock()
            var reads = 0
            var got: Bool?? = .none
            let done = DispatchSemaphore(value: 0)
            Thread.detachNewThread {
                let value = onMain(limit: 0.05) { () -> Bool in
                    lock.withLock { reads += 1 }
                    usleep(150_000)
                    return false
                }
                lock.withLock { got = .some(value) }
                done.signal()
            }
            if startsInTime { runMain { lock.withLock { reads } == 1 } }
            done.wait()
            check("N2 a late read gives no answer, started \(startsInTime)", lock.withLock { got } == .some(nil))
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
            check("N2 a read that did not start in time never runs, started \(startsInTime)",
                  lock.withLock { reads } == (startsInTime ? 1 : 0) && lock.withLock { got } == .some(nil))
        }
        check("N2 a read on the main thread has no wait", onMain(limit: 0) { 5 } == 5)

        // No answer at the start of a session or of a step.
        var limits: [TimeInterval] = []
        var answer: Bool?
        let monitor = HumanActivityMonitor(
            policy: QuietPolicy(quietPeriod: 0, maxWait: 0), linger: 0, makeTap: { FakeTap($0, $1) },
            secureInputActive: { limits.append($0); return answer }, userSessionActive: { true }, inputHeld: { [] })
        let starts = FakeTap.starts
        if case .failure(.detectorUnavailable) = monitor.begin() {} else { check("N2 begin with no answer", false) }
        check("N2 no tap starts with no answer", FakeTap.starts == starts && limits == [HumanActivityMonitor.secureReadStartLimit])
        answer = false
        if case .success(let s) = monitor.begin() {
            check("N2 a session with an answer", s.quiet() == ready && s.check() == nil)
            check("N2 a checkpoint uses the short limit", limits.last == HumanActivityMonitor.secureReadLimit)
            answer = nil
            check("N2 a checkpoint with no answer is a stop", s.check() == .detectorUnavailable)
            answer = false
            check("N2 the stop stays", s.check() == .detectorUnavailable)
            s.end()
        } else { check("N2 a session with an answer", false) }
    }

    /// N1: one clock for the last focus move of all sessions.
    static func focusMoves() {
        let r = Rig()
        let id = r.openBatch()
        check("N1 no action yet", r.store.focusMoves.age() == .infinity)
        _ = r.step(id)
        check("N1 a step counts", r.store.focusMoves.age() == 0)
        r.now += 1
        _ = r.store.read(id: id, clientGone: { false }) {}
        check("N1 a read does not count", r.store.focusMoves.age() == 1)
        let other = r.openBatch()
        _ = r.store.input(id: other, needsSameFocus: false, clientGone: { false }) { call in
            check("N1 a different session sees the action", call.focusMoves.age() == 1)
        }
        r.down(id)
        r.now += 1
        r.store.end(id: id)
        check("N1 a release at the end of a session counts", r.ups.count == 1 && r.store.focusMoves.age() == 0)
        r.store.end(id: other)
    }

    /// Run this binary again with `arguments`. Gives its output, exit code and time.
    private static func child(_ arguments: [String]) -> (out: String, code: Int32, time: TimeInterval) {
        let process = Process()
        process.executableURL = Bundle.main.executableURL
        process.arguments = arguments
        let pipe = Pipe()
        process.standardOutput = pipe
        let start = HumanActivityMonitor.uptime()
        guard (try? process.run()) != nil else { return ("no start", -1, 0) }
        let limit = DispatchWorkItem { kill(process.processIdentifier, SIGKILL) }
        DispatchQueue.global().asyncAfter(deadline: .now() + 10, execute: limit)
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        limit.cancel()
        return (String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines),
                process.terminationStatus, HumanActivityMonitor.uptime() - start)
    }

    /// C1: a real AppKit quit in a child process, with no event tap and no post.
    static func quits() {
        for name in ["held", "slow", "together", "idle"] {
            let r = child(["--quit", name])
            check("C1 quit, \(name): one shutdown, key and button up, reply [\(r.out)] exit \(r.code)",
                  r.out == "works 1, key up true, button ups 1 before the server stop" && r.code == 0)
            check("C1 quit, \(name): ends in time, \(r.time) s", r.time < 3)
        }
    }

    private final class Count: @unchecked Sendable {
        private let lock = NSLock()
        private var n = 0
        func add() { lock.withLock { n += 1 } }
        var value: Int { lock.withLock { n } }
    }

    /// The line comes from `willTerminate`. The timer of `AppShutdown` that calls
    /// `exit(0)` prints nothing, so a missing reply gives no line.
    @MainActor static func quitProbe(_ name: String) -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let rig = Rig()
        let key = HeldKey(rig)
        _ = rig.button.press(owner: "test", button: .left, at: .zero) { true }
        let works = Count(), ups = Count()
        let queue = DispatchQueue(label: "test.quit")
        let shutdown = AppShutdown(queue: queue, limit: name == "slow" ? 0.3 : 1) { _ in
            works.add()
            rig.store.shutDown()
            // The helper stops its server here (main.swift).
            for _ in rig.ups { ups.add() }
            if name == "slow" { sleep(5) }
            if name == "together" { usleep(50_000) }
        }
        let delegate = QuitDelegate(shutdown)
        app.delegate = delegate
        let observer = NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification, object: nil, queue: nil
        ) { _ in
            print("works \(works.value), key up \(key.isUp), button ups \(ups.value) before the server stop")
            fflush(stdout)
        }
        let sources = [SIGTERM, SIGINT].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: queue)
            source.setEventHandler { shutdown.start(reason: "signal") }
            source.resume()
            return source
        }
        RunLoop.main.add(Timer(timeInterval: 0.01, repeats: true) { timer in
            guard key.isDown else { return }
            timer.invalidate()
            // The key thread now waits for the main queue.
            usleep(60_000)
            // `LeaseMonitor` stops the helper with no quit event.
            if name == "idle" { return shutdown.start(reason: name) }
            if name == "together" {
                kill(getpid(), SIGTERM)
                kill(getpid(), SIGINT)
                DispatchQueue.concurrentPerform(iterations: 4) { _ in shutdown.start(reason: "idle") }
                // A second quit while the first one waits for its reply.
                RunLoop.main.add(Timer(timeInterval: 0.01, repeats: false) { _ in
                    MainActor.assumeIsolated { NSApplication.shared.terminate(nil) }
                }, forMode: .modalPanel)
            }
            MainActor.assumeIsolated { NSApplication.shared.terminate(nil) }
        }, forMode: .common)
        withExtendedLifetime((delegate, observer, sources)) { app.run() }
        exit(3)
    }

    /// C3: in a child process, because the defect aborts the process.
    static func json() {
        let r = child(["--json"])
        check("C3 numbers that are not finite become null [\(r.out)] exit \(r.code)", r.code == 0 && r.out == """
            {"bbox":[null,null,null,1.5],"n":1,"ok":true,"s":"x"}
            null
            "text"
            {"error":"failed to encode response"}
            """)
    }

    static func jsonProbe() -> Never {
        func say(_ value: Any) { print(String(decoding: Json.encode(value), as: UTF8.self)) }
        say(["ok": true, "n": 1, "s": "x",
             "bbox": [Double.nan, -Double.infinity, CGFloat.infinity, 1.5] as [Any]] as [String: Any])
        say(Double.nan)
        say("text")
        say(["date": Date()])
        exit(0)
    }

    /// R1: in a child process, because the defect aborts the process. The log
    /// is a test file next to this binary.
    static func actionLog() {
        guard let folder = Bundle.main.executableURL?.deletingLastPathComponent() else { return check("R1 folder", false) }
        let file = folder.appendingPathComponent("action-log-test-\(getpid()).jsonl")
        defer { try? FileManager.default.removeItem(at: file) }
        let r = child(["--log", file.path])
        check("R1 a log write with -1e999 does not abort the helper [\(r.out)] exit \(r.code)", r.out == "logged" && r.code == 0)

        let text = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard lines.count == 4, lines[3].isEmpty else { return check("R1 one line for each record [\(text)]", false) }
        let records = lines.prefix(3).map { Json.parseObject(Data($0.utf8)) ?? [:] }
        for (i, record) in records.enumerated() {
            check("R1 the keys of record \(i)", Set(record.keys) == ["ts", "route", "status", "body"])
        }
        let expected: [String: Any] = ["path": "/a/b", "title": "caf\u{e9} \"x\"\n", "x": 1.5, "n": 3, "on": true]
        check("R1 a normal record keeps its values", (records[0]["body"] as? NSDictionary)?.isEqual(to: expected) == true)
        check("R1 a normal record keeps its escapes",
              lines[0].contains(#""path":"\/a\/b""#) && lines[0].contains("\"title\":\"caf\u{e9} \\\"x\\\"\\n\""))
        let bad = records[1]["body"] as? [String: Any] ?? [:]
        check("R1 a number that is not finite becomes null", bad["x"] is NSNull && bad["y"] as? Int == 5
              && (bad["list"] as? [Any])?.first is NSNull && records[1]["status"] as? Int == 400)
        check("R1 the next record is in the log", (records[2]["body"] as? [String: Any])?["el"] as? String == "e1")
    }

    /// The bodies come from the request parser of the helper. It never writes
    /// the log of the user: it ends when the path is not the test file.
    static func logProbe(_ path: String) -> Never {
        setenv("CUD_ACTION_LOG", path, 1)
        guard Paths.actionLogPath() == path else { print("wrong path"); exit(2) }
        func log(_ body: String, _ status: Int) {
            guard let raw = Json.parseObject(Data(body.utf8)) else { print("no body"); exit(2) }
            Safety.shared.log(route: "mouse", body: raw, status: status)
        }
        log(#"{"path":"/a/b","title":"caf\u00e9 \"x\"\n","x":1.5,"n":3,"on":true}"#, 200)
        log(#"{"x":-1e999,"y":5,"list":[-1e999,1]}"#, 400)
        log(#"{"el":"e1"}"#, 200)
        print("logged")
        exit(0)
    }

    /// A small server for native/Tests/peer-closed.ts. It gets one request on a
    /// test socket, reads `peerClosed` each 10 ms for 1.5 s and then answers.
    static func peerServer(path: String) -> Int32 {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else { return 2 }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
        let server = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, listen(server, 1) == 0 else { return 2 }
        func say(_ line: String) { FileHandle.standardOutput.write(Data((line + "\n").utf8)) }
        say("ready")
        let fd = accept(server, nil, nil)
        var text = ""
        var buffer = [UInt8](repeating: 0, count: 4096)
        while !text.hasSuffix("}") {
            let n = read(fd, &buffer, buffer.count)
            guard n > 0 else { return 2 }
            text += String(decoding: buffer[0..<n], as: UTF8.self)
        }
        say("request")
        let start = HumanActivityMonitor.uptime()
        while HumanActivityMonitor.uptime() - start < 1.5 {
            if peerClosed(fd) {
                say("closed \(Int((HumanActivityMonitor.uptime() - start) * 1000))")
                return 0
            }
            usleep(10_000)
        }
        say("open")
        let answer = Array("HTTP/1.1 200 OK\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{\"ok\":true}".utf8)
        write(fd, answer, answer.count)
        close(fd)
        return 0
    }

    static func speed() {
        let m = HumanActivityMonitor(policy: QuietPolicy(quietPeriod: 0, maxWait: 1), linger: 0,
                                     makeTap: { FakeTap($0, $1) }, secureInputActive: { _ in false },
                                     userSessionActive: { true }, inputHeld: { [] })
        guard case .success(let s) = m.begin(), s.quiet() == ready else {
            check("speed setup", false)
            return
        }
        let n = 1_000_000
        var ok = 0
        let start = HumanActivityMonitor.uptime()
        for _ in 0..<n where s.check() == nil { ok += 1 }
        let ns = (HumanActivityMonitor.uptime() - start) / Double(n) * 1e9
        s.end()
        print("checkpoint: \(Int(ns.rounded())) ns average, no contention, with no system call")
        check("checkpoint is less than 1 us", ok == n && ns < 1000)
    }
}
