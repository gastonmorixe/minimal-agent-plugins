import CoreGraphics
import Darwin
import Foundation

/// Finds a Mac that runs with no WindowServer, for example a headless Mac where
/// launchd has the service disabled. There, macOS never returns from a call that
/// makes an event with, or reads the state of, a `.hidSystemState` source: SkyLight
/// waits for a lock of its own (seen on macOS 27.3.1). So each input route and the
/// self-test ask here before the first such call.
enum WindowServer {
    /// The answer of launchd about the port that SkyLight itself connects to.
    enum Port: Equatable {
        case found
        /// launchd knows no such service.
        case unknownService
        /// No clear answer, for example a sandbox refusal.
        case unclear
    }

    /// The error code of an input route.
    static let code = "no_window_server"
    /// The exit code of `--selftest`: `EX_UNAVAILABLE`. A failed check gives 1. Keep it
    /// the same as `NO_WINDOW_SERVER_EXIT` in `lib/build-helper.ts` and in
    /// `scripts/computer-use-helper.ts` of the CLI.
    static let exitCode: Int32 = 69
    static let message =
        "no window server: macOS runs with no WindowServer process, so it cannot make input events. " +
        "Use a Mac with a desktop session."

    /// True only when the two facts agree. A session dictionary alone is not sufficient:
    /// it can be nil for a process outside the login session, for example over SSH. And
    /// the port name is not a public API, so a new macOS can change it. In doubt the
    /// input continues, as before this check.
    static func isAbsent(port: Port, hasSession: () -> Bool) -> Bool {
        port == .unknownService && !hasSession()
    }

    /// Reads the Mac. It makes no event and no event source.
    static func isAbsent() -> Bool {
        isAbsent(port: livePort(), hasSession: { CGSessionCopyCurrentDictionary() != nil })
    }

    /// The refusal of an input route, or nil.
    static func refusal(absent: Bool) -> (status: Int, json: Any)? {
        absent ? (503, ["ok": false, "code": code, "error": message]) : nil
    }

    static func port(ofLookup result: kern_return_t) -> Port {
        switch result {
        case KERN_SUCCESS: return .found
        case 1102: return .unknownService // BOOTSTRAP_UNKNOWN_SERVICE in bootstrap.h
        default: return .unclear
        }
    }

    /// Swift does not import `bootstrap_look_up`, so find it by name.
    private static func livePort() -> Port {
        typealias LookUp = @convention(c) (mach_port_t, UnsafePointer<CChar>, UnsafeMutablePointer<mach_port_t>) -> kern_return_t
        let anyImage = UnsafeMutableRawPointer(bitPattern: -2) // RTLD_DEFAULT
        guard let symbol = dlsym(anyImage, "bootstrap_look_up") else { return .unclear }
        var found = mach_port_t(MACH_PORT_NULL)
        let result = unsafeBitCast(symbol, to: LookUp.self)(bootstrap_port, "com.apple.windowserver.active", &found)
        if result == KERN_SUCCESS { mach_port_deallocate(mach_task_self_, found) }
        return port(ofLookup: result)
    }
}
