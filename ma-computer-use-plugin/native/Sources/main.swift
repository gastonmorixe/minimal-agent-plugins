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
///   ComputerUseHelper --selftest   -> run the offline checks, exit 0, 1 or 69 (no window server)

func logLine(_ s: String) {
    try? FileHandle.standardError.write(contentsOf: Data("[ComputerUseHelper] \(s)\n".utf8))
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
var serverRef: HTTPServer?
var retainedSources: [AnyObject] = []

// All exits use one `AppShutdown`. Its queue is not the main queue, because a
// request can wait for the main thread in `onMainSync`.
let shutdownQueue = DispatchQueue(label: "dev.example.computeruse.shutdown")
let appShutdown = AppShutdown(queue: shutdownQueue) { reason in
    logLine("shutting down: \(reason)")
    // First: release the button, and let `keyPress` release its keys (200 ms
    // maximum).
    InputSessionStore.shared.shutDown()
    SCKWorkerClient.terminateActiveWorker()
    serverRef?.stop()
}

// A logout or a quit event asks the delegate first.
let quitDelegate = QuitDelegate(appShutdown)
app.delegate = quitDelegate

// For an exit that did not ask the delegate. A second `shutDown()` is safe.
retainedSources.append(NotificationCenter.default.addObserver(
    forName: NSApplication.willTerminateNotification, object: nil, queue: nil
) { _ in
    if !appShutdown.finished { InputSessionStore.shared.shutDown() }
})

let server = HTTPServer(
    socketPath: sock,
    pingHandler: { Router.pingResponse() },
    onSocketLost: { reason in appShutdown.start(reason: reason) },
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
AgentCursor.prepare()
StatusIcon.prepare()
let acceptThread = Thread {
    server.acceptLoop()
}
acceptThread.stackSize = 4 * 1024 * 1024
acceptThread.start()

// Clean shutdown via dispatch signal sources.
func installSignal(_ sig: Int32, name: String) -> DispatchSourceSignal {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: shutdownQueue)
    src.setEventHandler {
        appShutdown.start(reason: name)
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
        appShutdown.start(reason: reason)
    }
)

app.run()
