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
        return (defaultLogsDir as NSString).appendingPathComponent("actions.log")
    }

    static var defaultLogsDir: String {
        (NSHomeDirectory() as NSString).appendingPathComponent("Library/Logs/ma-computer-use")
    }

    static func defaultShotDir(env: [String: String] = ProcessInfo.processInfo.environment) -> String {
        (supportDir(env: env) as NSString).appendingPathComponent("screenshots")
    }

    // MARK: - Private files (H-06)

    static let privateDirMode: mode_t = 0o700
    static let privateFileMode: mode_t = 0o600

    /// True for a default folder of the helper. Only such a folder gets a new
    /// mode when it exists. `CUD_DIR`, `CUD_SOCK` and `CUD_ACTION_LOG` can name
    /// a folder that other programs or users share, so it keeps its mode.
    static func ownsDir(_ dir: String) -> Bool {
        let path = (dir as NSString).standardizingPath
        return [supportDir(env: [:]), defaultLogsDir, defaultShotDir(env: [:])]
            .contains { ($0 as NSString).standardizingPath == path }
    }

    /// Make a folder that only the user can open. A folder that exists gets
    /// the mode only when it is `owned`. A failed mode change is ignored.
    static func makePrivateDir(_ dir: String, owned: Bool) throws {
        let fm = FileManager.default
        let existed = fm.fileExists(atPath: dir)
        try fm.createDirectory(atPath: dir, withIntermediateDirectories: true,
                               attributes: [.posixPermissions: Int(privateDirMode)])
        guard owned || !existed else { return }
        // With a slash at the end, `O_NOFOLLOW` follows a symlink.
        var path = dir
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        let fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return }
        _ = fchmod(fd, privateDirMode)
        close(fd)
    }

    /// Append to a file that only the user can read. A file that exists gets
    /// the mode too, before the write. The target of a symlink gets the data,
    /// but keeps its mode. A failed mode change is ignored.
    static func appendPrivate(_ data: Data, to path: String) {
        let flags = O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC
        var fd = open(path, flags | O_NOFOLLOW, privateFileMode)
        if fd >= 0 {
            _ = fchmod(fd, privateFileMode)
        } else if errno == ELOOP {
            fd = open(path, flags, privateFileMode)
        }
        guard fd >= 0 else { return }
        let fh = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        try? fh.write(contentsOf: data)
        try? fh.close()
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

    /// The pause after a given point of a `path`, in microseconds. For a live test,
    /// `CUD_PATH_PAUSE_MS` (8 to 50) changes it, but only with a `CUD_SOCK` that is not
    /// the shared socket. The time plan reads the same value.
    static func pathPointPause(env: [String: String] = ProcessInfo.processInfo.environment) -> useconds_t {
        guard socketPath(env: env) != socketPath(env: [:]),
              let ms = env["CUD_PATH_PAUSE_MS"].flatMap(useconds_t.init), (8...50).contains(ms) else { return 20_000 }
        return ms * 1000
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
