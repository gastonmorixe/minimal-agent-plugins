import AppKit
import CoreGraphics
import Foundation

// Input sessions (Wave 1C). One `batch` uses one session, so it waits for a
// quiet user one time only. A single call uses a session of its own.
//
// Build flag: `-D HUMAN_ACTIVITY_NO_TAP` removes the code that posts an event.

// MARK: - Held button

/// The mouse button that the agent holds. Each down, move and up goes through
/// one lock, so a release on a different thread gives exactly one up, and no
/// drag comes after it.
final class HeldButton: @unchecked Sendable {
    private struct Held {
        let owner: String
        let button: CGMouseButton
        /// The last point that the agent posted. It is not the user's pointer.
        var point: CGPoint
        var moved = false
        let postUp: PostUp
    }

    /// Posts the up of one hold at a point.
    typealias PostUp = (CGPoint) -> Void

    private let makeUp: (CGMouseButton) -> PostUp?
    private let lock = NSLock()
    private var held: Held?
    private var closed = false
    private var onRelease: () -> Void = {}

    /// - makeUp: makes the up event of a button, or nil when macOS makes none.
    init(makeUp: @escaping (CGMouseButton) -> PostUp?) {
        self.makeUp = makeUp
    }

    /// Set the hook that runs after each up, on the thread of the release and
    /// with the lock of this object. It must not call this object.
    func setOnRelease(_ hook: @escaping () -> Void) {
        lock.withLock { onRelease = hook }
    }

    /// True while `owner` holds a button. With no `owner`: while anyone does.
    func isHeld(by owner: String? = nil) -> Bool {
        lock.withLock { held != nil && (owner == nil || held?.owner == owner) }
    }

    /// The button of one owner, for the drawn cursor.
    enum Hold { case none, pressed, dragged }

    func hold(of owner: String) -> Hold {
        lock.withLock {
            guard let held, held.owner == owner else { return .none }
            return held.moved ? .dragged : .pressed
        }
    }

    /// Post a down with `post`, which gives false when it cannot make the event.
    /// It makes the up first: a missing up must not leave a button down.
    /// False, with no hold, when macOS makes no up, when `post` gives false, when
    /// a button is held already, or after `close()`.
    func press(owner: String, button: CGMouseButton, at point: CGPoint, post: () -> Bool) -> Bool {
        lock.withLock {
            guard !closed, held == nil, let postUp = makeUp(button), post() else { return false }
            held = Held(owner: owner, button: button, point: point, postUp: postUp)
            return true
        }
    }

    /// Post a move with `post` while `owner` holds a button. `post` gets that
    /// button, to select the dragged type. False, with no post, when it does not.
    func move(owner: String, to point: CGPoint, post: (CGMouseButton) -> Void) -> Bool {
        lock.withLock {
            guard let current = held, current.owner == owner else { return false }
            post(current.button)
            held?.point = point
            held?.moved = true
            return true
        }
    }

    /// The one release function. It posts the up at `point`, or at the last
    /// point of the agent. False, with no post, when `owner` holds nothing.
    @discardableResult
    func release(owner: String, at point: CGPoint? = nil) -> Bool {
        lock.withLock {
            guard let current = held, current.owner == owner else { return false }
            held = nil
            current.postUp(point ?? current.point)
            onRelease()
            return true
        }
    }

    /// Release the button of any owner at the last point of the agent.
    func releaseAny() {
        if let owner = lock.withLock({ held?.owner }) { release(owner: owner) }
    }

    /// Release the button of any owner, and refuse each later press.
    func close() {
        lock.withLock { closed = true }
        releaseAny()
    }
}

// MARK: - Focus moves

/// The time of the last action that can move the keyboard focus. There is one
/// for the whole helper, not one for each session: a click of one call can move
/// the focus for a `type` of the next call, also in a different session.
///
/// Each input request counts, also after an error, because an error does not
/// prove that the app got nothing:
/// 1. `mouse`: down, up, each click, a double click, drag, path, move and scroll. A
///    move or a scroll seldom moves the focus, but some apps focus on hover.
/// 2. `key` and `keypress`: Tab, Return, a shortcut and each other key.
/// 3. `type`: the full text, and each Return or Tab in it.
/// 4. The Accessibility writes: `perform` (AXPress and each other action),
///    `setValue`, `activate`, and the activation of a target.
/// 5. The up of a held button that a stop, a timer or a shutdown posts.
/// 6. The open of a System Settings pane by `perms`.
/// The other routes only read.
final class FocusMoves: @unchecked Sendable {
    private let clock: () -> TimeInterval
    private let lock = NSLock()
    private var last: TimeInterval?
    /// The clicks on a password field. Only the time ends them: a later click, press
    /// or key does not stop a page that moves the focus late. Two apps can have one each.
    private var passwordClicks: [(pid: pid_t?, at: TimeInterval, held: Bool)] = []

    /// How long a click on a password field counts. It is a guess: a page moves
    /// the focus of a click in less time.
    static let clickLimit: TimeInterval = 5

    /// - clock: monotonic seconds.
    init(clock: @escaping () -> TimeInterval) { self.clock = clock }

    /// Keep a click on a password field. Call it before the press.
    /// - pid: the app of the field, or nil when it is not known.
    /// - held: the button stays down after it.
    func notePasswordClick(pid: pid_t?, held: Bool) {
        let now = clock()
        lock.withLock {
            // A held click stays until its `up`: no session is older than `maxAge`.
            passwordClicks = passwordClicks.filter {
                now - $0.at <= ($0.held ? InputSessionStore.maxAge : Self.clickLimit)
            } + [(pid, now, held)]
        }
    }

    /// The last password click ended now: a press can take longer than `clickLimit`.
    /// - released: after an `up`. It ends each held click, because a second press that
    ///   was refused has a record too, and nobody knows here which one holds the button.
    func passwordClickEnded(released: Bool) {
        let now = clock()
        lock.withLock {
            for i in passwordClicks.indices where released ? passwordClicks[i].held : i == passwordClicks.count - 1 {
                passwordClicks[i].at = now
                if released { passwordClicks[i].held = false }
            }
        }
    }

    /// True when a click on a password field of the front app ended not more than
    /// `clickLimit` ago. An unknown pid counts as the same app.
    /// - frontPid: called only when there is such a click.
    func passwordClickCounts(frontPid: () -> pid_t?) -> Bool {
        let now = clock()
        let clicks = lock.withLock { passwordClicks }.filter { now - $0.at <= Self.clickLimit }
        guard !clicks.isEmpty else { return false }
        guard let front = frontPid() else { return true }
        return clicks.contains { $0.pid == nil || $0.pid == front }
    }

    /// How long a text still needs a check for each character: `focusWatch` after the
    /// last action, and as long as a password click counts, in each app. It is for the
    /// time budget.
    func watchLeft() -> TimeInterval {
        let now = clock()
        return lock.withLock {
            let action = last.map { InputService.focusWatch - (now - $0) } ?? 0
            let click = passwordClicks.map { Self.clickLimit - (now - $0.at) }.max() ?? 0
            return max(0, action, click)
        }
    }

    /// Call it after the action.
    func note() {
        let now = clock()
        lock.withLock { last = max(last ?? now, now) }
    }

    /// The seconds since the last action, or infinity when there was none.
    func age() -> TimeInterval {
        let now = clock()
        return lock.withLock { last.map { now - $0 } ?? .infinity }
    }
}

// MARK: - Calls

/// The permit to post input for one request. Do not keep it after the request.
final class InputCall {
    /// The owner for `HeldButton`.
    let owner: String
    /// Shared by all calls of the helper.
    let focusMoves: FocusMoves
    private let session: HumanActivitySession
    private let clientGone: () -> Bool
    private let held: HeldButton
    private let timeLeft: () -> TimeInterval
    /// The first stop of this request.
    private(set) var stopped: InputStop?

    fileprivate init(owner: String, session: HumanActivitySession, held: HeldButton, focusMoves: FocusMoves,
                     clientGone: @escaping () -> Bool, timeLeft: @escaping () -> TimeInterval) {
        self.owner = owner
        self.focusMoves = focusMoves
        self.session = session
        self.held = held
        self.clientGone = clientGone
        self.timeLeft = timeLeft
    }

    /// A high estimate for one typed character: the 2 ms sleep of `typeString`
    /// (longer in practice), two posts and one checkpoint.
    static let secondsPerCharacter: TimeInterval = 0.004
    /// Time for the response, and for the delay before the helper got the request.
    static let timeMargin: TimeInterval = 1

    /// The time for input before the client or the session stops.
    func secondsLeft() -> TimeInterval { max(0, timeLeft() - Self.timeMargin) }

    /// The number of characters that `typeString` can type before the client or
    /// the session stops. Read it before the first character. Refuse a longer
    /// text, so that time does not cut a text in the middle.
    func charactersThatFit() -> Int {
        Int(secondsLeft() / Self.secondsPerCharacter)
    }

    /// The time for all reads of the element at the point of one click, together.
    static let pointTime: TimeInterval = 2
    private var pointEnd: TimeInterval?

    /// What is left of `pointTime`, or of the call when that is less. The first use
    /// starts it.
    func pointTimeLeft() -> TimeInterval {
        let left = timeLeft()
        let end = pointEnd ?? max(0, left - Self.pointTime)
        pointEnd = end
        return max(0, left - end)
    }

    /// Start `pointTime` again, for the next stroke of a `path`.
    func restartPointTime() { pointEnd = nil }

    var hold: HeldButton.Hold { held.hold(of: owner) }

    /// The user acted in this session, or the helper cannot see if the user acted. A
    /// different stop does not count, for example a client that is gone, and it hides no
    /// act of the user. It does not stop this call.
    var humanActive: Bool { session.humanActive }

    /// Run `body` only when `humanActive` is false. An act of the user is told before
    /// this or after `body`, never between. `body` must only send an event.
    func unlessHumanActive(_ body: () -> Void) { session.unlessHumanActive(body) }

    /// Call immediately before each post. Nil means continue. A stop releases
    /// the held button. The caller must release a key that it holds.
    func checkpoint() -> InputStop? {
        guard let stop = session.checkpoint(clientGone: clientGone) else { return nil }
        stopped = stopped ?? stop
        held.release(owner: owner)
        return stop
    }
}

// MARK: - Store

/// Owns the input sessions of the batches. Thread safe. It holds its lock only
/// for field access, never while it calls the monitor or posts an event.
final class InputSessionStore: @unchecked Sendable {
    struct Opened: Equatable {
        let id: String
        let humanSeen: Bool
        /// The class of the last input of the user in the wait, or nil when it is not known.
        let userInput: HumanInputClass?

        var json: [String: Any] {
            var body: [String: Any] = ["ok": true, "session": id, "humanSeen": humanSeen]
            if humanSeen { body["userInput"] = userInput?.rawValue ?? HumanInputClass.unknown }
            return body
        }
    }

    private struct Entry {
        let session: HumanActivitySession
        let expiresAt: TimeInterval
        var idleSince: TimeInterval
        var running = 0
        /// The user was active in the wait. No step clears it: `activate` selects
        /// an app or a window, not the point or the text field of the agent.
        let staleFocus: Bool
        /// The read that runs now, else nil. `leave` clears it, because the file
        /// descriptor closes after the read. Call `clientGone` only with the lock.
        var reader: (number: UInt64, clientGone: () -> Bool)?
    }

    /// The time with no request before a session ends.
    static let idleLimit: TimeInterval = 3
    /// The maximum age of a session. Same as `CALL_BUDGET_MS` in the TS client.
    static let maxAge: TimeInterval = 35
    /// The time between two checks of the client while a read runs.
    static let readerCheck: TimeInterval = 1
    /// The maximum time that `shutDown()` waits for the input that runs.
    static let shutdownWait: TimeInterval = 0.2

    /// The clock of the last focus move, for all sessions of this store.
    let focusMoves: FocusMoves
    private let monitor: HumanActivityMonitor
    private let held: HeldButton
    private let clock: () -> TimeInterval
    private let schedule: (TimeInterval, @escaping () -> Void) -> Void

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var closed = false
    private var lastReader: UInt64 = 0
    /// The input bodies that run, also those of single calls.
    private let bodies = DispatchGroup()

    /// - schedule: runs a block one time after a delay, on a queue that is not
    ///   the request queue. `clock` and `schedule` must use the same time.
    /// - onHuman: the first act of the user after a quiet wait, also between two steps
    ///   and a short time after the last one. It runs on the tap thread, so it must
    ///   return at once.
    init(monitor: HumanActivityMonitor, held: HeldButton, clock: @escaping () -> TimeInterval,
         schedule: @escaping (TimeInterval, @escaping () -> Void) -> Void,
         onHuman: @escaping () -> Void = {}) {
        self.monitor = monitor
        self.held = held
        self.clock = clock
        self.schedule = schedule
        focusMoves = FocusMoves(clock: clock)
        // Also a release with no `up` starts the 5 s of a password click.
        held.setOnRelease { [focusMoves] in
            focusMoves.note()
            focusMoves.passwordClickEnded(released: true)
        }
        // The hook runs on the tap thread. The release can wait for a post, so
        // it runs on the timer queue.
        monitor.setOnActivity { schedule(0) { held.releaseAny() } }
        monitor.setOnHuman(onHuman)
    }

    /// Open a session for a batch. It blocks for the quiet wait.
    func begin(clientGone: () -> Bool) -> Result<Opened, InputStop> {
        let startedAt = clock()
        let session: HumanActivitySession
        switch monitor.begin() {
        case .failure(let stop): return .failure(stop)
        case .success(let s): session = s
        }
        let humanSeen: Bool
        switch session.waitForQuiet(clientGone: clientGone) {
        case .stop(let stop):
            session.end()
            return .failure(stop)
        case .ready(let seen):
            humanSeen = seen
        }
        let id = Self.newID()
        let now = clock()
        let added: Bool = lock.withLock {
            guard !closed else { return false }
            entries[id] = Entry(session: session, expiresAt: startedAt + Self.maxAge,
                                idleSince: now, staleFocus: humanSeen)
            return true
        }
        guard added else {
            session.end()
            return .failure(.detectorUnavailable)
        }
        scheduleExpiry(after: Self.idleLimit)
        scheduleExpiry(after: startedAt + Self.maxAge - now)
        return .success(Opened(id: id, humanSeen: humanSeen, userInput: session.inputInWait))
    }

    /// End a session. No effect for an unknown id, so a second call is safe.
    func end(id: String) {
        guard let entry = lock.withLock({ entries.removeValue(forKey: id) }) else { return }
        close(id, entry)
    }

    /// Run one input request. With no `id`, it opens a session for this request
    /// only, with the quiet wait. An unknown `id` never opens a session.
    /// - needsSameFocus: the input goes to a screen point or to the focused
    ///   element, so it is wrong after the user changed the focus.
    /// - endsAt: when the client stops to wait for the response, on `clock`.
    /// - body: must call `checkpoint()` before each post.
    func input<T>(id: String?, needsSameFocus: Bool, endsAt: TimeInterval,
                  clientGone: @escaping () -> Bool, body: (InputCall) -> T) -> Result<T, InputStop> {
        guard let id else {
            return single(needsSameFocus: needsSameFocus, endsAt: endsAt, clientGone: clientGone, body: body)
        }
        guard let entry = enter(id) else { return .failure(.sessionExpired) }
        var stop = entry.session.startStep(clientGone: clientGone)
        if stop == nil, needsSameFocus, entry.staleFocus { stop = .yieldedToHuman(entry.session.inputInWait) }
        if let stop {
            leave(id, ended: true)
            return .failure(stop)
        }
        let call = makeCall(owner: id, session: entry.session, clientGone: clientGone,
                            endsAt: min(endsAt, entry.expiresAt))
        let result = run(call, body)
        // The hook possibly ran before a press of this request. The session stays
        // open, so the next step gives the correct stop.
        if entry.session.humanStop() != nil { held.release(owner: id) }
        leave(id, ended: call.stopped != nil || clientGone())
        return .success(result)
    }

    /// Run one read request of a batch session. The session does not expire
    /// from idle time while it runs. Human input stops the batch here too, so a
    /// long `wait` does not keep a button down under the hand of the user. The
    /// session also ends while the read runs when the client goes away.
    /// - clientGone: has no call after this function returns.
    /// - begin: runs directly before `body`, but not when the user acted after the check
    ///   here. It must only send an event, as in `InputCall.unlessHumanActive`.
    func read<T>(id: String, clientGone: @escaping () -> Bool, begin: () -> Void = {},
                 body: () -> T) -> Result<T, InputStop> {
        guard let entry = enter(id) else { return .failure(.sessionExpired) }
        if let stop = entry.session.humanStop() {
            leave(id, ended: true)
            return .failure(stop)
        }
        watchReader(id, clientGone)
        entry.session.unlessHumanActive(begin)
        let result = body()
        leave(id, ended: clientGone())
        return .success(result)
    }

    /// Stop all input and release the button. Call it before the helper exits. It
    /// waits, `shutdownWait` maximum, until no input body runs, so a body can
    /// release its key and its modifiers.
    ///
    /// Do not call it on the main thread while the main queue can still run: a
    /// body that waits for the main queue cannot release its key in that time.
    /// `AppShutdown` calls it on a different queue.
    func shutDown() {
        let all: [String: Entry] = lock.withLock {
            closed = true
            defer { entries = [:] }
            return entries
        }
        monitor.shutDown()
        held.close()
        // A body that starts after this gets a stop at its first checkpoint.
        // Wait on the main thread too. A body that waits for the main queue then
        // makes a stall of `shutdownWait` maximum.
        _ = bodies.wait(timeout: .now() + Self.shutdownWait)
        // `end()` can wait for a tap that starts. Do not delay the exit for it.
        schedule(0) { [monitor] in
            for entry in all.values { entry.session.end() }
            monitor.stopIdleTap()
        }
    }

    // MARK: - Internals

    private func makeCall(owner: String, session: HumanActivitySession,
                          clientGone: @escaping () -> Bool, endsAt: TimeInterval) -> InputCall {
        InputCall(owner: owner, session: session, held: held, focusMoves: focusMoves, clientGone: clientGone,
                  timeLeft: { [clock] in endsAt - clock() })
    }

    private func run<T>(_ call: InputCall, _ body: (InputCall) -> T) -> T {
        bodies.enter()
        // Each input request can move the focus, also one that failed.
        defer {
            focusMoves.note()
            bodies.leave()
        }
        return body(call)
    }

    private func single<T>(needsSameFocus: Bool, endsAt: TimeInterval,
                           clientGone: @escaping () -> Bool,
                           body: (InputCall) -> T) -> Result<T, InputStop> {
        let expiresAt = clock() + Self.maxAge
        let session: HumanActivitySession
        switch monitor.begin() {
        case .failure(let stop): return .failure(stop)
        case .success(let s): session = s
        }
        let owner = Self.newID()
        defer {
            held.release(owner: owner)
            session.end()
        }
        schedule(expiresAt - clock()) { [held, weak session] in
            held.release(owner: owner)
            session?.end()
        }
        switch session.waitForQuiet(clientGone: clientGone) {
        case .stop(let stop): return .failure(stop)
        case .ready(let humanSeen):
            if humanSeen, needsSameFocus { return .failure(.yieldedToHuman(session.inputInWait)) }
        }
        let call = makeCall(owner: owner, session: session, clientGone: clientGone,
                            endsAt: min(endsAt, expiresAt))
        return .success(run(call, body))
    }

    /// The entry of a request that starts, or nil for an unknown id.
    private func enter(_ id: String) -> Entry? {
        // A late timer must not keep an old session open.
        expire()
        return lock.withLock {
            entries[id]?.running += 1
            return entries[id]
        }
    }

    private func leave(_ id: String, ended: Bool) {
        if ended { end(id: id) }
        let now = clock()
        let open: Bool = lock.withLock {
            guard entries[id] != nil else { return false }
            entries[id]?.running -= 1
            entries[id]?.reader = nil
            entries[id]?.idleSince = now
            return true
        }
        if open {
            scheduleExpiry(after: Self.idleLimit)
        } else {
            // The session ended while the request ran. The request possibly
            // pressed the button after the release.
            held.release(owner: id)
        }
    }

    private func watchReader(_ id: String, _ clientGone: @escaping () -> Bool) {
        let number: UInt64 = lock.withLock {
            lastReader += 1
            entries[id]?.reader = (lastReader, clientGone)
            return lastReader
        }
        checkReader(id, number)
    }

    /// Check the client of one read each `readerCheck`, until that read ends.
    private func checkReader(_ id: String, _ number: UInt64) {
        schedule(Self.readerCheck) { [weak self] in
            guard let self else { return }
            let (runs, lost): (Bool, Entry?) = lock.withLock {
                guard let entry = self.entries[id], let reader = entry.reader,
                      reader.number == number else { return (false, nil) }
                guard reader.clientGone() else { return (true, nil) }
                self.entries[id] = nil
                return (false, entry)
            }
            if let lost { close(id, lost) }
            if runs { checkReader(id, number) }
        }
    }

    private func scheduleExpiry(after delay: TimeInterval) {
        schedule(delay) { [weak self] in self?.expire() }
    }

    /// End each session that is too old, or idle with no request.
    private func expire() {
        let now = clock() + 0.001  // for the rounding of the timer
        let due: [String: Entry] = lock.withLock {
            let due = entries.filter {
                now >= $0.value.expiresAt
                    || ($0.value.running == 0 && now >= $0.value.idleSince + Self.idleLimit)
            }
            for id in due.keys { entries[id] = nil }
            return due
        }
        for (id, entry) in due { close(id, entry) }
    }

    /// Release first: `session.end()` can wait for a tap that starts.
    private func close(_ id: String, _ entry: Entry) {
        held.release(owner: id)
        entry.session.end()
    }

    /// 128 random bits.
    private static func newID() -> String {
        var generator = SystemRandomNumberGenerator()
        return (0..<2).map { _ in
            let hex = String(generator.next() as UInt64, radix: 16)
            return String(repeating: "0", count: 16 - hex.count) + hex
        }.joined()
    }
}

// MARK: - App shutdown

/// Stops the app one time for a signal, an idle exit, a lost socket and a quit,
/// also when they come together. The work runs on `queue`, so the main thread
/// stays free for a request that waits for it. Thread safe.
final class AppShutdown: @unchecked Sendable {
    private enum Phase { case idle, working, finished }

    private let queue: DispatchQueue
    private let limit: TimeInterval
    private let work: (String) -> Void
    private let lock = NSLock()
    private var phase = Phase.idle
    /// AppKit waits for the reply to a quit. Only the main thread uses it.
    private var quitWaits = false

    /// - limit: the exit continues after this time, also when `work` still runs.
    init(queue: DispatchQueue, limit: TimeInterval = 1, work: @escaping (_ reason: String) -> Void) {
        self.queue = queue
        self.limit = limit
        self.work = work
    }

    /// True after the work, or after `limit`.
    var finished: Bool { lock.withLock { phase == .finished } }

    /// Start the shutdown. It does not block. Only the first call has an effect.
    func start(reason: String) {
        let first: Bool = lock.withLock {
            guard phase == .idle else { return false }
            phase = .working
            return true
        }
        guard first else { return }
        queue.async {
            self.work(reason)
            self.finish()
        }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + limit) { self.finish() }
    }

    /// The answer to `applicationShouldTerminate`. After `.terminateLater`,
    /// `finish()` always replies, because a quit with no reply blocks a logout.
    @MainActor func quit() -> NSApplication.TerminateReply {
        if finished { return .terminateNow }
        quitWaits = true
        start(reason: "quit")
        return .terminateLater
    }

    private func finish() {
        let first: Bool = lock.withLock {
            defer { phase = .finished }
            return phase != .finished
        }
        guard first else { return }
        // Not `DispatchQueue.main.async`: AppKit runs a nested run loop in the
        // modal panel mode while a quit waits, and the main queue does not run
        // again inside one of its own blocks.
        let modes = [RunLoop.Mode.common.rawValue, RunLoop.Mode.modalPanel.rawValue] as CFArray
        CFRunLoopPerformBlock(CFRunLoopGetMain(), modes) {
            MainActor.assumeIsolated {
                if self.quitWaits {
                    NSApplication.shared.reply(toApplicationShouldTerminate: true)
                } else {
                    NSApplication.shared.terminate(nil)
                }
            }
        }
        CFRunLoopWakeUp(CFRunLoopGetMain())
        // For a run loop that did not start, or a main thread that is busy.
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.5) { exit(0) }
    }
}

/// `NSApplication.delegate` is weak, so the caller must keep this object.
final class QuitDelegate: NSObject, NSApplicationDelegate {
    private let shutdown: AppShutdown

    init(_ shutdown: AppShutdown) { self.shutdown = shutdown }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        shutdown.quit()
    }
}

// MARK: - Live objects

#if !HUMAN_ACTIVITY_NO_TAP

extension HeldButton {
    static let shared = HeldButton { button in
        guard let spare = upEvent(button, at: .zero) else { return nil }
        return { point in
            // A new event has the correct time. `spare` is for when macOS makes none.
            let up = upEvent(button, at: point) ?? spare
            up.location = point
            up.post(tap: .cghidEventTap)
        }
    }

    private static func upEvent(_ button: CGMouseButton, at point: CGPoint) -> CGEvent? {
        let type: CGEventType = button == .right ? .rightMouseUp
            : (button == .center ? .otherMouseUp : .leftMouseUp)
        let source = EventSuppression.sharedSource
        let up = CGEvent(mouseEventSource: source, mouseType: type,
                         mouseCursorPosition: point, mouseButton: button)
        // Also when `source` is nil: a held button is worse than a self-yield.
        up?.setIntegerValueField(.eventSourceUserData, value: agentEventTag)
        return up
    }
}

extension InputSessionStore {
    private static let timerQueue = DispatchQueue(label: "dev.example.computeruse.input-session")

    static let shared = InputSessionStore(
        monitor: .shared, held: .shared, clock: HumanActivityMonitor.uptime,
        schedule: { delay, block in
            timerQueue.asyncAfter(deadline: .now() + delay, execute: block)
        },
        onHuman: { InputEffects.userActed(cursor: { AgentCursor.send($0) }, status: { StatusFeed.shared.send($0) }) })
}

#endif
