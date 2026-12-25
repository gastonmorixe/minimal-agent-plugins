import Foundation

// Checks of the "no window server" decision, with fake facts. They run before the gate
// in `SelfTest.run`, so they must make no event and no event source.

extension SelfTest {
    static func windowServerChecks() {
        // The names give the case that the facts stand for. Only the first was seen on a real Mac.
        let cases: [(String, WindowServer.Port, Bool, Bool)] = [
            ("no WindowServer", .unknownService, false, true),
            ("a desktop, also locked", .found, true, false),
            ("outside the login session", .found, false, false),
            ("a port with a new name", .unknownService, true, false),
            ("a refused lookup", .unclear, false, false),
        ]
        for (name, port, session, absent) in cases {
            check(WindowServer.isAbsent(port: port, hasSession: { session }) == absent, "window server: \(name)")
        }
        check(WindowServer.port(ofLookup: 0) == .found && WindowServer.port(ofLookup: 1102) == .unknownService
              && WindowServer.port(ofLookup: 1100) == .unclear, "window server: the lookup results")
        check(WindowServer.refusal(absent: false) == nil, "window server: no refusal on a usual Mac")

        // The refusal is first: a hint about permissions would be wrong here.
        let input: [(String, [String: Any])] = [
            ("type", ["text": "a"]), ("key", ["key": "a"]), ("mouse", ["op": "click", "x": 1, "y": 1]),
            ("inputSession", ["op": "begin"]),
        ]
        for (route, body) in input {
            let rig = RouteRig()
            rig.noWindowServer = true
            rig.trusted = false
            let r = rig.send(route, body)
            check(r.status == 503 && r.body["code"] as? String == "no_window_server"
                  && r.body["error"] as? String == WindowServer.message
                  && rig.log.isEmpty && rig.taps == 0 && rig.events.isEmpty, "no window server refuses \(route)")
        }
        let rig = RouteRig()
        rig.noWindowServer = true
        check(rig.send("inputSession", ["op": "end", "session": "x"]).status == 200, "no window server: session end has no gate")
        openWindowServerCheck()
    }
}
