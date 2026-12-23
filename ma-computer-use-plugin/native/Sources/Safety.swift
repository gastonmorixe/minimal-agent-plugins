import CoreGraphics
import Foundation

/// Guardrails for an unsandboxed tool that drives the whole machine. Defaults
/// on: kill switch, coordinate bounds clamp, append-only action log, rate limit.
/// Confirm-mode + overlay are out of scope for v0.1 (need a human present).
final class Safety {
    static let shared = Safety()

    private let lock = NSLock()
    private let logLock = NSLock()
    private let isoFormatter = ISO8601DateFormatter()
    private var recentActionTimes: [Date] = []
    private let rateLimit = 20  // mutating actions per second
    private let actionLogPath: String
    private let disabledFlagPath: String

    init() {
        actionLogPath = Paths.actionLogPath()
        disabledFlagPath = Paths.disabledFlagPath()
    }

    /// True when mutating actions are globally disabled (env or flag file).
    var disabled: Bool {
        if ProcessInfo.processInfo.environment["CUD_DISABLED"] == "1" { return true }
        return FileManager.default.fileExists(atPath: disabledFlagPath)
    }

    /// The kill switch error. It names the switch that is on, because a user
    /// of the compiled CLI has no `cud enable`.
    func disabledMessage() -> String {
        if ProcessInfo.processInfo.environment["CUD_DISABLED"] == "1" {
            return "computer-use is disabled (kill switch: CUD_DISABLED=1). Unset CUD_DISABLED to enable it."
        }
        return "computer-use is disabled (kill switch file: \(disabledFlagPath)). Delete that file to enable it."
    }

    /// Routes that mutate state (input + AX writes). Reads are always allowed.
    static let mutatingRoutes: Set<String> = [
        "perform", "setValue", "mouse", "type", "key", "keypress",
    ]

    /// Gate a mutating action. Returns nil if allowed, or an error dict if blocked.
    func gate(route: String) -> [String: Any]? {
        guard Safety.mutatingRoutes.contains(route) else { return nil }
        if disabled {
            return ["error": disabledMessage()]
        }
        // Rate limit.
        lock.lock()
        let now = Date()
        recentActionTimes = recentActionTimes.filter { now.timeIntervalSince($0) < 1.0 }
        if recentActionTimes.count >= rateLimit {
            lock.unlock()
            return ["error": "rate limit exceeded (\(rateLimit)/s)"]
        }
        recentActionTimes.append(now)
        lock.unlock()
        return nil
    }

    /// Clamp a point to the union of display bounds so we never click off-screen.
    func clamp(_ p: CGPoint) -> CGPoint {
        let b = unionDisplayBounds()
        let x = min(max(p.x, b.minX), b.maxX - 1)
        let y = min(max(p.y, b.minY), b.maxY - 1)
        return CGPoint(x: x, y: y)
    }

    /// Append a JSONL audit record. Typed text is redacted by default.
    func log(route: String, body: [String: Any], status: Int) {
        logLock.lock()
        defer { logLock.unlock() }
        var record: [String: Any] = [
            "ts": isoFormatter.string(from: Date()),
            "route": route,
            "status": status,
        ]
        var safeBody = body
        if route == "type", safeBody["text"] != nil {
            let len = (safeBody["text"] as? String)?.count ?? 0
            safeBody["text"] = "<redacted \(len) chars>"
        }
        record["body"] = safeBody
        guard let data = try? JSONSerialization.data(withJSONObject: record) else { return }
        let line = data + Data("\n".utf8)
        let dir = (actionLogPath as NSString).deletingLastPathComponent
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        if let fh = FileHandle(forWritingAtPath: actionLogPath) {
            fh.seekToEndOfFile()
            fh.write(line)
            try? fh.close()
        } else {
            try? line.write(to: URL(fileURLWithPath: actionLogPath))
        }
    }
}
