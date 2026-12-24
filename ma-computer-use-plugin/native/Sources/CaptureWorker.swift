import CoreGraphics
import Foundation

/// Serialized short-lived ScreenCaptureKit worker client (parent side) and
/// `--sck-worker` entrypoint (child side).
///
/// The long-lived daemon process makes ZERO ScreenCaptureKit calls so it never
/// opens an `RPDaemonProxy` XPC connection to `/usr/libexec/replayd`. Every
/// `SCShareableContent` and `SCScreenshotManager` call runs inside a short-lived
/// child spawned via `Foundation.Process` (`posix_spawn` without `SETSID` or
/// `responsibility_spawnattrs_setdisclaim`), serialized behind `serialQueue` so
/// two workers never run concurrently at the same executable path.
enum SCKWorkerClient {
    private static let serialQueue = DispatchQueue(label: "dev.example.computeruse.sck-worker")
    private static let pidLock = NSLock()
    private static var activePid: Int32?

    /// Terminate any currently running worker child during daemon shutdown.
    static func terminateActiveWorker() {
        pidLock.lock()
        let pid = activePid
        pidLock.unlock()
        guard let pid, pid > 0 else { return }
        _ = kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(0.3)
        while Date() < deadline {
            if kill(pid, 0) != 0 && errno == ESRCH { return }
            usleep(20_000)
        }
        _ = kill(pid, SIGKILL)
    }

    // MARK: - High-level operations called by parent daemon

    static func targets(
        pid: Int32?,
        bundleId: String?,
        title: String?,
        visibleOnly: Bool,
        limit: Int
    ) -> [String: Any] {
        if !Permissions.screenRecordingGranted() {
            return [
                "error": "screen recording permission not granted",
                "hint": "Call perms with prompt:true. " + Permissions.grantHint,
            ]
        }
        guard #available(macOS 14.0, *) else {
            return ["error": "targets needs macOS 14 or later"]
        }
        var payload: [String: Any] = [
            "op": "targets",
            "visibleOnly": visibleOnly,
            "limit": limit,
        ]
        if let pid { payload["pid"] = Int(pid) }
        if let bundleId { payload["bundleId"] = bundleId }
        if let title { payload["title"] = title }
        let res = invoke(what: "the window list", payload: payload)
        return res.json
    }

    static func windowIds(
        pid: Int32,
        axWindows: [(frame: CGRect?, title: String?)]
    ) -> (ids: [UInt32?], error: String?) {
        let none = [UInt32?](repeating: nil, count: axWindows.count)
        if axWindows.isEmpty { return ([], nil) }
        if !Permissions.screenRecordingGranted() {
            return (none, "screen recording permission not granted: no windowId. Call perms with prompt:true.")
        }
        guard #available(macOS 14.0, *) else {
            return (none, "windowId needs macOS 14 or later")
        }
        let serialized: [[String: Any]] = axWindows.map { w in
            var entry: [String: Any] = [:]
            if let f = w.frame {
                entry["frame"] = [Double(f.origin.x), Double(f.origin.y), Double(f.size.width), Double(f.size.height)]
            }
            if let t = w.title { entry["title"] = t }
            return entry
        }
        let payload: [String: Any] = [
            "op": "windowIds",
            "pid": Int(pid),
            "axWindows": serialized,
        ]
        let res = invoke(what: "the window list", payload: payload)
        if let err = res.json["error"] as? String {
            return (none, err)
        }
        guard let rawIds = res.json["ids"] as? [Any], rawIds.count == axWindows.count else {
            return (none, "window list failed: invalid worker response")
        }
        let ids: [UInt32?] = rawIds.map { item in
            if let n = item as? NSNumber { return UInt32(exactly: n.int64Value) }
            return nil
        }
        let errStr = res.json["windowIdError"] as? String
        return (ids, errStr)
    }

    static func screenshot(_ req: ShotRequest) -> (status: Int, json: [String: Any]) {
        if !Permissions.screenRecordingGranted() {
            // Do not unconditionally fire Permissions.requestScreenRecording() here.
            return (200, [
                "error": "screen recording permission not granted",
                "hint": "Call perms with prompt:true. " + Permissions.grantHint,
            ])
        }
        guard #available(macOS 14.0, *) else {
            return (200, ["error": "screenshot needs macOS 14 or later"])
        }

        // Resolve AX element handles in the parent daemon (Registry is process-local).
        var resolved = req
        if req.mode == "window", let el = req.el {
            guard let ax = AXService.liveElement(el) else {
                return (409, AXService.staleError(el))
            }
            guard let axPid = ax.pid, let axFrame = ax.frame else {
                return (200, [
                    "error": "el \(el) has no pid or frame",
                    "hint": "pass a window el from the windows action",
                ])
            }
            resolved.axPid = axPid
            resolved.axFrame = axFrame
            resolved.axTitle = ax.title
        }

        var payload: [String: Any] = [
            "op": "screenshot",
            "mode": resolved.mode,
            "format": resolved.format,
            "outputDir": resolved.outputDir,
            "defaultDir": resolved.defaultDir,
        ]
        if let v = resolved.displayIndex { payload["displayIndex"] = v }
        if let v = resolved.displayId { payload["displayId"] = Int64(v) }
        if let r = resolved.rect {
            payload["rect"] = [Double(r.origin.x), Double(r.origin.y), Double(r.size.width), Double(r.size.height)]
        }
        if let v = resolved.windowId { payload["windowId"] = Int64(v) }
        if let v = resolved.el { payload["el"] = v }
        if let v = resolved.axPid { payload["axPid"] = Int(v) }
        if let f = resolved.axFrame {
            payload["axFrame"] = [Double(f.origin.x), Double(f.origin.y), Double(f.size.width), Double(f.size.height)]
        }
        if let v = resolved.axTitle { payload["axTitle"] = v }
        if let v = resolved.pid { payload["pid"] = Int(v) }
        if let v = resolved.bundleId { payload["bundleId"] = v }
        if let v = resolved.title { payload["title"] = v }
        if let v = resolved.maxSize { payload["maxSize"] = v }
        if let v = resolved.cursor { payload["cursor"] = v }

        return invoke(what: "the screen capture", payload: payload)
    }

    // MARK: - Subprocess execution with serialization and hard kill timer

    private static func invoke(what: String, payload: [String: Any]) -> (status: Int, json: [String: Any]) {
        serialQueue.sync {
            guard let exePath = HelperBinary.resolvedPath else {
                return (500, ["ok": false, "error": "cannot resolve ComputerUseHelper executable path"])
            }
            let timeoutMs = Paths.captureTimeoutMs()
            var wire = payload
            wire["excludePid"] = Int(ProcessInfo.processInfo.processIdentifier)
            wire["workerTimeoutMs"] = timeoutMs + 2_000
            let reqBytes = Json.encode(wire)

            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: exePath)
            proc.arguments = ["--sck-worker"]

            let stdinPipe = Pipe()
            let stdoutPipe = Pipe()
            let stderrPipe = Pipe()
            proc.standardInput = stdinPipe
            proc.standardOutput = stdoutPipe
            proc.standardError = stderrPipe

            let exitSem = DispatchSemaphore(value: 0)
            proc.terminationHandler = { _ in
                exitSem.signal()
            }

            do {
                try proc.run()
            } catch {
                try? stdinPipe.fileHandleForWriting.close()
                try? stdoutPipe.fileHandleForReading.close()
                try? stderrPipe.fileHandleForReading.close()
                return (200, ["ok": false, "error": "failed to spawn capture worker: \(error.localizedDescription)"])
            }

            let childPid = proc.processIdentifier
            setActivePid(childPid)
            defer { setActivePid(nil) }

            // Drain stdout and stderr concurrently to avoid pipe-buffer deadlocks.
            let outBox = DataBox()
            let errBox = DataBox()
            let outSem = DispatchSemaphore(value: 0)
            let errSem = DispatchSemaphore(value: 0)

            DispatchQueue.global(qos: .userInitiated).async {
                let data = (try? stdoutPipe.fileHandleForReading.readToEnd()) ?? Data()
                try? stdoutPipe.fileHandleForReading.close()
                outBox.set(data)
                outSem.signal()
            }
            DispatchQueue.global(qos: .utility).async {
                let data = (try? stderrPipe.fileHandleForReading.readToEnd()) ?? Data()
                try? stderrPipe.fileHandleForReading.close()
                errBox.set(data)
                errSem.signal()
            }

            // Write request to worker stdin and close to signal EOF.
            do {
                try stdinPipe.fileHandleForWriting.write(contentsOf: reqBytes)
            } catch {
                // Worker may have exited early. Continue to reap and inspect output.
            }
            try? stdinPipe.fileHandleForWriting.close()

            // Enforce hard kill timer.
            let waitResult = exitSem.wait(timeout: .now() + .milliseconds(timeoutMs))
            if waitResult == .timedOut {
                _ = kill(childPid, SIGTERM)
                if exitSem.wait(timeout: .now() + .milliseconds(500)) == .timedOut {
                    _ = kill(childPid, SIGKILL)
                }
                proc.waitUntilExit()
                if outSem.wait(timeout: .now() + .milliseconds(500)) == .timedOut {
                    try? stdoutPipe.fileHandleForReading.close()
                }
                if errSem.wait(timeout: .now() + .milliseconds(500)) == .timedOut {
                    try? stderrPipe.fileHandleForReading.close()
                }
                DaemonState.shared.recordCaptureTimeout()
                let secs = Geometry.jsonNumber(Double(timeoutMs) / 1000.0)
                return (200, [
                    "ok": false,
                    "error": "\(what) did not answer in \(secs) s (timeout)",
                    "hint": Bridge.timeoutHint,
                    "code": "capture_timeout",
                ])
            }

            proc.waitUntilExit()
            let outDone = outSem.wait(timeout: .now() + .seconds(2)) == .success
            let errDone = errSem.wait(timeout: .now() + .seconds(2)) == .success
            if !outDone { try? stdoutPipe.fileHandleForReading.close() }
            if !errDone { try? stderrPipe.fileHandleForReading.close() }

            let outData = outDone ? outBox.get() : Data()
            let errData = errDone ? errBox.get() : Data()
            guard outDone,
                  let wrapper = Json.parseObject(outData),
                  let status = (wrapper["status"] as? NSNumber)?.intValue,
                  let json = wrapper["json"] as? [String: Any] else {
                let errText = String(data: errData, encoding: .utf8)?
                    .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let suffix = !outDone
                    ? ": stdout drain timed out"
                    : (errText.isEmpty ? "" : ": \(String(errText.prefix(300)))")
                return (200, [
                    "ok": false,
                    "error": "capture worker exited with status \(proc.terminationStatus)\(suffix)",
                ])
            }

            if (json["code"] as? String) == "capture_timeout" {
                DaemonState.shared.recordCaptureTimeout()
            } else if status == 200 && json["error"] == nil && json["windowIdError"] == nil {
                DaemonState.shared.recordCaptureSuccess()
            }
            return (status, json)
        }
    }

    private static func setActivePid(_ pid: Int32?) {
        pidLock.lock()
        activePid = pid
        pidLock.unlock()
        DaemonState.shared.setActiveWorkerPid(pid)
    }

    private final class DataBox: @unchecked Sendable {
        private let lock = NSLock()
        private var value = Data()

        func set(_ data: Data) {
            lock.withLock { value = data }
        }

        func get() -> Data {
            lock.withLock { value }
        }
    }
}

/// Entrypoint for `ComputerUseHelper --sck-worker`.
enum CaptureWorker {
    static func runWorkerMode() -> Int32 {
        signal(SIGPIPE, SIG_IGN)
        let input = (try? FileHandle.standardInput.readToEnd()) ?? Data()
        guard let req = Json.parseObject(input),
              let op = req["op"] as? String else {
            writeResult(status: 400, json: ["ok": false, "error": "invalid worker request"])
            return 1
        }
        let body = Body(req)
        let excludePid = body.int("excludePid").flatMap { Int32(exactly: $0) }
        let timeoutMs = body.int("workerTimeoutMs") ?? Paths.captureTimeoutMs()
        let timeout = TimeInterval(max(100, timeoutMs)) / 1000.0

        switch op {
        case "targets":
            let pid = body.int("pid").flatMap { Int32(exactly: $0) }
            let bundleId = body.string("bundleId")
            let title = body.string("title")
            let visibleOnly = body.bool("visibleOnly") ?? true
            let limit = body.int("limit") ?? 50
            let json = TargetsService.targetsDirect(
                pid: pid,
                bundleId: bundleId,
                title: title,
                visibleOnly: visibleOnly,
                limit: limit,
                excludePid: excludePid,
                timeout: timeout
            )
            writeResult(status: 200, json: json)
            return 0

        case "windowIds":
            guard let pid = body.int("pid").flatMap({ Int32(exactly: $0) }),
                  let rawList = req["axWindows"] as? [[String: Any]] else {
                writeResult(status: 400, json: ["error": "windowIds requires pid and axWindows"])
                return 1
            }
            let axWindows: [(frame: CGRect?, title: String?)] = rawList.map { entry in
                let frame = parseRect(entry["frame"])
                let title = entry["title"] as? String
                return (frame, title)
            }
            let res = TargetsService.windowIdsDirect(
                pid: pid,
                axWindows: axWindows,
                excludePid: excludePid,
                timeout: timeout
            )
            var out: [String: Any] = [
                "ids": res.ids.map { id -> Any in id.map { Int($0) } ?? NSNull() },
            ]
            if let err = res.error { out["windowIdError"] = err }
            writeResult(status: 200, json: out)
            return 0

        case "screenshot":
            var shot = ShotRequest()
            shot.mode = body.string("mode") ?? "screen"
            shot.format = body.string("format") ?? "path"
            shot.displayIndex = body.int("displayIndex")
            shot.displayId = body.int("displayId").flatMap { UInt32(exactly: $0) }
            shot.rect = parseRect(req["rect"])
            shot.windowId = body.int("windowId").flatMap { UInt32(exactly: $0) }
            shot.el = body.string("el")
            shot.axPid = body.int("axPid").flatMap { Int32(exactly: $0) }
            shot.axFrame = parseRect(req["axFrame"])
            shot.axTitle = body.string("axTitle")
            shot.pid = body.int("pid").flatMap { Int32(exactly: $0) }
            shot.bundleId = body.string("bundleId")
            shot.title = body.string("title")
            shot.maxSize = body.int("maxSize")
            shot.cursor = body.bool("cursor")
            shot.outputDir = body.string("outputDir") ?? Paths.defaultShotDir()
            shot.defaultDir = body.bool("defaultDir") ?? false
            shot.excludePid = excludePid
            let r = ScreenshotService.captureDirect(shot, timeout: timeout)
            writeResult(status: r.status, json: r.json)
            return 0

        default:
            writeResult(status: 400, json: ["ok": false, "error": "unknown worker op \(op)"])
            return 1
        }
    }

    private static func parseRect(_ raw: Any?) -> CGRect? {
        guard let arr = raw as? [NSNumber], arr.count == 4 else { return nil }
        return CGRect(
            x: arr[0].doubleValue,
            y: arr[1].doubleValue,
            width: arr[2].doubleValue,
            height: arr[3].doubleValue
        )
    }

    private static func writeResult(status: Int, json: [String: Any]) {
        let out: [String: Any] = ["status": status, "json": json]
        let data = Json.encode(out)
        try? FileHandle.standardOutput.write(contentsOf: data)
    }
}
