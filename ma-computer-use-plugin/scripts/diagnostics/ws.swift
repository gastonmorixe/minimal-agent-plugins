// Shows the two facts that the helper uses to find a Mac with no WindowServer
// (native/Sources/WindowServer.swift). Use it on a Mac with a desktop to check that the
// helper does not refuse input there: at the desktop, over SSH, and with a locked screen.
//
// Run it in the folder of this plugin:
//
//   swiftc scripts/diagnostics/ws.swift -o /tmp/ws && /tmp/ws
//   sleep 20; /tmp/ws          # lock the screen in these 20 s, then read the result
//   /tmp/ws event              # also make one key event. It posts nothing.
//
// The facts:
//
//   port      The answer of launchd for com.apple.windowserver.active, the port that
//             SkyLight connects to. 0 is found. 1102 is "unknown service".
//   session   If CGSessionCopyCurrentDictionary() gives the login session. It can be nil
//             for a process outside that session, also when a WindowServer runs.
//
// The helper refuses input only when port is 1102 and session is nil. That is correct
// only on a Mac with no WindowServer. A "refuses input" on a Mac with a desktop is an
// error in the helper: record the full output.
//
// `event` makes a key event as the helper does. With no WindowServer, macOS never returns
// from that call, so the program stops after 5 s with "Alarm clock".
//
// The builds compile only native/Sources, so this file is not in the helper.

import CoreGraphics
import Darwin
import Foundation

setvbuf(stdout, nil, _IONBF, 0)

typealias LookUp = @convention(c) (mach_port_t, UnsafePointer<CChar>, UnsafeMutablePointer<mach_port_t>) -> kern_return_t

/// The launchd result, or nil when macOS has no `bootstrap_look_up`. Swift does not import it.
func lookUp(_ name: String) -> kern_return_t? {
    guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "bootstrap_look_up") else { return nil }
    var port = mach_port_t(MACH_PORT_NULL)
    return unsafeBitCast(symbol, to: LookUp.self)(bootstrap_port, name, &port)
}

let port = lookUp("com.apple.windowserver.active")
let session = CGSessionCopyCurrentDictionary() as? [String: Any]
print("port:      \(port.map(String.init) ?? "no lookup function")")
print("session:   \(session == nil ? "nil" : "found")")
if let session {
    // They show that the test was at the desktop, or with a locked screen.
    print("  on console: \(session["kCGSSessionOnConsoleKey"] as? Bool ?? false)")
    print("  locked:     \(session["CGSSessionScreenIsLocked"] as? Bool ?? false)")
}
print("over SSH:  \(ProcessInfo.processInfo.environment["SSH_CONNECTION"] != nil)")
print("macOS:     \(ProcessInfo.processInfo.operatingSystemVersionString)")
print("helper:    \(port == 1102 && session == nil ? "refuses input (no_window_server)" : "permits input")")

if CommandLine.arguments.contains("event") {
    print("event:     (5 s maximum)")
    alarm(5)
    let source = CGEventSource(stateID: .hidSystemState)
    let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
    print("event:     \(event == nil ? "nil" : "made, not posted")")
}
