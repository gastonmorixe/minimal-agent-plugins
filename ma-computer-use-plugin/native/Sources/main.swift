import AppKit
import Foundation

/// ComputerUseHelper daemon entry point.
///
/// One Mach-O file (plain swiftc, ad-hoc linker signature) that runs as an
/// accessory process, listens on a unix domain socket and serves the
/// computer-use route set (AX inspect/interact, CGEvent mouse/keyboard,
/// and isolated ScreenCaptureKit capture workers). When a terminal starts it,
/// macOS uses the Accessibility, Screen Recording and Input Monitoring grants of
/// that terminal app.
///
/// Modes:
///   ComputerUseHelper              -> run the daemon (default)
///   ComputerUseHelper --sck-worker -> short-lived SCK capture/targets worker (stdin -> stdout JSON)
///   ComputerUseHelper --check      -> print permission status as JSON and exit
///   ComputerUseHelper --prompt     -> fire permission prompts + open Settings, exit
///   ComputerUseHelper --selftest   -> run the offline checks, exit 0 or 1

func logLine(_ s: String) {
    FileHandle.standardError.write(Data("[ComputerUseHelper] \(s)\n".utf8))
}

let args = CommandLine.arguments

if args.contains("--selftest") {
    exit(SelfTest.run())
}

if args.contains("--sck-worker") {
    exit(CaptureWorker.runWorkerMode())
}

if args.contains("--check") {
    let status = Permissions.status()
    let data = try? JSONSerialization.data(withJSONObject: status, options: [.sortedKeys])
    print(String(data: data ?? Data("{}".utf8), encoding: .utf8) ?? "{}")
    exit(0)
}

if args.contains("--prompt") {
    let r = Permissions.handle(prompt: true, pane: "input")
    let data = try? JSONSerialization.data(withJSONObject: r, options: [.sortedKeys])
    print(String(data: data ?? Data("{}".utf8), encoding: .utf8) ?? "{}")
    // Give the prompts a moment to register.
    Thread.sleep(forTimeInterval: 0.5)
    exit(0)
}

// Daemon mode.
signal(SIGPIPE, SIG_IGN)
// M3: read the identity of this binary now, before a rebuild can change the
// file. A Swift static is lazy, so the first ping would read it too late.
if HelperBinary.identity == nil { logLine("warning: cannot read the identity of this binary") }

// Initialize NSApplication before installing signal/monitor shutdown handlers
// so `terminate(nil)` never races with app startup.
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let sock = Paths.socketPath()
let shutdownLock = NSLock()
var isShuttingDown = false
var serverRef: HTTPServer?
var retainedSources: [AnyObject] = []

func shutdownDaemon(reason: String) {
    shutdownLock.lock()
    if isShuttingDown {
        shutdownLock.unlock()
        return
    }
    isShuttingDown = true
    let srv = serverRef
    shutdownLock.unlock()

    logLine("shutting down: \(reason)")
    // First: release the button, and let `keyPress` release its keys (200 ms
    // maximum), before the exit timer starts.
    InputSessionStore.shared.shutDown()
    SCKWorkerClient.terminateActiveWorker()
    srv?.stop()
    DispatchQueue.main.async {
        NSApplication.shared.terminate(nil)
    }
    // Fallback if NSApplication run loop has not started yet.
    DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.5) {
        exit(0)
    }
}

// A logout or a quit event terminates the app with no call of `shutdownDaemon`.
// A second `shutDown()` is safe.
retainedSources.append(NotificationCenter.default.addObserver(
    forName: NSApplication.willTerminateNotification, object: nil, queue: nil
) { _ in
    InputSessionStore.shared.shutDown()
})

let server = HTTPServer(
    socketPath: sock,
    pingHandler: { Router.pingResponse() },
    onSocketLost: { reason in shutdownDaemon(reason: reason) },
    handler: { route, body, clientGone, endsAt in
        Router.handle(route: route, rawBody: body, clientGone: clientGone, endsAt: endsAt)
    }
)
serverRef = server

do {
    try server.start()
    logLine("listening on \(sock)")
} catch {
    logLine("fatal: \(error.localizedDescription)")
    exit(1)
}

// Accept loop on a background thread; main thread runs the run loop so AppKit /
// NSWorkspace work and libdispatch are serviced.
let acceptThread = Thread {
    server.acceptLoop()
}
acceptThread.stackSize = 4 * 1024 * 1024
acceptThread.start()

// Clean shutdown via dispatch signal sources.
func installSignal(_ sig: Int32, name: String) -> DispatchSourceSignal {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler {
        shutdownDaemon(reason: name)
    }
    src.resume()
    return src
}
retainedSources.append(installSignal(SIGTERM, name: "SIGTERM"))
retainedSources.append(installSignal(SIGINT, name: "SIGINT"))

// Lease-based idle exit monitor.
let idleQueue = DispatchQueue(label: "dev.example.computeruse.idle")
retainedSources.append(
    LeaseMonitor.startIdleMonitor(socketPath: sock, queue: idleQueue) { reason in
        shutdownDaemon(reason: reason)
    }
)

app.run()
