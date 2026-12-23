import Foundation

/// Shared filesystem locations and timeout/idle settings for ComputerUseHelper.
/// Mirrors `lib/paths.ts` so `CUD_DIR`, `CUD_SOCK`, `CUD_DISABLED_FLAG`, and
/// `CUD_ACTION_LOG` behave identically in Swift and TypeScript.
enum Paths {
    static func supportDir(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let dir = env["CUD_DIR"], !dir.isEmpty { return dir }
        return (NSHomeDirectory() as NSString)
            .appendingPathComponent("Library/Application Support/ma-computer-use")
    }

    static func socketPath(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let s = env["CUD_SOCK"], !s.isEmpty { return s }
        return (supportDir(env: env) as NSString).appendingPathComponent("cud.sock")
    }

    static func disabledFlagPath(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let s = env["CUD_DISABLED_FLAG"], !s.isEmpty { return s }
        return (supportDir(env: env) as NSString).appendingPathComponent("disabled")
    }

    static func actionLogPath(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        if let s = env["CUD_ACTION_LOG"], !s.isEmpty { return s }
        let logsDir = (NSHomeDirectory() as NSString)
            .appendingPathComponent("Library/Logs/ma-computer-use")
        return (logsDir as NSString).appendingPathComponent("actions.log")
    }

    static func defaultShotDir(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        (supportDir(env: env) as NSString).appendingPathComponent("screenshots")
    }

    /// Daemon lifetime flock file (`<sock>.lock`). Distinct from the TS client's
    /// `<sock>.spawn.lock` so the two locks never deadlock.
    static func lockPath(socketPath: String) -> String {
        socketPath + ".lock"
    }

    /// Multi-session lease directory (`<sock>.leases`).
    static func leasesDir(socketPath: String) -> String {
        socketPath + ".leases"
    }

    /// Hard timeout for one capture/window-list worker call, in ms.
    /// Default 10000 ms (matching `Bridge.defaultTimeout`).
    static func captureTimeoutMs(env: [String: String] = ProcessInfo.processInfo.environment) -> Int {
        if let raw = env["CUD_CAPTURE_TIMEOUT_MS"],
           let val = Int(raw.trimmingCharacters(in: .whitespaces)),
           val > 0 {
            return val
        }
        return Int(Bridge.defaultTimeout * 1000)
    }

    /// Idle exit threshold in ms (`CUD_IDLE_MS`, default 600_000 ms).
    /// `explicit` is true when `CUD_IDLE_MS` is set to a positive integer.
    static func idleTimeoutMs(env: [String: String] = ProcessInfo.processInfo.environment) -> (ms: Int64, explicit: Bool) {
        if let raw = env["CUD_IDLE_MS"],
           let val = Int64(raw.trimmingCharacters(in: .whitespaces)),
           val > 0 {
            return (val, true)
        }
        return (600_000, false)
    }
}
