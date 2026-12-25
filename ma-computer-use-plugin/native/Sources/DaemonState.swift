import Foundation

/// Current wall-clock time in epoch milliseconds.
func nowEpochMs() -> Int64 {
    Int64(Date().timeIntervalSince1970 * 1000.0)
}

/// Run a closure synchronously on the main thread (inline if already on main).
/// Safe against deadlock in daemon mode because the main thread only runs
/// `NSApplication.shared.run()` and never waits on `HTTPServer.work`.
func onMainSync<T>(_ body: () -> T) -> T {
    if Thread.isMainThread { return body() }
    return DispatchQueue.main.sync(execute: body)
}

/// Thread-safe daemon runtime state and passive telemetry exposed via `/ping`.
final class DaemonState {
    static let shared = DaemonState()

    struct Snapshot {
        let lastCaptureOkAt: Int64?
        let consecutiveTimeouts: Int
        let activeWorkerPid: Int32?
        let socketInode: UInt64
        let socketPath: String?
        let activeRequests: Int
        /// On `HumanActivityMonitor.uptime`, so a sleep of the Mac does not count.
        let lastActivityAt: TimeInterval
        let leaseSeen: Bool
    }

    private let lock = NSLock()
    private var lastCaptureOkAt: Int64?
    private var consecutiveTimeouts: Int = 0
    private var activeWorkerPid: Int32?
    private var socketInode: UInt64 = 0
    private var socketPath: String?
    private var activeRequests: Int = 0
    private var lastActivityAt = HumanActivityMonitor.uptime()
    private var leaseSeen = false
    private var closing = false

    func setSocket(path: String, inode: UInt64) {
        lock.lock()
        socketPath = path
        socketInode = inode
        lock.unlock()
    }

    func setActiveWorkerPid(_ pid: Int32?) {
        lock.lock()
        activeWorkerPid = pid
        lock.unlock()
    }

    func recordCaptureSuccess() {
        lock.lock()
        consecutiveTimeouts = 0
        lastCaptureOkAt = nowEpochMs()
        lock.unlock()
    }

    func recordCaptureTimeout() {
        lock.lock()
        consecutiveTimeouts += 1
        lock.unlock()
    }

    func beginWork() {
        lock.lock()
        activeRequests += 1
        lastActivityAt = HumanActivityMonitor.uptime()
        lock.unlock()
    }

    func endWork() {
        lock.lock()
        activeRequests = max(0, activeRequests - 1)
        lastActivityAt = HumanActivityMonitor.uptime()
        lock.unlock()
    }

    /// A session has a live lease now.
    func noteLease() {
        lock.withLock { leaseSeen = true }
    }

    /// True from the decision to exit. `ping` then gives a 503.
    var isClosing: Bool { lock.withLock { closing } }

    /// Refuse each new `ping`. False when a request runs.
    func beginClosing() -> Bool {
        lock.withLock {
            guard activeRequests == 0 else { return false }
            closing = true
            return true
        }
    }

    func cancelClosing() {
        lock.withLock { closing = false }
    }

    func snapshot() -> Snapshot {
        lock.lock()
        let snap = Snapshot(
            lastCaptureOkAt: lastCaptureOkAt,
            consecutiveTimeouts: consecutiveTimeouts,
            activeWorkerPid: activeWorkerPid,
            socketInode: socketInode,
            socketPath: socketPath,
            activeRequests: activeRequests,
            lastActivityAt: lastActivityAt,
            leaseSeen: leaseSeen
        )
        lock.unlock()
        return snap
    }
}

/// When the helper stops itself. Pure: the caller gives the time, on
/// `HumanActivityMonitor.uptime`. That clock stops while the Mac sleeps.
struct ExitRule {
    /// The time with no lease and no request after the last session closed.
    static let leaseGrace: TimeInterval = 10

    let idleMs: Int64
    /// `CUD_IDLE_MS` is set. Then only `idleMs` counts.
    let explicit: Bool
    /// The first check with no live lease after one with a lease.
    private var emptySince: TimeInterval?

    init(idleMs: Int64, explicit: Bool) {
        self.idleMs = idleMs
        self.explicit = explicit
    }

    /// The reason to exit now, or nil.
    mutating func reason(live: Int, state: DaemonState.Snapshot, now: TimeInterval) -> String? {
        emptySince = live > 0 ? nil : emptySince ?? now
        guard live == 0, state.activeRequests == 0 else { return nil }
        if !explicit, state.leaseSeen, let emptySince {
            let quiet = now - max(emptySince, state.lastActivityAt)
            // Not `idleMs` too: the last request can be old when the session closes.
            guard quiet >= Self.leaseGrace else { return nil }
            return "the last session closed, and no request came for \(Int(quiet)) s (limit \(Int(Self.leaseGrace)) s)"
        }
        let idleFor = Int64((now - state.lastActivityAt) * 1000)
        guard idleFor >= idleMs else { return nil }
        return "idle for \(idleFor) ms with 0 live leases (limit \(idleMs) ms)"
    }
}

/// Reads `<sock>.leases/` to count live session leases and trigger clean idle exit.
enum LeaseMonitor {
    /// Maximum age of a lease file before it is treated as stale (24 hours).
    static let maxLeaseAgeSeconds: TimeInterval = 24 * 3600

    /// Returns true if `path` exists and is a directory.
    static func directoryExists(_ path: String) -> Bool {
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && isDir.boolValue
    }

    /// Count live leases in `leasesDir`. When `pruneStale` is true, dead or
    /// expired lease files are removed. When false (for `/ping`), the scan is
    /// strictly read-only. No folder gives 0. A folder that cannot be read gives nil:
    /// a session can be open.
    static func countLiveLeases(leasesDir: String, pruneStale: Bool, now: Date = Date()) -> Int? {
        guard directoryExists(leasesDir) else { return 0 }
        let fm = FileManager.default
        // With no search permission, the names come but not the files.
        guard access(leasesDir, R_OK | X_OK) == 0,
              let entries = try? fm.contentsOfDirectory(atPath: leasesDir) else { return nil }
        var live = 0
        for name in entries {
            if name.hasPrefix(".") { continue }
            let fullPath = (leasesDir as NSString).appendingPathComponent(name)
            var isDir: ObjCBool = false
            guard fm.fileExists(atPath: fullPath, isDirectory: &isDir), !isDir.boolValue else {
                continue
            }
            if isLeaseLive(path: fullPath, filename: name, now: now) {
                live += 1
            } else if pruneStale {
                try? fm.removeItem(atPath: fullPath)
            }
        }
        return live
    }

    private static func isLeaseLive(path: String, filename: String, now: Date) -> Bool {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: path),
              let mtime = attrs[.modificationDate] as? Date else {
            return false
        }
        let age = now.timeIntervalSince(mtime)
        if age >= maxLeaseAgeSeconds { return false }

        guard let pid = parsePid(path: path, filename: filename), pid > 0 else {
            return false
        }
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }

    private static func parsePid(path: String, filename: String) -> pid_t? {
        if let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
           let obj = Json.parseObject(data),
           let n = obj["pid"] as? NSNumber {
            let v = n.int64Value
            if let p = pid_t(exactly: v), p > 0 { return p }
        }
        // Fallback: filename begins with pid (e.g. "12345" or "12345-session").
        let digits = filename.prefix(while: { $0.isNumber })
        if !digits.isEmpty, let v = Int64(digits), let p = pid_t(exactly: v), p > 0 {
            return p
        }
        return nil
    }

    /// One check: the reason to exit now, or nil. After a reason, `ping` gives a 503.
    ///
    /// The client writes its lease and then pings (handlers/computer.ts). So an
    /// answer to that ping came before `beginClosing`, and the second count finds
    /// its lease. A client with no answer starts a new helper.
    ///
    /// - onClosing: for the self-test. It runs between the two counts.
    static func sweep(_ rule: inout ExitRule, state: DaemonState, leasesDir: String,
                      now: TimeInterval, onClosing: () -> Void = {}) -> String? {
        guard let live = countLiveLeases(leasesDir: leasesDir, pruneStale: true) else { return nil }
        if live > 0 { state.noteLease() }
        let snap = state.snapshot()
        guard directoryExists(leasesDir) || rule.explicit || snap.leaseSeen else { return nil }
        guard let reason = rule.reason(live: live, state: snap, now: now), state.beginClosing() else { return nil }
        onClosing()
        if countLiveLeases(leasesDir: leasesDir, pruneStale: false) != 0 || state.snapshot().activeRequests > 0 {
            state.cancelClosing()
            return nil
        }
        return reason
    }

    /// The time between two checks, in ms. With no `CUD_IDLE_MS`, the exit starts
    /// 12 s after the last close at the latest: `ExitRule.leaseGrace` and two checks.
    static func sweepMs(idleMs: Int64, explicit: Bool) -> Int64 {
        if !explicit { return 1_000 }
        return idleMs < 30_000 ? max(100, min(idleMs / 4, 1_000)) : 30_000
    }

    /// Start the periodic lease sweep and exit timer. The timer stops while the
    /// Mac sleeps.
    static func startIdleMonitor(
        socketPath: String,
        queue: DispatchQueue,
        onIdleExit: @escaping (String) -> Void
    ) -> DispatchSourceTimer {
        let (idleMs, explicit) = Paths.idleTimeoutMs()
        let leasesDir = Paths.leasesDir(socketPath: socketPath)
        var rule = ExitRule(idleMs: idleMs, explicit: explicit)

        let timer = DispatchSource.makeTimerSource(queue: queue)
        let interval = DispatchTimeInterval.milliseconds(Int(sweepMs(idleMs: idleMs, explicit: explicit)))
        timer.schedule(deadline: .now() + interval, repeating: interval)
        timer.setEventHandler {
            if DaemonState.shared.isClosing { return }
            let now = HumanActivityMonitor.uptime()
            if let reason = sweep(&rule, state: .shared, leasesDir: leasesDir, now: now) { onIdleExit(reason) }
        }
        timer.resume()
        return timer
    }
}
