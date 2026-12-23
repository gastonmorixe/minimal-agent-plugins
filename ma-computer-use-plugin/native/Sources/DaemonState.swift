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
        let lastActivityAt: Int64
    }

    private let lock = NSLock()
    private var lastCaptureOkAt: Int64?
    private var consecutiveTimeouts: Int = 0
    private var activeWorkerPid: Int32?
    private var socketInode: UInt64 = 0
    private var socketPath: String?
    private var activeRequests: Int = 0
    private var lastActivityAt: Int64 = nowEpochMs()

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
        lastActivityAt = nowEpochMs()
        lock.unlock()
    }

    func endWork() {
        lock.lock()
        activeRequests = max(0, activeRequests - 1)
        lastActivityAt = nowEpochMs()
        lock.unlock()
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
            lastActivityAt: lastActivityAt
        )
        lock.unlock()
        return snap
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
    /// strictly read-only.
    static func countLiveLeases(leasesDir: String, pruneStale: Bool, now: Date = Date()) -> Int {
        guard directoryExists(leasesDir) else { return 0 }
        let fm = FileManager.default
        guard let entries = try? fm.contentsOfDirectory(atPath: leasesDir) else { return 0 }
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

    /// Start periodic lease sweep and idle-exit timer.
    /// Sweeps every 30s by default, or shorter when `CUD_IDLE_MS` is small.
    static func startIdleMonitor(
        socketPath: String,
        queue: DispatchQueue,
        onIdleExit: @escaping (String) -> Void
    ) -> DispatchSourceTimer {
        let (idleMs, explicit) = Paths.idleTimeoutMs()
        let leasesDir = Paths.leasesDir(socketPath: socketPath)
        let sweepMs: Int64
        if idleMs < 30_000 {
            sweepMs = max(100, min(idleMs / 4, 1_000))
        } else {
            sweepMs = 30_000
        }

        let timer = DispatchSource.makeTimerSource(queue: queue)
        let interval = DispatchTimeInterval.milliseconds(Int(sweepMs))
        timer.schedule(deadline: .now() + interval, repeating: interval)
        timer.setEventHandler {
            let dirExists = directoryExists(leasesDir)
            guard dirExists || explicit else { return }
            let live = dirExists ? countLiveLeases(leasesDir: leasesDir, pruneStale: true) : 0
            let snap = DaemonState.shared.snapshot()
            let idleFor = nowEpochMs() - snap.lastActivityAt
            if snap.activeRequests == 0 && live == 0 && idleFor >= idleMs {
                onIdleExit("idle for \(idleFor) ms with 0 live leases (limit \(idleMs) ms)")
            }
        }
        timer.resume()
        return timer
    }
}
