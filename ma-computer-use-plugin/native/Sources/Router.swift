import CoreGraphics
import AppKit
import Foundation

/// The identity of the binary file of this process (review M3): the path
/// with no symlinks, the size and the mtime. `ping` gives it as `binary`.
/// The TS client (lib/client.ts `judgePing`) compares it with the file that
/// it would start, and replaces a helper from another build. Daemon mode
/// reads it one time at start (main.swift), so a later rebuild or `touch` of
/// the file does not change the value of a running helper.
enum HelperBinary {
    static let identity: [String: Any]? = read(CommandLine.arguments.first ?? "")

    /// Resolved absolute path of this executable (computed once at startup).
    static let resolvedPath: String? = identity?["path"] as? String

    /// The identity of the file at `arg0`, or nil when it cannot be read.
    /// A relative `arg0` resolves against the current directory, the same as
    /// the exec. An `arg0` with no slash (a PATH lookup) uses the executable
    /// path of the main bundle.
    static func read(_ arg0: String) -> [String: Any]? {
        var path = arg0
        if !path.contains("/") {
            guard let exe = Bundle.main.executablePath else { return nil }
            path = exe
        }
        if !path.hasPrefix("/") {
            path = (FileManager.default.currentDirectoryPath as NSString).appendingPathComponent(path)
        }
        guard let real = realpath(path, nil) else { return nil }
        defer { free(real) }
        let resolved = String(cString: real)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: resolved),
              let size = (attrs[.size] as? NSNumber)?.int64Value,
              let mtime = attrs[.modificationDate] as? Date else { return nil }
        return ["path": resolved, "size": size, "mtime": mtime.timeIntervalSince1970]
    }
}

/// Maps an HTTP route + JSON body to a service call and a JSON response.
/// Enforces the permission gate and safety guardrails before any action.
enum Router {
    static let version = "0.1.0"

    /// The route protocol. The TS client (lib/client.ts `HELPER_PROTOCOL`)
    /// stops a helper that gives a lower number or none. Increase it when a
    /// route or a field changes in a way that an old helper cannot serve.
    /// 2: the `targets` route and the screenshot modes.
    /// 3: the human-input detector and the `inputSession` route. An older helper
    /// posts input also while the user is active.
    static let protocolVersion = 3

    /// The version of the helper code (review N1). The TS client
    /// (lib/client.ts `HELPER_VERSION`) replaces a helper with a lower number
    /// and keeps a helper with a higher number. It does not compare the file
    /// mtime of two paths. Bump it on each change to the helper code that
    /// clients must get, and bump `HELPER_VERSION` to the same number. It alone
    /// cannot refuse an old helper: the client ignores it when it cannot read
    /// the binary. `protocolVersion` does that.
    static let helperVersion = 16

    /// `/ping` handler. It only notes a live lease, so that also a session shorter than
    /// one sweep of `LeaseMonitor` counts. Safe to call off `HTTPServer.work`
    /// concurrently with slow captures or AX calls.
    static func pingResponse(state: DaemonState = .shared) -> (status: Int, json: Any) {
        // The client reads each status that is not 200 as "no helper", and starts one.
        if state.isClosing { return (503, ["error": "the helper stops now"]) }
        let snap = state.snapshot()
        let leaseCount: Int
        if let sock = snap.socketPath {
            leaseCount = LeaseMonitor.countLiveLeases(
                leasesDir: Paths.leasesDir(socketPath: sock),
                pruneStale: false
            ) ?? 0
        } else {
            leaseCount = 0
        }
        if leaseCount > 0 { state.noteLease() }
        var info: [String: Any] = [
            "ok": true,
            "version": version,
            "protocol": protocolVersion,
            "helperVersion": helperVersion,
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "perms": Permissions.status(),
            "disabled": Safety.shared.disabled,
        ]
        info["lastCaptureOkAt"] = snap.lastCaptureOkAt.map { NSNumber(value: $0) } ?? NSNull()
        info["consecutiveTimeouts"] = snap.consecutiveTimeouts
        info["activeWorkerPid"] = snap.activeWorkerPid.map { Int($0) } ?? NSNull()
        info["socketInode"] = NSNumber(value: snap.socketInode)
        info["leaseCount"] = leaseCount
        // M3: the build identity. It needs no new protocol: an old plugin
        // ignores the field.
        if let binary = HelperBinary.identity { info["binary"] = binary }
        return (200, info)
    }

    /// - clientGone: true when the client closed its connection. Do not keep it
    ///   after this call.
    /// - endsAt: when the client stops to wait, on `HumanActivityMonitor.uptime`.
    static func handle(route: String, rawBody: [String: Any],
                       clientGone: @escaping () -> Bool = { false },
                       endsAt: TimeInterval = .infinity) -> (status: Int, json: Any) {
        let body = Body(rawBody)
        let result: (status: Int, json: Any)
        if route == "ping" {
            return pingResponse()
        } else if route == "inputSession" {
            result = handleSession(body, clientGone: clientGone, store: .shared, effects: .live)
        } else if route == "open" {
            result = handleOpen(body, clientGone: clientGone, endsAt: endsAt, store: .shared, effects: .live)
        } else if Safety.mutatingRoutes.contains(route) {
            result = handleInput(route, body, clientGone: clientGone, endsAt: endsAt,
                                 store: .shared, effects: .live)
        } else {
            let read = runRead(id: body.string("inputSession"), clientGone: clientGone, store: .shared,
                               cursor: InputEffects.live.cursor, drawn: { AgentCursor.send($0) },
                               used: { StatusFeed.shared.send(.used) }) {
                handleRead(route, body, clientGone: clientGone, endsAt: endsAt)
            }
            switch read {
            case .success(let reply): return reply
            case .failure(let stop): result = stopReply(stop)
            }
        }
        // After the reply is ready: also a refused input shows the status.
        StatusFeed.shared.send(.after(status: result.status))
        Safety.shared.log(route: route, body: rawBody, status: result.status)
        return result
    }

    /// One read, with the events of the drawn cursor and the status icon.
    /// - id: the session of a batch, which stays open while the read runs, or nil.
    /// - drawn: the drawn cursor only, for a read with no session. A visible cursor
    ///   stays during the read, and a hidden one does not appear.
    /// - used: a read with no session. It comes after `read`: an icon that appears
    ///   during a screenshot could be in the picture.
    static func runRead<T>(id: String?, clientGone: @escaping () -> Bool, store: InputSessionStore,
                           cursor: (CursorEvent) -> Void, drawn: (CursorEvent) -> Void, used: () -> Void,
                           read: () -> T) -> Result<T, InputStop> {
        guard let id else {
            drawn(.begin(.working, at: nil))
            defer {
                drawn(.end)
                used()
            }
            return .success(read())
        }
        // `begin` runs after the check of the session: an expired one shows no "on".
        let result = store.read(id: id, clientGone: clientGone, begin: { cursor(.begin(.working, at: nil)) }, body: read)
        switch result {
        case .success: cursor(.end)
        case .failure(let stop): tellStop(stop, cursor)
        }
        return result
    }

    /// Tell the stop of a request that sent no `.begin`. An expired session tells
    /// nothing: the cursor and the "on" can be from the open batch of another client.
    static func tellStop(_ stop: InputStop, _ cursor: (CursorEvent) -> Void) {
        if stop != .sessionExpired { cursor(.stopped(stop)) }
    }

    /// The 403 when Accessibility is absent, else nil.
    static func accessibilityError() -> (status: Int, json: Any)? {
        if Permissions.accessibilityTrusted(prompt: false) { return nil }
        return (403, [
            "error": "Accessibility permission not granted",
            "perms": Permissions.status(),
            "hint": "Call Computer{action:\"perms\",prompt:true}. " + Permissions.grantHint,
        ])
    }

    /// Each route that posts no input. It writes its own log line.
    private static func handleRead(_ route: String, _ body: Body,
                                   clientGone: @escaping () -> Bool,
                                   endsAt: TimeInterval) -> (status: Int, json: Any) {
        if route == "perms" {
            let prompt = body.bool("prompt") ?? false
            let r = Permissions.handle(prompt: prompt, pane: body.string("pane"))
            // System Settings can come to the front.
            if prompt { InputSessionStore.shared.focusMoves.note() }
            return (200, r)
        }

        // `apps` only needs NSWorkspace; `screenshot` checks Screen Recording
        // itself. Everything else (AX reads + event posting) needs Accessibility.
        let noAXNeeded: Set<String> = ["apps", "screenshot", "targets"]
        if !noAXNeeded.contains(route), let refused = accessibilityError() { return refused }

        // A number that does not fit its native type must not trap the daemon.
        if let message = rangeError(body) ?? targetTypeError(body) {
            Safety.shared.log(route: route, body: body.raw, status: 400)
            return (400, ["error": message])
        }

        let result: (status: Int, json: Any)
        switch route {
        case "apps":
            result = (200, ["apps": AXService.apps()])
        case "windows":
            result = wrap(AXService.windows(pid: pidArg(body), bundleId: body.string("bundleId")))
        case "snapshot":
            let (tp, tw, tcode) = resolveReadTarget(body)
            if let tcode { result = (409, ["error": readTargetError(tcode), "code": tcode]); break }
            var opts = AXService.SnapshotOptions()
            if let d = body.int("maxDepth") { opts.maxDepth = min(max(1, d), 50) }
            if let n = body.int("maxNodes") { opts.maxNodes = min(max(1, n), 5000) }
            if let v = body.bool("visibleOnly") { opts.visibleOnly = v }
            if let f = body.bool("flatten") { opts.flatten = f }
            switch snapshotFormat(body) {
            case .json:
                result = wrap(AXService.snapshot(pid: tp, bundleId: body.string("bundleId"),
                                                 options: opts, windowRoot: tw,
                                                 clientGone: clientGone, endsAt: endsAt))
            case .compact(let mode):
                result = wrap(AXService.snapshotText(
                    pid: tp, bundleId: body.string("bundleId"), options: opts, mode: mode,
                    includeMenuBar: body.bool("includeMenuBar") ?? false,
                    boxes: body.bool("boxes") ?? false, windowRoot: tw,
                    clientGone: clientGone, endsAt: endsAt))
            case .unknown:
                result = (400, ["error": "unknown snapshot format", "hint": "use interactive, text or json"])
            }
        case "find":
            let (fp, fw, fcode) = resolveReadTarget(body)
            if let fcode { result = (409, ["error": readTargetError(fcode), "code": fcode]); break }
            let findLimit = readLimit(route, body.int("limit"))
            result = wrap(AXService.find(
                role: body.string("role"), title: body.string("title"),
                identifier: body.string("identifier"), valueContains: body.string("valueContains"),
                pid: fp, bundleId: body.string("bundleId"),
                limit: findLimit, windowRoot: fw,
                clientGone: clientGone, endsAt: endsAt))
        case "elementAtPoint":
            guard let x = body.cgFloat("x"), let y = body.cgFloat("y") else {
                result = (400, ["error": "elementAtPoint requires x and y"]); break
            }
            result = wrap(AXService.elementAtPoint(x: x, y: y))
        case "focused":
            result = wrap(AXService.focused())
        case "describe":
            guard let el = body.string("el") else { result = (400, ["error": "describe requires el"]); break }
            result = wrap(AXService.describe(handle: el))
        case "getValue":
            guard let el = body.string("el") else { result = (400, ["error": "getValue requires el"]); break }
            result = wrap(AXService.getValue(handle: el))
        case "screenshot":
            result = handleScreenshot(body)
        case "targets":
            let targetLimit = readLimit(route, body.int("limit"))
            result = wrap(TargetsService.targets(
                pid: pidArg(body), bundleId: body.string("bundleId"), title: body.string("title"),
                visibleOnly: body.bool("visibleOnly") ?? true, limit: targetLimit))
        default:
            result = (404, ["error": "unknown route \(route)"])
        }

        Safety.shared.log(route: route, body: body.raw, status: result.status)
        return result
    }

    // MARK: - Sub-handlers

    /// The maximum number of matches or windows of a read. `targets` has a high
    /// one: the window lookup of `wait` (lib/batch.ts) needs the full list.
    static func readLimit(_ route: String, _ limit: Int?) -> Int {
        route == "targets" ? min(max(1, limit ?? 50), 10_000) : min(max(1, limit ?? 25), 500)
    }

    /// The 409 when the keys would not go to the target app, else nil. Call it
    /// immediately before the input.
    static func keyFocusError(_ target: AXService.InputTarget?) -> (status: Int, json: Any)? {
        guard let target, let refused = keyFocusRefusal(AXService.keyFocus(targetPid: target.pid)) else { return nil }
        return (409, refused)
    }

    /// The 409 body for a key focus, or nil when the keys can go. Pure.
    static func keyFocusRefusal(_ focus: AXService.KeyFocus) -> [String: String]? {
        switch focus {
        case .target: return nil
        case .other:
            return ["error": "the keyboard focus is not in the target app; no input was sent",
                    "code": "window_not_focused"]
        case .unreadable:
            return ["error": "the keyboard focus could not be read, so the target app is not proven to get the keys; no input was sent",
                    "code": "focus_unreadable"]
        }
    }

    /// The 409 when `p` is not in the target window, or not in the target app
    /// when the target names no window, else nil. Call it immediately before
    /// the press or the scroll.
    static func pointError(_ p: CGPoint, _ target: AXService.InputTarget?,
                           limit: TimeInterval) -> (status: Int, json: Any)? {
        guard let target else { return nil }
        if AXService.pointIsInTarget(p, window: target.window, pid: target.pid, limit: limit) { return nil }
        let place = target.window == nil ? "app" : "window"
        return (409, ["error": "the element at the point is not in the target \(place), or it could not be read; no input was sent",
                      "code": "point_not_in_window"])
    }

    private static func handleScreenshot(_ body: Body) -> (status: Int, json: Any) {
        var req = ShotRequest()
        req.mode = body.string("mode") ?? "screen"
        guard ["screen", "area", "window", "app"].contains(req.mode) else {
            return (400, ["error": "unknown screenshot mode \(req.mode)", "hint": "use screen, area, window or app"])
        }
        req.format = body.string("format") ?? "path"
        req.displayIndex = body.int("display")
        req.displayId = body.int("displayId").flatMap { UInt32(exactly: $0) }
        req.windowId = body.int("windowId").flatMap { UInt32(exactly: $0) }
        req.el = body.string("el")
        req.pid = pidArg(body)
        req.bundleId = body.string("bundleId")
        req.title = body.string("title")
        req.cursor = body.bool("cursor")
        if body.any("maxSize") != nil {
            guard let m = body.int("maxSize"), m >= 64 else {
                return (400, ["error": "maxSize must be a number of 64 or more (long edge in pixels)"])
            }
            req.maxSize = m
        }
        switch req.mode {
        case "area":
            guard let x = body.double("x"), let y = body.double("y"),
                  let w = body.double("w"), let h = body.double("h") else {
                return (400, ["error": "area requires x, y, w and h (global points)"])
            }
            guard w > 0, h > 0 else { return (400, ["error": "area requires w > 0 and h > 0"]) }
            req.rect = CGRect(x: x, y: y, width: w, height: h)
        case "window":
            guard req.windowId != nil || req.el != nil || req.pid != nil || req.bundleId != nil else {
                return (400, ["error": "window mode requires windowId, el, pid or bundleId",
                              "hint": "call Computer{action:\"targets\"} to list windows"])
            }
        case "app":
            guard req.pid != nil || req.bundleId != nil else {
                return (400, ["error": "app mode requires pid or bundleId",
                              "hint": "call Computer{action:\"targets\"} to list apps and windows"])
            }
        default:
            break
        }
        guard let out = resolveOutputDir(body.string("outputDir"), defaultDir: defaultShotDir()) else {
            return (400, ["error": "outputDir must be an absolute path",
                          "hint": "pass a path that starts with / or ~/"])
        }
        req.outputDir = out.dir
        req.defaultDir = out.isDefault
        let r = ScreenshotService.capture(req)
        if r.status != 200 { return (r.status, r.json) }
        return wrap(r.json)
    }

    // MARK: - utils

    /// The body keys that become a fixed-size native integer, with the range
    /// of that type.
    static let ranged: [(key: String, range: ClosedRange<Int64>, type: String)] = [
        ("pid", Int64(Int32.min)...Int64(Int32.max), "pid_t (Int32)"),
        ("windowId", 0...Int64(UInt32.max), "CGWindowID (UInt32)"),
        ("displayId", 0...Int64(UInt32.max), "CGDirectDisplayID (UInt32)"),
        ("dx", Int64(Int32.min)...Int64(Int32.max), "Int32"),
        ("dy", Int64(Int32.min)...Int64(Int32.max), "Int32"),
    ]

    /// A 400 error text when a number in the body does not fit its native
    /// type, else nil. Pure, so the self-test can call it.
    static func rangeError(_ body: Body) -> String? {
        for r in ranged where !body.intFits(r.key, r.range) {
            return "\(r.key) is out of range: it must be an integer from \(r.range.lowerBound) to \(r.range.upperBound) (\(r.type))"
        }
        return nil
    }

    /// A 400 error text when a target key is present but has a wrong type,
    /// else nil. Without it, input goes to the front app. Pure.
    static func targetTypeError(_ body: Body) -> String? {
        for key in ["pid", "windowId"] where body.any(key) != nil && body.int(key) == nil {
            return "\(key) must be an integer"
        }
        for key in ["bundleId", "el", "inputSession"] where body.any(key) != nil && body.string(key) == nil {
            return "\(key) must be a string"
        }
        return nil
    }

    /// A 400 error text for a scroll with a window target and no point, else
    /// nil: that scroll goes to the window below the pointer. Pure.
    static func targetedScrollError(_ route: String, _ body: Body) -> String? {
        guard route == "mouse", body.string("op") == "scroll",
              body.int("windowId") != nil || body.string("el") != nil,
              body.cgFloat("x") == nil || body.cgFloat("y") == nil else { return nil }
        return "mouse scroll with windowId or el requires x and y: a point in that window"
    }

    /// The windowId body key as a UInt32, when present and in range.
    static func windowIdArg(_ body: Body) -> UInt32? {
        body.int("windowId").flatMap { UInt32(exactly: $0) }
    }

    enum SnapshotRequest: Equatable {
        case json
        case compact(SnapshotFormat.Mode)
        case unknown
    }

    /// The `format` of a snapshot. The default stays `json`, for an old plugin.
    /// Pure, so the self-test can call it.
    static func snapshotFormat(_ body: Body) -> SnapshotRequest {
        guard body.any("format") != nil else { return .json }
        guard let name = body.string("format") else { return .unknown }
        if name == "json" { return .json }
        return SnapshotFormat.Mode(rawValue: name).map { .compact($0) } ?? .unknown
    }

    /// The error text for an activate outcome, for input routes and activate.
    static func activateError(_ outcome: AXService.ActivateOutcome) -> String {
        switch outcome {
        case .ok: return "app activated"
        case .notFound: return "app not found"
        case .notFrontmost: return "app activated but is not frontmost; retry or choose another target"
        case .ambiguousWindow: return "ambiguous window; several windows match the target"
        case .windowNotFound: return "window not found in the app; re-check with windows"
        case .windowNotFocused:
            return "window activated but does not have the focus; the main window could not be read or another window has the focus"
        case .staleElement: return "stale or unknown el; re-snapshot"
        case .stopped: return "input stopped"
        }
    }

    /// The machine-readable code for an activate outcome, put on every 409.
    static func activateCode(_ outcome: AXService.ActivateOutcome) -> String {
        switch outcome {
        case .ok: return "ok"
        case .notFound: return "not_found"
        case .notFrontmost: return "not_frontmost"
        case .ambiguousWindow: return "ambiguous_window"
        case .windowNotFound: return "window_not_found"
        case .windowNotFocused: return "window_not_focused"
        case .staleElement: return "stale_element"
        case .stopped: return "input_stopped"
        }
    }

    /// Resolve the windowId/el target for a read (snapshot/find). Returns the
    /// pid and the matched window when the target names one, or an error code
    /// when the target was named but could not be used. A named target that
    /// matches no window is an error, so a read never silently falls back to
    /// the whole app. With no window target, falls back to pid/bundleId (or
    /// the frontmost app).
    static func resolveReadTarget(_ body: Body) -> (pid: pid_t?, window: AXUIElement?, code: String?) {
        guard body.int("windowId") != nil || body.string("el") != nil else {
            return (pidArg(body), nil, nil)
        }
        let (target, pid) = AXService.windowTarget(windowId: windowIdArg(body), windowEl: body.string("el"))
        if let code = readTargetCode(target) { return (nil, nil, code) }
        if case .window(let w) = target { return (pid, w, nil) }
        return (pid, nil, nil)  // el in the menu bar or the app itself: app-level read
    }

    /// The error code of a read target, or nil when the read can start. Only
    /// `target_gone` proves that the window is closed: `wait gone` takes it as
    /// a success (lib/batch.ts). A window on another Space is not gone.
    static func readTargetCode(_ target: AXService.WindowTarget) -> String? {
        switch target {
        case .window, .none: return nil
        case .ambiguous: return "ambiguous_window"
        case .windowNotFound: return "window_not_found"
        case .unresolved: return "target_gone"
        case .staleElement: return "stale_element"
        }
    }

    /// The error text for a read-target code.
    static func readTargetError(_ code: String) -> String {
        switch code {
        case "ambiguous_window": return "ambiguous window; several windows match the target"
        case "target_gone": return "window is closed or gone; re-check with windows"
        case "window_not_found":
            return "window not readable in the app now (another Space, or no answer); re-check with windows"
        case "stale_element": return "stale or unknown el; re-snapshot"
        default: return "window target could not be resolved"
        }
    }

    /// The screenshot folder: `~` expanded. Nil when the result is not an
    /// absolute path (a 400 error). `isDefault` compares the same expanded
    /// path with the default folder.
    static func resolveOutputDir(_ raw: String?, defaultDir: String) -> (dir: String, isDefault: Bool)? {
        guard let raw else { return (defaultDir, true) }
        let dir = (raw as NSString).expandingTildeInPath
        guard dir.hasPrefix("/") else { return nil }
        let same = (dir as NSString).standardizingPath == (defaultDir as NSString).standardizingPath
        return (dir, same)
    }

    /// The body `pid`. `rangeError` gave 400 before for a value that does not
    /// fit, so `Int32(exactly:)` never drops a valid pid here.
    static func pidArg(_ body: Body) -> pid_t? {
        body.int("pid").flatMap { pid_t(exactly: $0) }
    }

    static func parseButton(_ s: String?) -> CGMouseButton {
        switch (s ?? "left").lowercased() {
        case "right": return .right
        case "center", "middle": return .center
        default: return .left
        }
    }

    static func wrap(_ dict: [String: Any]) -> (status: Int, json: Any) {
        if let _ = dict["error"] {
            if dict["stale"] as? Bool == true || dict["code"] as? String == "secure_field" { return (409, dict) }
            return (200, dict)  // soft errors (app not found etc) returned 200 with error field
        }
        return (200, dict)
    }

    private static func defaultShotDir() -> String {
        Paths.defaultShotDir()
    }
}
