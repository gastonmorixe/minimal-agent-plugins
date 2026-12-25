import ApplicationServices
import Foundation

/// Offline checks of the pure geometry and retention functions. Run with
/// `ComputerUseHelper --selftest`. Exit 0 when all checks pass, 1 when
/// one fails, and `WindowServer.exitCode` when macOS runs with no WindowServer.
enum SelfTest {
    private static var passed = 0
    private static var failed: [String] = []

    static func check(_ ok: Bool, _ name: String) {
        if ok { passed += 1 } else { failed.append(name) }
    }

    private static func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 0.0001 }

    private static func eq(_ a: CGRect?, _ b: CGRect?) -> Bool {
        guard let a, let b else { return a == nil && b == nil }
        return near(a.minX, b.minX) && near(a.minY, b.minY) && near(a.width, b.width) && near(a.height, b.height)
    }

    static func run() -> Int32 {
        // First, and before the first event: with no window server a later check never returns.
        windowServerChecks()
        if WindowServer.isAbsent() {
            // Never in the form "N/N passed", which a build reads as a pass.
            print("selftest: stopped, \(WindowServer.message)")
            for name in failed { print("FAIL: \(name)") }
            return failed.isEmpty ? WindowServer.exitCode : 1
        }

        // Two displays: main 1512x982 at 0,0 and an external 1920x1080 to the right,
        // plus one display above the main one with a negative y.
        let main = CGRect(x: 0, y: 0, width: 1512, height: 982)
        let right = CGRect(x: 1512, y: -100, width: 1920, height: 1080)
        let above = CGRect(x: 0, y: -1080, width: 1512, height: 1080)
        let displays = [main, right, above]

        // globalToLocal
        check(eq(Geometry.globalToLocal(CGRect(x: 1600, y: 0, width: 100, height: 50), displayFrame: right),
                 CGRect(x: 88, y: 100, width: 100, height: 50)), "globalToLocal right display")
        check(eq(Geometry.globalToLocal(CGRect(x: 10, y: -1000, width: 5, height: 5), displayFrame: above),
                 CGRect(x: 10, y: 80, width: 5, height: 5)), "globalToLocal negative y")
        check(eq(Geometry.globalToLocal(CGRect(x: 10.5, y: 20.25, width: 1, height: 1), displayFrame: main),
                 CGRect(x: 10.5, y: 20.25, width: 1, height: 1)), "globalToLocal main is identity, Double kept")

        // clip
        check(eq(Geometry.clip(CGRect(x: 1400, y: 100, width: 300, height: 100), to: main),
                 CGRect(x: 1400, y: 100, width: 112, height: 100)), "clip right edge")
        check(Geometry.clip(CGRect(x: 5000, y: 5000, width: 10, height: 10), to: main) == nil, "clip no overlap is nil")
        check(Geometry.clip(CGRect(x: 1512, y: 0, width: 10, height: 10), to: main) == nil, "clip edge touch is nil")
        check(eq(Geometry.clip(CGRect(x: 10, y: 10, width: 20, height: 20), to: main),
                 CGRect(x: 10, y: 10, width: 20, height: 20)), "clip inside is unchanged")

        // union
        check(eq(Geometry.union([CGRect(x: 0, y: 0, width: 10, height: 10), CGRect(x: 20, y: 5, width: 10, height: 30)]),
                 CGRect(x: 0, y: 0, width: 30, height: 35)), "union of two")
        check(Geometry.union([]) == nil, "union of none is nil")
        check(eq(Geometry.union([CGRect.zero, CGRect(x: 5, y: 5, width: 1, height: 1)]),
                 CGRect(x: 5, y: 5, width: 1, height: 1)), "union ignores empty rects")

        // pickDisplay
        check(Geometry.pickDisplay(for: CGRect(x: 100, y: 100, width: 10, height: 10), displays: displays) == 0,
              "pick main by center")
        check(Geometry.pickDisplay(for: CGRect(x: 1400, y: 100, width: 400, height: 10), displays: displays) == 1,
              "pick by center over 2 displays")
        check(Geometry.pickDisplay(for: CGRect(x: 100, y: -500, width: 10, height: 10), displays: displays) == 2,
              "pick display above")
        check(Geometry.pickDisplay(for: CGRect(x: -50, y: 100, width: 60, height: 10), displays: displays) == 0,
              "pick by overlap when center is off all displays")
        check(Geometry.pickDisplay(for: CGRect(x: 9000, y: 9000, width: 10, height: 10), displays: displays) == nil,
              "pick nil when off all displays")

        // onDisplay: the union of these displays has a gap at 2000,-500.
        check(Geometry.onDisplay(CGPoint(x: 100, y: 100), displays: displays), "point on main")
        check(Geometry.onDisplay(CGPoint(x: 100, y: -500), displays: displays), "point on display above")
        check(!Geometry.onDisplay(CGPoint(x: 2000, y: -500), displays: displays), "point in a gap is on no display")
        check(!Geometry.onDisplay(CGPoint(x: 100, y: 982), displays: displays), "point on the bottom edge is on no display")
        check(!Geometry.onDisplay(CGPoint(x: 100, y: 100), displays: []), "no display has no point")

        // largestOverlap and bestDisplay
        check(Geometry.largestOverlap(CGRect(x: 1000, y: 0, width: 1000, height: 100), displays: displays) == 0,
              "largest overlap main 512 vs right 488")
        check(Geometry.bestDisplay(for: [CGRect(x: 1600, y: 0, width: 100, height: 100),
                                         CGRect(x: 0, y: 0, width: 50, height: 50)], displays: displays) == 1,
              "best display by sum of area")
        check(Geometry.bestDisplay(for: [], displays: displays) == nil, "best display of none is nil")

        // outputSize
        let s1 = Geometry.outputSize(points: CGSize(width: 1512, height: 982), scale: 2, maxSize: nil)
        check(s1.width == 3024 && s1.height == 1964, "output size native 2x")
        let s2 = Geometry.outputSize(points: CGSize(width: 1512, height: 982), scale: 2, maxSize: 800)
        check(s2.width == 800 && s2.height == 520, "output size maxSize 800 keeps ratio")
        let s3 = Geometry.outputSize(points: CGSize(width: 100, height: 400), scale: 1, maxSize: 200)
        check(s3.width == 50 && s3.height == 200, "output size maxSize on tall image")
        let s4 = Geometry.outputSize(points: CGSize(width: 100, height: 50), scale: 2, maxSize: 4000)
        check(s4.width == 200 && s4.height == 100, "output size no upscale")
        let s5 = Geometry.outputSize(points: CGSize(width: 10000, height: 1), scale: 1, maxSize: 64)
        check(s5.width == 64 && s5.height == 1, "output size min edge 1")
        let s6 = Geometry.outputSize(points: CGSize(width: 100, height: 100), scale: 0, maxSize: nil)
        check(s6.width == 100 && s6.height == 100, "output size scale 0 falls back to 1")

        // pixelToGlobal round trip
        let bbox = CGRect(x: 1512, y: -100, width: 1920, height: 1080)
        let p = Geometry.pixelToGlobal(px: 400, py: 225, bbox: bbox, scale: 800.0 / 1920.0)
        check(near(p.x, 2472) && near(p.y, 440), "pixel to global with maxSize scale")

        // framesMatch and matchWindowIds
        let f = CGRect(x: 100, y: 100, width: 800, height: 600)
        check(Geometry.framesMatch(f, CGRect(x: 101.5, y: 99, width: 801, height: 598)), "frames match in 2 pt")
        check(!Geometry.framesMatch(f, CGRect(x: 103, y: 100, width: 800, height: 600)), "frames differ over 2 pt")
        let keys = [
            Geometry.WindowKey(id: 1, pid: 10, frame: f, title: "A"),
            Geometry.WindowKey(id: 2, pid: 10, frame: f, title: "B"),
            Geometry.WindowKey(id: 3, pid: 11, frame: f, title: "A"),
            Geometry.WindowKey(id: 4, pid: 10, frame: CGRect(x: 0, y: 0, width: 50, height: 50), title: "A"),
        ]
        check(Geometry.matchWindowIds(pid: 10, frame: f, title: "A", in: keys) == [1], "match by pid frame title")
        let parked = CGRect(x: 900, y: 900, width: 500, height: 400)
        check(Geometry.matchWindowIds(pid: 10, frame: parked, title: "B", in: keys) == [2],
              "no frame match: fall back to pid + exact title")
        check(Geometry.matchWindowIds(pid: 10, frame: parked, title: "A", in: keys) == [1, 4],
              "title fallback keeps all candidates (ambiguous)")
        check(Geometry.matchWindowIds(pid: 10, frame: parked, title: nil, in: keys).isEmpty,
              "no frame match and no title gives none")
        check(Geometry.matchWindowIds(pid: 10, frame: f, title: nil, in: keys) == [1, 2], "two candidates without title")
        check(Geometry.matchWindowIds(pid: 10, frame: f, title: "Z", in: keys) == [1, 2], "title miss keeps frame matches")
        check(Geometry.matchWindowIds(pid: 12, frame: f, title: "A", in: keys).isEmpty, "other pid gives none")

        // bboxArray and round4
        check(Geometry.bboxArray(CGRect(x: 1.234, y: 2, width: 3, height: 4.567)) == [1.23, 2, 3, 4.57], "bbox array rounds")
        check(Geometry.round4(2.0 / 3.0) == 0.6667, "round4")
        let enc = { (n: NSNumber) in String(decoding: Json.encode([n]), as: UTF8.self) }
        check(enc(Geometry.jsonNumber(0.7072)) == "[0.7072]", "json number keeps the short form")
        check(enc(Geometry.jsonNumber(2)) == "[2]", "json number integer")

        // Retention
        let now = Date(timeIntervalSince1970: 1_000_000)
        let old = now.addingTimeInterval(-25 * 3600)
        let fresh = now.addingTimeInterval(-3600)
        var entries: [Retention.Entry] = []
        for i in 0..<5 { entries.append(.init(name: "shot-old\(i).png", modified: old.addingTimeInterval(Double(i)))) }
        for i in 0..<3 { entries.append(.init(name: "shot-new\(i).png", modified: fresh.addingTimeInterval(Double(i)))) }
        entries.append(.init(name: "notes.txt", modified: old))
        let del = Set(Retention.toDelete(entries, now: now, keep: 4))
        check(del == ["shot-old0.png", "shot-old1.png", "shot-old2.png", "shot-old3.png"], "retention keeps newest 4")
        check(Retention.toDelete(entries, now: now, keep: 200).isEmpty, "retention keeps all under 200")
        let del2 = Set(Retention.toDelete(entries, now: now, keep: 1))
        check(!del2.contains("shot-new0.png") && del2.count == 5, "retention never deletes fresh files")
        check(!del2.contains("notes.txt"), "retention ignores other files")

        retentionOnDisk()
        bridgeChecks()
        rangeChecks()
        outputDirChecks()
        occludedChecks()
        windowMatchChecks()
        windowTargetChecks()
        targetTypeChecks()
        inputTargetChecks()
        secureFieldChecks()
        logBodyChecks()
        privateModeChecks()
        privateFilesOnDisk()
        inputRouteChecks()
        pathChecks()
        openChecks()
        agentCursorChecks()
        statusChecks()
        eventSuppressionChecks()
        jsonTypeChecks()
        typeStringChunkChecks()
        modifierSequenceChecks()
        readTimeChecks()
        httpParseChecks()
        exitRuleChecks()
        leaseSweepChecks()
        snapshotRequestChecks()
        findChecks()
        SnapshotFormatTests.run()

        // Protocol handshake: the TS client stops a helper with a lower number.
        // `ping` reads the grants with preflight calls only (no prompt).
        let ping = Router.handle(route: "ping", rawBody: [:])
        check(ping.status == 200 && (ping.json as? [String: Any])?["protocol"] as? Int == 3,
              "ping gives protocol 3")
        // N1: the client orders helpers by this number, not by the file mtime.
        let helperVersion = (ping.json as? [String: Any])?["helperVersion"] as? Int
        check(helperVersion == Router.helperVersion && Router.helperVersion == 17,
              "ping gives helperVersion 17")
        binaryChecks(ping.json as? [String: Any])

        let total = passed + failed.count
        if failed.isEmpty {
            print("selftest: \(passed)/\(total) passed")
            return 0
        }
        print("selftest: \(passed)/\(total) passed, \(failed.count) failed")
        for name in failed { print("FAIL: \(name)") }
        return 1
    }

    /// M3: `ping` gives the identity of this binary. The path is absolute
    /// with no symlinks, and the size and mtime are the values of that file.
    private static func binaryChecks(_ ping: [String: Any]?) {
        let b = ping?["binary"] as? [String: Any]
        let path = b?["path"] as? String ?? ""
        let size = (b?["size"] as? NSNumber)?.int64Value ?? -1
        let mtime = b?["mtime"] as? Double ?? -1
        var real = ""
        if let r = realpath(path, nil) {
            real = String(cString: r)
            free(r)
        }
        check(path.hasPrefix("/") && real == path, "ping binary path is absolute and resolved")
        let attrs = try? FileManager.default.attributesOfItem(atPath: path)
        let fileSize = (attrs?[.size] as? NSNumber)?.int64Value ?? -2
        let fileMtime = (attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? -2
        check(size > 0 && size == fileSize && mtime > 0 && mtime == fileMtime,
              "ping binary size and mtime are the file values")
    }

    /// R14: `Retention.prune` on a real folder. 3 old shot files, 1 other
    /// file, and 1 directory with a shot name. With keep 1, the newest shot
    /// file, the other file and the directory stay.
    private static func retentionOnDisk() {
        let fm = FileManager.default
        let dir = (NSTemporaryDirectory() as NSString)
            .appendingPathComponent("ma-cu-selftest-\(ProcessInfo.processInfo.processIdentifier)-\(UUID().uuidString)")
        do {
            try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
            let now = Date()
            let names = ["shot-1.png", "shot-2.png", "shot-3.png", "notes.txt"]
            for (i, n) in names.enumerated() {
                let p = (dir as NSString).appendingPathComponent(n)
                try Data("x".utf8).write(to: URL(fileURLWithPath: p))
                // shot-3 is the newest. All are older than 24 h.
                let m = now.addingTimeInterval(-Double(48 - i) * 3600)
                try fm.setAttributes([.modificationDate: m], ofItemAtPath: p)
            }
            let sub = (dir as NSString).appendingPathComponent("shot-dir.png")
            try fm.createDirectory(atPath: sub, withIntermediateDirectories: false)
            try Data("keep".utf8).write(to: URL(fileURLWithPath: (sub as NSString).appendingPathComponent("inner.txt")))
            try fm.setAttributes([.modificationDate: now.addingTimeInterval(-72 * 3600)], ofItemAtPath: sub)

            let deleted = Retention.prune(dir: dir, now: now, keep: 1)
            let left = Set(try fm.contentsOfDirectory(atPath: dir))
            check(deleted == 2, "retention on disk deletes 2 files")
            check(left == ["shot-3.png", "notes.txt", "shot-dir.png"], "retention on disk keeps newest, other file, dir")
            check(fm.fileExists(atPath: (sub as NSString).appendingPathComponent("inner.txt")),
                  "retention on disk keeps the directory content")
        } catch {
            check(false, "retention on disk setup: \(error.localizedDescription)")
        }
        try? fm.removeItem(atPath: dir)
        check(!fm.fileExists(atPath: dir), "retention on disk temp folder removed")
    }

    /// R1: `Bridge.wait` gives the value, the error, or a timeout. A late
    /// callback after the timeout must be safe.
    private static func bridgeChecks() {
        struct Probe: Error {}
        let v: Int? = try? Bridge.wait("probe", timeout: 1) { done in
            DispatchQueue.global().async { done(7, nil) }
        }
        check(v == 7, "bridge gives the callback value")

        var gotError = false
        do {
            let _: Int = try Bridge.wait("probe", timeout: 1) { done in done(nil, Probe()) }
        } catch is Probe { gotError = true } catch {}
        check(gotError, "bridge throws the callback error")

        var noResult = false
        do {
            let _: Int = try Bridge.wait("probe", timeout: 1) { done in done(nil, nil) }
        } catch Bridge.BridgeError.noResult { noResult = true } catch {}
        check(noResult, "bridge throws noResult for nil and nil")

        let late = DispatchSemaphore(value: 0)
        let start = Date()
        var timedOut = false
        var body: [String: Any] = [:]
        do {
            let _: Int = try Bridge.wait("probe", timeout: 0.05) { done in
                DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
                    done(1, nil)
                    late.signal()
                }
            }
        } catch {
            timedOut = Bridge.isTimeout(error)
            body = Bridge.softError("probe failed", error)
        }
        let waited = Date().timeIntervalSince(start)
        check(timedOut && waited < 1, "bridge times out and does not wait for the callback: \(waited) s")
        check((body["error"] as? String)?.contains("timeout") == true && body["hint"] is String,
              "bridge timeout soft error has error and hint")
        check((body["code"] as? String) == "capture_timeout" && (body["ok"] as? Bool) == false,
              "bridge timeout soft error has capture_timeout code and ok false")
        check(late.wait(timeout: .now() + 10) == .success, "bridge late callback runs safely")

        // CUD_DIR path derivation
        let envDir = ["CUD_DIR": "/custom/cud"]
        check(Paths.socketPath(env: envDir) == "/custom/cud/cud.sock", "CUD_DIR derives socketPath")
        check(Paths.disabledFlagPath(env: envDir) == "/custom/cud/disabled", "CUD_DIR derives disabledFlagPath")
        check(Paths.defaultShotDir(env: envDir) == "/custom/cud/screenshots", "CUD_DIR derives defaultShotDir")
        let envOverride = ["CUD_DIR": "/custom/cud", "CUD_SOCK": "/other/s.sock", "CUD_DISABLED_FLAG": "/other/d"]
        check(Paths.socketPath(env: envOverride) == "/other/s.sock", "CUD_SOCK wins over CUD_DIR")
        check(Paths.disabledFlagPath(env: envOverride) == "/other/d", "CUD_DISABLED_FLAG wins over CUD_DIR")
    }

    /// R3: numbers that do not fit their native type give a 400 text.
    private static func rangeChecks() {
        check(Router.rangeError(Body(["pid": 123])) == nil, "range pid ok")
        check(Router.rangeError(Body([:])) == nil, "range absent ok")
        check(Router.rangeError(Body(["pid": 1e10])) != nil, "range pid 1e10 is 400")
        check(Router.rangeError(Body(["pid": NSNumber(value: Int64(Int32.max) + 1)])) != nil, "range pid over Int32 is 400")
        check(Router.rangeError(Body(["pid": Double.infinity])) != nil, "range pid infinity is 400")
        check(Router.rangeError(Body(["pid": "99999999999"])) != nil, "range pid string over Int32 is 400")
        check(Router.rangeError(Body(["windowId": -1])) != nil, "range windowId negative is 400")
        check(Router.rangeError(Body(["windowId": NSNumber(value: UInt32.max)])) == nil, "range windowId UInt32 max ok")
        check(Router.rangeError(Body(["displayId": 5e9])) != nil, "range displayId over UInt32 is 400")
        check(Router.rangeError(Body(["dy": 3e9])) != nil, "range dy over Int32 is 400")
        check(Body(["pid": 1e10]).int("pid").flatMap { Int32(exactly: $0) } == nil, "Int32 exactly does not trap")
    }

    /// W1: the pure window matcher reports 0, 1 and 2 matches, breaks a tie
    /// with the title, and flags CG bounds shared by several windows.
    private static func windowMatchChecks() {
        let bounds = CGRect(x: 0, y: 0, width: 800, height: 600)
        let other = CGRect(x: 0, y: 0, width: 100, height: 100)
        let one: (bounds: CGRect, title: String?) = (bounds, nil)
        func kind(_ r: AXService.WindowMatchResult) -> String {
            switch r {
            case .index(let i): return "index\(i)"
            case .ambiguous: return "ambiguous"
            case .none: return "none"
            }
        }
        check(kind(AXService.matchWindow(cgBounds: bounds, cgTitle: nil, cgWindows: [one],
                                         axFrames: [other], axTitles: [nil])) == "none",
              "matchWindow 0 matches is none")
        check(kind(AXService.matchWindow(cgBounds: bounds, cgTitle: nil, cgWindows: [one],
                                         axFrames: [bounds], axTitles: ["A"])) == "index0",
              "matchWindow 1 match is index 0")
        check(kind(AXService.matchWindow(cgBounds: bounds, cgTitle: nil, cgWindows: [one],
                                         axFrames: [bounds, bounds], axTitles: [nil, nil])) == "ambiguous",
              "matchWindow 2 matches no title is ambiguous")
        check(kind(AXService.matchWindow(cgBounds: bounds, cgTitle: "B", cgWindows: [one],
                                         axFrames: [bounds, bounds], axTitles: ["A", "B"])) == "index1",
              "matchWindow title narrows to index 1")
        check(kind(AXService.matchWindow(cgBounds: bounds, cgTitle: nil, cgWindows: [one, one],
                                         axFrames: [bounds], axTitles: ["A"])) == "ambiguous",
              "matchWindow shared CG bounds no title is ambiguous")
        // N1: shared CG bounds need bounds + title, exactly 1 on each side.
        func shared(_ target: String?, cg: [String?], ax: [String?]) -> String {
            kind(AXService.matchWindow(cgBounds: bounds, cgTitle: target,
                                       cgWindows: cg.map { (bounds: bounds, title: $0) },
                                       axFrames: ax.map { _ in bounds }, axTitles: ax))
        }
        check(shared("B", cg: ["A", "B"], ax: ["A", "B"]) == "index1", "matchWindow shared bounds, title on both sides")
        check(shared("B", cg: ["A", "B"], ax: ["B"]) == "index0", "matchWindow shared bounds, AX lists only the target")
        check(shared("B", cg: ["A", "B"], ax: ["A"]) == "ambiguous", "matchWindow shared bounds, AX lists only the other")
        check(shared("A", cg: ["A", "A"], ax: ["A"]) == "ambiguous", "matchWindow shared bounds, 2 equal CG titles")
        check(shared("A", cg: ["A", "B"], ax: ["A", "A"]) == "ambiguous", "matchWindow shared bounds, 2 equal AX titles")
        check(shared("A", cg: ["A", "B"], ax: [nil]) == "ambiguous", "matchWindow shared bounds, AX title unreadable")
        check(shared("", cg: ["", "B"], ax: [""]) == "ambiguous", "matchWindow shared bounds, empty title")
    }

    /// N2 to N4: the walk to the window, the focus rule and the read codes.
    private static func windowTargetChecks() {
        check(AXService.ancestorStep(role: "AXWindow") == .window, "ancestor step window")
        check(AXService.ancestorStep(role: "AXMenuBar") == .appLevel, "ancestor step menu bar is app level")
        check(AXService.ancestorStep(role: "AXApplication") == .appLevel, "ancestor step app is app level")
        check(AXService.ancestorStep(role: "AXSheet") == .up, "ancestor step sheet goes up")
        check(AXService.ancestorStep(role: nil) == .failed, "ancestor step unreadable role fails")
        check(AXService.maxAncestorHops > 40, "ancestor walk is deeper than find")

        for f: AXService.FocusedWindow in [.unreadable, .target, .sheetOfTarget, .other] {
            check(!AXService.windowHasFocus(mainIsTarget: nil, focused: f), "focus fails closed with no main window: \(f)")
        }
        check(AXService.windowHasFocus(mainIsTarget: true, focused: .target), "focus main and focused")
        check(AXService.windowHasFocus(mainIsTarget: false, focused: .target), "focus panel that is not main")
        check(AXService.windowHasFocus(mainIsTarget: true, focused: .sheetOfTarget), "focus sheet of the target")
        check(!AXService.windowHasFocus(mainIsTarget: true, focused: .other), "focus in another panel fails")
        check(AXService.windowHasFocus(mainIsTarget: true, focused: .unreadable), "focus unreadable, main is the target")
        check(!AXService.windowHasFocus(mainIsTarget: false, focused: .unreadable), "focus unreadable, main is another")

        check(Router.readTargetCode(.unresolved) == "target_gone", "read code unresolved is target_gone")
        check(Router.readTargetCode(.windowNotFound) == "window_not_found", "read code windowNotFound is not target_gone")
        check(Router.readTargetCode(.ambiguous(2)) == "ambiguous_window", "read code ambiguous")
        check(Router.readTargetCode(.staleElement) == "stale_element", "read code stale")
        check(Router.readTargetCode(.none) == nil, "read code app level has no error")
    }

    /// W1, W2: a target key of a wrong type, and a targeted scroll with no
    /// point, are a 400 and never input to the front app.
    private static func targetTypeChecks() {
        let bad: [(String, Any)] = [("bundleId", 5), ("bundleId", NSNull()), ("el", 7), ("el", ["e1"]),
                                    ("pid", "abc"), ("pid", [1]), ("windowId", "x"), ("windowId", NSNull())]
        for (key, value) in bad {
            check(Router.targetTypeError(Body([key: value]))?.contains(key) == true, "target type \(key)=\(value) is 400")
        }
        check(Router.targetTypeError(Body([:])) == nil, "target type absent ok")
        check(Router.targetTypeError(Body(["pid": 12, "windowId": 3, "bundleId": "a.b", "el": "e1"])) == nil,
              "target type all valid ok")

        for t: [String: Any] in [["windowId": 3], ["el": "e1"]] {
            func scroll(_ extra: [String: Any]) -> String? {
                Router.targetedScrollError("mouse", Body(t.merging(["op": "scroll", "dy": -3]) { a, _ in a }
                    .merging(extra) { a, _ in a }))
            }
            check(scroll([:]) != nil, "targeted scroll with no point is 400: \(t)")
            check(scroll(["x": 1]) != nil, "targeted scroll with no y is 400: \(t)")
            check(scroll(["x": 1, "y": 2]) == nil, "targeted scroll with a point ok: \(t)")
        }
        check(Router.targetedScrollError("mouse", Body(["op": "scroll", "dy": 1])) == nil, "scroll with no target ok")
        check(Router.targetedScrollError("mouse", Body(["op": "scroll", "pid": 5])) == nil, "scroll with an app target ok")
        check(Router.targetedScrollError("mouse", Body(["op": "click", "windowId": 3])) == nil, "scroll rule skips a click")
    }

    /// W2 to W4: the rules for a press, for keys and for the root of `find`.
    private static func inputTargetChecks() {
        typealias N = AXService.PointNode
        func up(_ role: String?, same: Bool = true) -> N { N(role: role, isTarget: false, samePid: same) }
        let window = N(role: "AXWindow", isTarget: true, samePid: true)
        let app = up("AXApplication")
        func hit(_ path: [N]) -> Bool { AXService.pointIsInWindow(path) }
        check(hit([window]), "point on the target window")
        check(hit([up("AXButton"), up("AXGroup"), window, app]), "point on an element of the target window")
        check(hit([up("AXButton", same: false), window]), "point on an element of a helper process in the window")
        check(hit([up("AXButton"), up("AXSheet"), window]), "point on a sheet of the target window")
        check(hit([up("AXMenuItem"), up("AXMenu"), app]), "point on a context menu of the app")
        check(hit([up("AXMenuItem"), up("AXMenu"), up("AXMenuBarItem"), up("AXMenuBar"), app]),
              "point on a menu of the menu bar")
        check(!hit([up("AXButton"), up("AXWindow"), app]), "point on another window fails")
        check(!hit([up("AXMenuItem"), up("AXMenu"), up("AXWindow"), app]), "point on a menu of another window fails")
        check(!hit([up("AXMenuBarItem", same: false), up("AXMenuBar", same: false), up("AXApplication", same: false)]),
              "point on a menu of another app fails")
        check(!hit([up("AXGroup"), app]), "point with no window and no menu fails")
        check(!hit([up(nil), window]), "point with an unreadable role fails")
        check(!hit([up("AXButton"), up("AXGroup")]), "point with a way that stops early fails")
        check(!hit([]), "point with no element fails")

        func inApp(_ path: [N]) -> Bool { AXService.pointIsInApp(path) }
        let otherApp = up("AXApplication", same: false)
        check(inApp([up("AXButton"), up("AXWindow"), app]), "app point on an element of the app")
        check(inApp([up("AXButton", same: false), up("AXWindow", same: false), app]),
              "app point on an element of a helper process in the app")
        check(!inApp([up("AXButton", same: false), up("AXWindow", same: false), otherApp]),
              "app point on another app fails")
        check(!inApp([up("AXButton", same: false), up(nil, same: false), app]), "app point with an unreadable role fails")
        check(!inApp([up("AXButton", same: false)]), "app point with a way that stops early fails")
        check(!inApp([]), "app point with no element fails")

        func focus(_ f: pid_t?, _ t: pid_t?, _ same: Bool?) -> AXService.KeyFocus {
            AXService.keyFocus(focusedPid: f, targetPid: t, sameElement: same)
        }
        check(focus(10, 10, nil) == .target, "keys to the target app")
        check(focus(11, 10, true) == .target, "keys to a foreign pid with the same element")
        check(focus(11, 10, false) == .other, "keys to another app fail")
        check(focus(11, 10, nil) == .unreadable, "keys with an unreadable app focus fail")
        check(focus(nil, 10, nil) == .unreadable, "keys with an unreadable focus fail")
        check(focus(nil, nil, nil) == .unreadable, "keys with no pid fail")
        check(Router.keyFocusRefusal(.target) == nil, "key focus in the target has no error")
        check(Router.keyFocusRefusal(.other)?["code"] == "window_not_focused", "key focus code another app")
        check(Router.keyFocusRefusal(.unreadable)?["code"] == "focus_unreadable", "key focus code unreadable")

        for e: AXError in [.cannotComplete, .failure] {
            check(AXService.childrenReadFailed(e), "find children read fails: \(axErrorName(e))")
        }
        for e: AXError in [.success, .noValue, .attributeUnsupported] {
            check(!AXService.childrenReadFailed(e), "find children read is no failure: \(axErrorName(e))")
        }

        check(AXService.filterReadFailed(.cannotComplete), "find W-A: a filter read with no answer is a missed part")
        for e: AXError in [.success, .noValue, .attributeUnsupported, .failure] {
            check(!AXService.filterReadFailed(e), "find W-A: filter read is no missed part: \(axErrorName(e))")
        }

        check(AXService.findRootError(role: "AXWindow") == nil, "find root readable ok")
        check(AXService.findRootError(role: nil) != nil, "find root unreadable is an error")
    }

    /// Wave 1A: the format of a snapshot, and the sequence of the find matches.
    private static func snapshotRequestChecks() {
        func format(_ body: [String: Any]) -> Router.SnapshotRequest { Router.snapshotFormat(Body(body)) }
        check(format([:]) == .json, "snapshot format: absent is json, for an old plugin")
        // A session that started before this helper keeps its old client. Such a
        // client sends no `format` and reads `elements` or `tree`.
        for old in [#"{"pid":7}"#, #"{"bundleId":"com.example.app","maxDepth":5,"maxNodes":50,"visibleOnly":true}"#,
                    #"{"windowId":9,"flatten":false,"inputSession":"i1"}"#] {
            guard case .success(let body) = HTTPServer.parseBody(Data(old.utf8), contentLength: old.utf8.count) else {
                check(false, "snapshot format: the request of an old client parses: \(old)"); continue
            }
            check(format(body) == .json, "snapshot format: the request of an old client gives json: \(old)")
        }
        check(format(["format": "json"]) == .json, "snapshot format: json")
        check(format(["format": "text"]) == .compact(.text), "snapshot format: text")
        check(format(["format": "interactive"]) == .compact(.interactive), "snapshot format: interactive")
        for bad: Any in ["path", "", "TEXT", 5, NSNull()] {
            check(format(["format": bad]) == .unknown, "snapshot format: \(bad) is a 400")
        }
    }

    /// `find`: the `title` filter, the limits and the time.
    private static func findChecks() {
        typealias Item = (title: String?, desc: String?, help: String?)
        /// Search a flat list, as `AXService.find` does. Gives "index:matchedBy".
        func find(_ text: String?, _ items: [Item], limit: Int = 25, seconds: Int = .max)
            -> (found: [String], count: Int, truncated: Bool, visits: Int) {
            var clock = 0
            var search = FindSearch(limit: limit, expired: { clock >= seconds })
            for (i, item) in items.enumerated() where search.enter(depth: 1) {
                clock += 1
                var field: FindSearch.Field?
                if let text {
                    field = FindSearch.field(holding: text, title: item.title, description: item.desc, help: item.help)
                    if field == nil { continue }
                }
                if search.hasPlace(field) { search.add(["el": "\(i)"], field) }
            }
            let r = search.result
            let found = (r["matches"] as? [[String: Any]] ?? []).map { "\($0["el"] ?? ""):\($0["matchedBy"] ?? "-")" }
            return (found, r["count"] as? Int ?? -1, r["truncated"] as? Bool ?? false, clock)
        }
        let tip = "Send and delete the draft"
        check(find("Delete", [("Send", nil, tip), (nil, "Send", tip)]).found.isEmpty,
              "find W1: the help of an element with a label does not match")
        check(find("Delete", [(nil, nil, tip), ("", "", tip)]).found == ["0:help", "1:help"],
              "find W1: the help of an icon button matches")
        check(find("delete", [(nil, "Delete", nil), ("x", nil, nil), ("Delete all", "delete", nil), ("X", "delete", nil)]).found
                  == ["2:title", "0:description", "3:description"], "find gives the title matches first, in tree sequence")
        let descriptions = [Item](repeating: (nil, "Delete", nil), count: 30)
        let late = find("Delete", descriptions + [("Delete", nil, nil)])
        check(late.found.first == "30:title" && late.count == 25 && late.found.count == 25 && late.truncated,
              "find W1: 30 description matches do not hide a later title match")
        let full = find("Delete", [Item](repeating: ("Delete", nil, nil), count: 30))
        check(full.count == 25 && full.visits == 25 && full.truncated, "find W1: the limit of title matches stops the walk")
        let exact = find("Delete", [(nil, "Delete", nil), ("Delete", nil, nil)], limit: 2)
        check(exact.count == 2 && !exact.truncated, "find W1: no truncated when each match has a place")
        check(find("Delete", [(nil, "Delete", nil), ("Delete", nil, nil), ("x", nil, nil)], limit: 1).truncated,
              "find W1: truncated when a match was dropped")
        check(find(nil, [("a", nil, nil)]).found == ["0:-"], "find: no matchedBy with no title filter")
        check(find("a", [("a", nil, nil)], limit: -1).count == 0, "find: a negative limit does not trap")
        let slow = find("Delete", descriptions, seconds: 8)
        check(slow.visits == 8 && slow.count == 8 && slow.truncated, "find W2: the deadline stops the walk")
        var search = FindSearch(limit: 1, expired: { true })
        check(!search.hasTime() && search.result["truncated"] as? Bool == true, "find W2: a late role read is truncated")
        var deep = FindSearch(limit: 1, expired: { false })
        check(deep.enter(depth: 40) && !deep.enter(depth: 41), "find: the depth limit")
        var room = FindSearch(limit: 1, expired: { false })
        check(room.hasRoom() && !room.truncated, "find: room for the next child")
        room.add(["el": "e1"], .title)
        check(!room.hasRoom() && room.truncated, "find: a full search does not go to the next child")
    }

    /// H-06: the value of a secure field is in no response.
    private static func secureFieldChecks() {
        typealias S = SecureField
        let sec = "AXSecureTextField"
        check(S.verdict(role: .text(sec), subrole: .absent) == .secure, "secure by role")
        check(S.verdict(role: .text("AXTextField"), subrole: .text(sec)) == .secure, "secure by subrole")
        check(S.verdict(role: .text(sec), subrole: .failed) == .secure, "secure by role, subrole failed")
        check(S.verdict(role: .text("AXTextField"), subrole: .absent) == .plain, "plain field with no subrole")
        check(S.verdict(role: .failed, subrole: .absent) == .unreadable, "failed role is unreadable")
        check(S.verdict(role: .absent, subrole: .absent) == .unreadable, "absent role is unreadable")

        // W1: a failed subrole read hides a possible field, not a container.
        for r in ["AXTextField", "AXTextArea", "AXStaticText", "AXComboBox", "AXUnknown"] {
            check(S.verdict(role: .text(r), subrole: .failed) == .unreadable, "failed subrole is unreadable: \(r)")
        }
        for r in ["AXApplication", "AXWindow", "AXSheet", "AXGroup", "AXWebArea", "AXScrollArea", "AXSplitGroup",
                  "AXToolbar", "AXMenuBar", "AXTable", "AXOutline", "AXRow", "AXCell"] {
            check(S.verdict(role: .text(r), subrole: .failed) == .plain, "failed subrole of a container is plain: \(r)")
        }
        check(S.verdict(role: .text("AXGroup"), subrole: .text(sec)) == .secure, "container with a secure subrole")

        // W2: a wrong type is a failed read.
        check(S.textRead(.success, "AXGroup") == .text("AXGroup"), "text read string")
        check(S.textRead(.success, 5) == .failed, "text read of a wrong type fails")
        check(S.textRead(.success, nil) == .failed, "text read of nil fails")
        check(S.textRead(.cannotComplete, nil) == .failed, "text read error fails")
        for e: AXError in [.noValue, .attributeUnsupported] {
            check(S.textRead(e, nil) == .absent && S.secretRead(e, nil) == .absent, "missing attribute is absent: \(e.rawValue)")
        }
        check(S.secretRead(.success, "ab") == .text("ab"), "secret read string")
        check(S.secretRead(.success, NSAttributedString(string: "ab")) == .text("ab"), "secret read attributed string")
        check(S.secretRead(.success, NSNumber(value: 1234)) == .text("1234"), "secret read number")
        check(S.secretRead(.success, [1]) == .failed, "secret read of a wrong type fails")
        check(S.secretRead(.cannotComplete, nil) == .failed, "secret read error fails")

        check(S.titleTestIsBlind("Pass", othersMatch: true, secret: .failed), "find W-A: a failed secret read hides the title")
        check(!S.titleTestIsBlind(nil, othersMatch: true, secret: .failed), "find W-A: no title filter, not blind")
        check(!S.titleTestIsBlind("Pass", othersMatch: false, secret: .failed), "find W-A: another filter fails, not blind")
        for r: S.Read in [.absent, .text("abcd")] {
            check(!S.titleTestIsBlind("Pass", othersMatch: true, secret: r), "find W-A: a good secret read is not blind")
        }

        // The secure subrole counts on each role, also on a container.
        for r in ["AXGroup", "AXCell", "AXTextField"] {
            let kind = S.kind(role: .text(r), subrole: .text(sec))
            check(kind.role == r && kind.subrole == sec && kind.verdict == .secure, "kind gives role, subrole and verdict: \(r)")
        }

        var reads = 0
        func up(_ chain: [S.Parent], own: S.Verdict = .plain) -> S.Verdict {
            reads = 0
            return S.verdict(own: own) { i in reads += 1; return i < chain.count ? chain[i] : .none }
        }
        let group = S.Parent.element(role: .text("AXGroup"), subrole: .absent)
        let window = S.Parent.element(role: .text("AXWindow"), subrole: .absent)
        let field = S.Parent.element(role: .text("AXTextField"), subrole: .text(sec))
        check(up([field]) == .insideSecure, "direct secure parent")
        check(up(Array(repeating: group, count: S.maxHops - 1) + [field]) == .insideSecure, "secure ancestor at the limit")
        check(S.maxHops >= 4, "ancestor limit is not too small")
        check(up([group]) == .plain, "no secure ancestor is plain")
        check(up(Array(repeating: group, count: 50)) == .plain && reads == S.maxHops, "ancestor walk stops at the limit")
        check(up([window, field]) == .plain && reads == 1, "ancestor walk stops at the window")
        check(up([group, .failed]) == .unreadable, "failed parent is unreadable")
        check(up([.element(role: .failed, subrole: .absent)]) == .unreadable, "parent with a failed role is unreadable")
        check(up([.element(role: .text("AXGroup"), subrole: .failed), field]) == .insideSecure,
              "ancestor walk continues over a container with a failed subrole")
        check(up([], own: .secure) == .secure && reads == 0, "own secure verdict stays")
        check(up([], own: .unreadable) == .unreadable, "own unreadable verdict stays")
        // W2: an element with no parent is plain only at the top of a tree.
        for r in ["AXWindow", "AXApplication"] {
            check(up([S.missingParent(ofRole: r)]) == .plain, "no parent at the top is plain: \(r)")
        }
        for r in ["AXStaticText", "AXGroup", nil] {
            check(up([S.missingParent(ofRole: r)]) == .unreadable, "no parent below the top is unreadable: \(r ?? "nil")")
        }

        let hidden: [S.Verdict] = [.secure, .insideSecure, .unreadable]
        for v in hidden {
            check(S.shown("hunter2", v) == "[redacted]", "value redacted: \(v)")
            check(S.shown(nil, v) == "[redacted]", "nil value redacted, no raw fallback: \(v)")
            check(!S.matches("hunter2", contains: "hunter2", v), "valueContains never matches: \(v)")
            check(!S.walksChildren(v), "no walk into children: \(v)")
            check(S.setValueError(v)?["code"] as? String == "secure_field", "setValue blocked: \(v)")
            // W3: 0 matches is no proof when the value test is not possible.
            check(S.valueTestIsBlind("a", othersMatch: true, v), "value test is blind: \(v)")
            check(!S.valueTestIsBlind("a", othersMatch: false, v), "value test not blind, other filter fails: \(v)")
            check(!S.valueTestIsBlind(nil, othersMatch: true, v), "value test not blind, no value filter: \(v)")
        }
        check(!S.valueTestIsBlind("a", othersMatch: true, .plain), "value test of a plain value is not blind")
        check(S.shown("abc", .plain) == "abc" && S.shown(nil, .plain) == nil, "plain value kept")
        check(S.matches("Hello", contains: "hell", .plain), "plain valueContains matches")
        check(!S.matches(nil, contains: "a", .plain), "plain nil value does not match")
        check(S.walksChildren(.plain) && S.setValueError(.plain) == nil, "plain walks and sets")
        check(S.keyboardInputError(.plain) == nil, "plain allows keyboard input")
        for v in hidden {
            check(S.keyboardInputError(v)?["code"] as? String == "secure_field",
                  "keyboard input blocked: \(v)")
        }

        let secret = S.Read.text("hunter2")
        check(S.label("Password", secret: secret, .secure) == "Password", "secure label kept")
        check(S.label("Password: Hunter2", secret: secret, .secure) == nil, "secure label with the value removed")
        // W4: a short secret removes a label only when it is a full word.
        for short in ["", "p", "pa", "pas"] {
            check(S.label("Password", secret: .text(short), .secure) == "Password", "short secret keeps the label: \(short.count)")
        }
        check(S.label("Password", secret: .text("pass"), .secure) == nil, "secret of 4 characters is compared")
        check(S.label("Password", secret: .text("word"), .secure) == nil, "secret of 4 characters matches in a word")
        for (s, short) in [("now: s", "s"), ("S", "s"), ("(ab)", "AB"), ("s now", "s"), ("Password s", "s"),
                           ("aa a", "a"), ("x 12.", "12"), ("a\n b", "a b"), ("-a-a", "a-a")] {
            check(S.label(s, secret: .text(short), .secure) == nil, "short secret as a word removes the label: \(s)")
        }
        for (s, short) in [("Password", "s"), ("s1", "s"), ("1s", "s"), ("és", "s"), ("112", "12"), ("PIN 123", "12")] {
            check(S.label(s, secret: .text(short), .secure) == s, "short secret in a word keeps the label: \(s)")
        }
        check(S.label("now:  my \n pass", secret: .text("my pass"), .secure) == nil, "whitespace of the label is joined")
        check(S.label("now: my pass", secret: .text(" my\t\tpass "), .secure) == nil, "whitespace of the secret is joined")
        check(S.label("a  b", secret: .text("    "), .secure) == "a  b", "blank secret keeps the label")
        check(S.label("Password", secret: .text("a   "), .secure) == "Password", "spaces do not make a short secret long")
        check(S.label("Password", secret: .absent, .secure) == "Password", "absent secret keeps the label")
        check(S.label("Password", secret: .failed, .secure) == nil, "failed secret read removes the label")
        check(S.label("x", secret: .absent, .insideSecure) == nil, "label inside a secure field removed")
        check(S.label("x", secret: .absent, .unreadable) == nil, "label of an unreadable element removed")
        var asked = false
        func ask() -> S.Read { asked = true; return secret }
        check(S.label("hunter2", secret: ask(), .plain) == "hunter2" && !asked, "plain label kept, no secret read")
        check(S.fixedLabel("password", .secure) == "password", "identifier of a secure field kept")
        check(S.fixedLabel("x", .plain) == "x", "plain identifier kept")
        check(S.fixedLabel("x", .insideSecure) == nil, "identifier inside a secure field removed")
        check(S.fixedLabel("x", .unreadable) == nil, "identifier of an unreadable element removed")
    }

    /// W5: the action log has no typed text, value or typed key.
    private static func logBodyChecks() {
        func log(_ body: [String: Any], _ name: String) -> String? { SecureField.logBody(body)[name] as? String }
        let hidden = "<redacted>"
        check(log(["text": "hunter2"], "text") == hidden, "log redacts text without length")
        check(log(["text": 1234], "text") == hidden, "log redacts text of a wrong type")
        check(log(["el": "e1", "value": "hunter2"], "value") == hidden, "log redacts value")
        check(log(["value": 1234], "value") == hidden, "log redacts a number value")
        check(log(["valueContains": "hunter2"], "valueContains") == hidden, "log redacts valueContains")
        check(log(["title": "a", "el": "e1"], "title") == "a", "log keeps other fields")
        check(SecureField.logBody(["el": "e1"]).count == 1, "log adds no field")
        let path = SecureField.logBody(["op": "path", "strokes": [[1, 2, 3, 4], [5, 6, 7, 8, 9, 10]], "given": [[0, 1], [0, 2]]])
        check(path["strokes"] as? Int == 2 && path["points"] as? Int == 5 && path.count == 3, "log has only the counts of a path")
        check(SecureField.logBody(["strokes": "1,2"])["strokes"] as? Int == 0, "log has no strokes of a wrong type")
        check(Set(SecureField.logBody(["op": "end", "session": "s1", "inputSession": "s1"]).keys) == ["op"],
              "log has no session id")

        for key in ["h", "H", "2", ";", "é", "space", "kp5", "kpplus", "hunter2", ""] {
            check(log(["key": key], "key") == hidden, "log redacts key: \(key)")
            check(log(["key": key, "modifiers": ["shift"]], "key") == hidden, "log redacts key with shift: \(key)")
            check(log(["combo": key], "combo") == hidden, "log redacts combo: \(key)")
            check(log(["combo": "shift+" + key], "combo") == hidden, "log redacts combo with shift: \(key)")
        }
        check(log(["key": 5], "key") == hidden, "log redacts a key of a wrong type")
        check(log(["combo": 5], "combo") == hidden, "log redacts a combo of a wrong type")
        check(log(["key": "h", "modifiers": "cmd"], "key") == hidden, "log ignores modifiers of a wrong type")
        check(log(["key": "hunter2", "modifiers": ["cmd"]], "key") == hidden, "log redacts an unknown key with cmd")
        check(log(["combo": "cmd+h+u"], "combo") == hidden, "log redacts a combo with 2 keys")
        for m in ["alt", "option"] {
            check(log(["key": "s", "modifiers": [m]], "key") == hidden, "log redacts a key with \(m)")
            check(log(["combo": "\(m)+shift+4"], "combo") == hidden, "log redacts a combo with \(m)")
        }
        for m in ["cmd", "ctrl", "cmd+alt"] {
            let mods = m.split(separator: "+").map(String.init)
            check(log(["key": "s", "modifiers": mods], "key") == "s", "log keeps a shortcut key: \(m)")
            check(log(["combo": "\(m)+shift+4"], "combo") == "\(m)+shift+4", "log keeps a shortcut combo: \(m)")
        }
        for key in ["return", "Tab", "escape", "left", "f5", "kpenter", "kpclear"] {
            check(log(["key": key], "key") == key, "log keeps a named key: \(key)")
            check(log(["combo": "shift+" + key], "combo") == "shift+" + key, "log keeps a named key combo: \(key)")
        }
    }

    /// W6: the modes, and the folders that get a mode when they exist.
    private static func privateModeChecks() {
        check(Paths.privateDirMode == 0o700 && Paths.privateFileMode == 0o600, "private modes")
        let custom = ["CUD_DIR": "/custom/cud"]
        for dir in [Paths.supportDir(env: [:]), Paths.supportDir(env: [:]) + "/", Paths.defaultShotDir(env: [:]),
                    (Paths.actionLogPath(env: [:]) as NSString).deletingLastPathComponent] {
            check(Paths.ownsDir(dir), "owned default folder: \((dir as NSString).lastPathComponent)")
        }
        for dir in [Paths.supportDir(env: custom), Paths.defaultShotDir(env: custom), "/shared"] {
            check(!Paths.ownsDir(dir), "custom folder is not owned: \(dir)")
        }
        check(!Paths.ownsDir(NSHomeDirectory()), "home folder is not owned")
    }

    /// W6: the modes on a real folder and file, new and present.
    private static func privateFilesOnDisk() {
        let fm = FileManager.default
        let root = (NSTemporaryDirectory() as NSString)
            .appendingPathComponent("ma-cu-selftest-modes-\(UUID().uuidString)")
        defer { try? fm.removeItem(atPath: root) }
        func mode(_ path: String) -> Int {
            ((try? fm.attributesOfItem(atPath: path))?[.posixPermissions] as? NSNumber)?.intValue ?? -1
        }
        do {
            let new = (root as NSString).appendingPathComponent("new")
            try Paths.makePrivateDir(new, owned: false)
            check(mode(new) == 0o700, "new folder is private")
            chmod(new, 0o755)
            try Paths.makePrivateDir(new, owned: false)
            check(mode(new) == 0o755, "present folder that is not owned keeps its mode")
            try Paths.makePrivateDir(new, owned: true)
            check(mode(new) == 0o700, "present owned folder gets private")

            let log = (new as NSString).appendingPathComponent("actions.log")
            Paths.appendPrivate(Data("a\n".utf8), to: log)
            check(mode(log) == 0o600, "new log is private")
            chmod(log, 0o644)
            Paths.appendPrivate(Data("b\n".utf8), to: log)
            check(mode(log) == 0o600, "present log gets private")
            check((try? String(contentsOfFile: log, encoding: .utf8)) == "a\nb\n", "log append keeps the old lines")

            // A symlink: the folder and the file that it names keep their mode.
            let link = (root as NSString).appendingPathComponent("link")
            try fm.createSymbolicLink(atPath: link, withDestinationPath: new)
            chmod(new, 0o755)
            for path in [link, link + "/"] {
                try Paths.makePrivateDir(path, owned: true)
                check(mode(new) == 0o755, "folder behind a symlink keeps its mode: \(path.hasSuffix("/"))")
            }
            let logLink = (root as NSString).appendingPathComponent("log-link")
            try fm.createSymbolicLink(atPath: logLink, withDestinationPath: log)
            chmod(log, 0o644)
            Paths.appendPrivate(Data("c\n".utf8), to: logLink)
            check(mode(log) == 0o644, "log behind a symlink keeps its mode")
            check((try? String(contentsOfFile: log, encoding: .utf8)) == "a\nb\nc\n", "log behind a symlink gets the line")
        } catch {
            check(false, "private files setup: \(error.localizedDescription)")
        }
    }

    /// R6: `~` expands, a relative path is a 400, and the default compare uses
    /// the expanded path.
    private static func outputDirChecks() {
        let home = NSHomeDirectory()
        let def = (home as NSString).appendingPathComponent("Library/Application Support/ma-computer-use/screenshots")
        let a = Router.resolveOutputDir(nil, defaultDir: def)
        check(a?.dir == def && a?.isDefault == true, "outputDir absent is the default")
        let b = Router.resolveOutputDir("~/Library/Application Support/ma-computer-use/screenshots", defaultDir: def)
        check(b?.dir == def && b?.isDefault == true, "outputDir tilde expands to the default")
        let c = Router.resolveOutputDir("~/shots", defaultDir: def)
        check(c?.dir == (home as NSString).appendingPathComponent("shots") && c?.isDefault == false,
              "outputDir tilde custom")
        check(Router.resolveOutputDir("shots/x", defaultDir: def) == nil, "outputDir relative is nil (400)")
        check(Router.resolveOutputDir("", defaultDir: def) == nil, "outputDir empty is nil (400)")
        let d = Router.resolveOutputDir("/var/tmp/x", defaultDir: def)
        check(d?.dir == "/var/tmp/x" && d?.isDefault == false, "outputDir absolute kept")
    }

    /// R5: the occluded rules.
    private static func occludedChecks() {
        typealias O = ScreenshotService.Occluder
        let t = CGRect(x: 100, y: 100, width: 800, height: 600)
        let target = O(id: 9, pid: 50, bounds: t, layer: 0, alpha: 1)
        func occ(_ front: [O], skip: Set<Int> = [20]) -> Bool {
            ScreenshotService.isOccluded(id: 9, pid: 50, bbox: t, onScreen: front + [target], skipLayers: skip)
        }
        check(!occ([]), "occluded none in front")
        check(occ([O(id: 1, pid: 60, bounds: CGRect(x: 500, y: 500, width: 600, height: 400), layer: 0, alpha: 1)]),
              "occluded other app window")
        check(!occ([O(id: 2, pid: 50, bounds: CGRect(x: 200, y: 150, width: 400, height: 300), layer: 0, alpha: 1)]),
              "occluded skips own sheet inside bounds")
        check(occ([O(id: 3, pid: 50, bounds: CGRect(x: 800, y: 150, width: 400, height: 300), layer: 0, alpha: 1)]),
              "occluded counts own window outside bounds")
        check(!occ([O(id: 4, pid: 60, bounds: CGRect(x: 200, y: 200, width: 10, height: 10), layer: 0, alpha: 1)]),
              "occluded skips tiny window")
        check(!occ([O(id: 5, pid: 60, bounds: CGRect(x: 200, y: 200, width: 300, height: 300), layer: 0, alpha: 0)]),
              "occluded skips invisible window")
        check(occ([O(id: 6, pid: 60, bounds: CGRect(x: 200, y: 200, width: 300, height: 300), layer: 3, alpha: 1)]),
              "occluded counts floating panel")
        check(!occ([O(id: 7, pid: 60, bounds: CGRect(x: 0, y: 0, width: 2000, height: 25), layer: 25, alpha: 1)]),
              "occluded skips layer over 24")
        check(!occ([O(id: 8, pid: 60, bounds: CGRect(x: 0, y: 600, width: 2000, height: 80), layer: 20, alpha: 1)]),
              "occluded skips a system layer")
        check(!ScreenshotService.isOccluded(id: 9, pid: 50, bbox: t, onScreen: [
            target, O(id: 1, pid: 60, bounds: t, layer: 0, alpha: 1),
        ]), "occluded ignores windows behind")
    }

    /// S5, F7: the shared CGEventSource uses the HID system state, disables local
    /// hardware suppression in both suppression states and tags events with
    /// `agentEventTag`.
    private static func eventSuppressionChecks() {
        guard let shared = EventSuppression.sharedSource else {
            check(false, "EventSuppression.sharedSource is non-nil")
            return
        }
        check(shared.userData == agentEventTag, "EventSuppression.sharedSource carries agentEventTag")
        check(EventSuppression.isConfigured(shared), "EventSuppression.sharedSource is configured")
        check(shared.sourceStateID == .hidSystemState, "F7 EventSuppression.sharedSource uses hidSystemState")

        // F7: each event type has the tag. The check makes events and posts none.
        let mouse: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged, .rightMouseDown,
                                    .rightMouseUp, .rightMouseDragged, .otherMouseDown, .otherMouseUp, .otherMouseDragged]
        var events = mouse.map {
            CGEvent(mouseEventSource: shared, mouseType: $0, mouseCursorPosition: .zero, mouseButton: .left)
        }
        events.append(CGEvent(scrollWheelEvent2Source: shared, units: .line, wheelCount: 1, wheel1: 1, wheel2: 0, wheel3: 0))
        for down in [true, false] {
            events.append(CGEvent(keyboardEventSource: shared, virtualKey: 0, keyDown: down))
            let flags = CGEvent(keyboardEventSource: shared, virtualKey: 0x37, keyDown: down)
            flags?.type = .flagsChanged
            events.append(flags)
        }
        for event in events {
            check(event?.getIntegerValueField(.eventSourceUserData) == agentEventTag,
                  "F7 event type \(event?.type.rawValue ?? 0) has the tag")
        }

        // The detector reads real events. No event is posted.
        var human = HumanClassifier()
        func classOf(_ code: CGKeyCode, down: Bool, flags: CGEventFlags = .maskSecondaryFn, tag: Int64 = 0) -> HumanInputClass? {
            guard let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else { return .held }
            e.flags = flags
            e.setIntegerValueField(.eventSourceUserData, value: tag)
            return human.classify(event: e, type: e.type, now: 0)
        }
        for down in [true, false] {
            // Volume, mute and brightness, then F14 to F18, which BetterDisplay makes of them.
            for code in [0x48, 0x49, 0x4A, 0x90, 0x91, 0x6B, 0x71, 0x6A, 0x40, 0x4F] as [CGKeyCode] {
                check(classOf(code, down: down) == nil, "the system key \(code) does not stop the agent, down \(down)")
                for flag in [CGEventFlags.maskCommand, .maskAlternate, .maskControl, .maskShift] {
                    check(classOf(code, down: down, flags: flag) == .key,
                          "the system key \(code) with modifier \(flag.rawValue) stops the agent, down \(down)")
                }
            }
            // A, Space, Esc, F1, Mission Control and Spotlight.
            for code in [0x00, 0x31, 0x35, 0x7A, 0xA0, 0xB1] as [CGKeyCode] {
                check(classOf(code, down: down) == .key, "the key \(code) stops the agent, down \(down)")
                check(classOf(code, down: down, tag: agentEventTag) == nil, "the key \(code) of the agent does not, down \(down)")
            }
        }

        // Two points, because the real pointer can be at one of them.
        for p in [CGPoint(x: 123, y: 45), CGPoint(x: 321, y: 54)] {
            for dx: Int32 in [0, 2] {
                let event = InputService.scrollEvent(dyLines: -3, dxLines: dx, at: p)
                check(event?.location == p, "a scroll event has the target point \(p), dx \(dx)")
                check(event?.getIntegerValueField(.scrollWheelEventDeltaAxis1) == -3
                      && event?.getIntegerValueField(.scrollWheelEventDeltaAxis2) == Int64(dx)
                      && event?.getIntegerValueField(.eventSourceUserData) == agentEventTag,
                      "a scroll event keeps its lines and the tag, dx \(dx)")
            }
        }

        guard let plain = EventSuppression.makeUnconfiguredSource() else {
            check(false, "EventSuppression.makeUnconfiguredSource is non-nil")
            return
        }
        check(!EventSuppression.isConfigured(plain), "fresh CGEventSource is not configured")

        // Setting interval and only the suppression-interval mask must still fail
        // because `.eventSuppressionStateRemoteMouseDrag` is not yet configured.
        plain.localEventsSuppressionInterval = 0
        plain.setLocalEventsFilterDuringSuppressionState(
            EventSuppression.permitAll, state: .eventSuppressionStateSuppressionInterval
        )
        check(!EventSuppression.isConfigured(plain), "missing remoteMouseDrag mask fails isConfigured")

        EventSuppression.configure(plain)
        check(EventSuppression.isConfigured(plain), "configuring both suppression states passes isConfigured")
    }

    /// S7: JSON booleans and non-integer floats must not coerce into integers or doubles.
    private static func jsonTypeChecks() {
        let parsed = Json.parseObject(Data("{\"bTrue\":true,\"bFalse\":false,\"f\":12.9,\"exact\":12.0,\"n\":42}".utf8)) ?? [:]
        let b = Body(parsed)
        check(b.int("bTrue") == nil && b.int("bFalse") == nil, "Body.int rejects JSON booleans")
        check(b.double("bTrue") == nil && b.double("bFalse") == nil, "Body.double rejects JSON booleans")
        check(!b.intFits("bTrue", 0...100) && !b.intFits("bFalse", 0...100), "Body.intFits rejects JSON booleans")
        check(b.int("f") == nil && !b.intFits("f", 0...100), "Body.int and intFits reject non-integer float 12.9")
        check(b.double("f") == 12.9, "Body.double accepts finite float 12.9")
        check(b.int("exact") == 12 && b.intFits("exact", 0...100), "Body.int accepts exact integral float 12.0")
        check(b.int("n") == 42 && b.intFits("n", 0...100), "Body.int accepts integer 42")
        check(b.bool("bTrue") == true && b.bool("bFalse") == false, "Body.bool still reads booleans")
        check(Router.targetTypeError(Body(["pid": NSNumber(value: true)])) != nil, "targetTypeError rejects bool pid")
        check(Router.rangeError(Body(["pid": NSNumber(value: true)])) != nil, "rangeError rejects bool pid")
        check(Router.rangeError(Body(["pid": 12.9])) != nil, "rangeError rejects fractional pid")
    }

    /// S3: UTF-16 chunking caps each Unicode event at 20 UniChar without
    /// splitting surrogate pairs, and control chars route to virtual keycodes.
    private static func typeStringChunkChecks() {
        let ascii25 = String(repeating: "a", count: 25)
        let asciiChunks = InputService.unicodeChunks(for: ascii25)
        check(asciiChunks.count == 2 && asciiChunks[0].count == 20 && asciiChunks[1].count == 5,
              "unicodeChunks splits 25 ASCII units into 20 + 5")

        // 19 ASCII units followed by a 2-unit surrogate pair emoji (total 21 units):
        // must split as 19 + 2 so the surrogate pair stays intact.
        let boundary = String(repeating: "x", count: 19) + "\u{1F600}"
        let bChunks = InputService.unicodeChunks(for: boundary)
        check(bChunks.count == 2 && bChunks[0].count == 19 && bChunks[1].count == 2,
              "unicodeChunks keeps surrogate pair intact across boundary")
        check(bChunks.flatMap { $0 } == Array(boundary.utf16),
              "unicodeChunks preserves exact UTF-16 sequence")

        let emptyChunks = InputService.unicodeChunks(for: "")
        check(emptyChunks.isEmpty, "unicodeChunks returns empty for empty string")

        check(InputService.controlKeyCode(for: "\n") == 0x24, "newline routes to Return keycode")
        check(InputService.controlKeyCode(for: "\r") == 0x24, "carriage return routes to Return keycode")
        check(InputService.controlKeyCode(for: "\r\n") == 0x24, "CRLF routes to Return keycode")
        check(InputService.controlKeyCode(for: "\t") == 0x30, "tab routes to Tab keycode")
        check(InputService.controlKeyCode(for: "a") == nil, "plain letter has no control keycode")
    }

    /// S7: multi-modifier chords emit per-modifier flagsChanged press and
    /// reverse-order release sequences while preserving Caps Lock.
    private static func modifierSequenceChecks() {
        let seq = InputService.modifierSequence(for: [.maskCommand, .maskShift], preserved: [.maskAlphaShift])
        check(seq.down.count == 2 && seq.up.count == 2, "cmd+shift emits 2 downs and 2 ups")
        check(seq.down[0].keyCode == 0x37 && seq.down[0].flags == [.maskAlphaShift, .maskCommand],
              "cmd press preserves Caps Lock")
        check(seq.down[1].keyCode == 0x38 && seq.down[1].flags == [.maskAlphaShift, .maskCommand, .maskShift],
              "shift press accumulates on cmd and Caps Lock")
        check(seq.up[0].keyCode == 0x38 && seq.up[0].flags == [.maskAlphaShift, .maskCommand],
              "shift releases first")
        check(seq.up[1].keyCode == 0x37 && seq.up[1].flags == [.maskAlphaShift],
              "cmd releases back to preserved Caps Lock")

        let caps = InputService.modifierSequence(for: [.maskAlphaShift], preserved: [])
        check(caps.down.count == 1 && caps.down[0].keyCode == 0x39 && caps.down[0].flags == [.maskAlphaShift],
              "explicit caps emits Caps Lock keycode")
        check(caps.up.count == 1 && caps.up[0].keyCode == 0x39 && caps.up[0].flags == [],
              "explicit caps releases to empty flags")

        // F10: Caps Lock of the user is not in the flags of the key.
        let user: CGEventFlags = [.maskAlphaShift, .maskShift]
        let plain = InputService.keyPressFlags([], userState: user)
        check(plain.key == [] && plain.preserved == .maskAlphaShift, "F10 Caps Lock of the user does not change a key")
        let chord = InputService.keyPressFlags(.maskCommand, userState: user)
        check(chord.key == .maskCommand && chord.preserved == .maskAlphaShift, "F10 a chord has only its own flags")
        check(InputService.keyPressFlags(.maskAlphaShift, userState: []).key == .maskAlphaShift,
              "F10 a request can have Caps Lock")
        let on = InputService.modifierSequence(for: .maskAlphaShift, preserved: .maskAlphaShift)
        check(on.up.last?.flags == .maskAlphaShift, "F10 a request with Caps Lock does not clear Caps Lock of the user")
    }

    /// F9: a walk stops before the client does. The `targets` list is complete.
    private static func readTimeChecks() {
        func margin(_ limit: TimeInterval) -> TimeInterval { 100 + limit - AXService.walkEnd(endsAt: 100 + limit, now: 100) }
        check(abs(margin(30) - 4.5) < 0.001, "F9 margin of a long read")
        check(margin(30) > 2 * TimeInterval(AXService.messagingTimeout), "F9 margin has room for two reads that time out")
        check(AXService.appIsStuck(role: nil, took: 2) && !AXService.appIsStuck(role: nil, took: 0.1)
              && !AXService.appIsStuck(role: "AXGroup", took: 3), "F3 a walk stops when the app does not answer")
        check(abs(margin(0.1) - 0.02) < 0.001, "F9 margin of a short read keeps most of its time")
        check(AXService.walkEnd(endsAt: 99, now: 100) == 99, "F9 no margin after the end")
        check(AXService.walkEnd(endsAt: .infinity, now: 100) == .infinity, "F9 no limit stays no limit")
        check(AXService.shortWalkEnd(endsAt: 130, now: 100) == 108, "find and compact snapshot: 8 s for the walk")
        check(AXService.shortWalkEnd(endsAt: .infinity, now: 100) == 108, "find and compact snapshot: 8 s with no client limit")
        check(abs(AXService.shortWalkEnd(endsAt: 100.1, now: 100) - 100.08) < 0.001,
              "find and compact snapshot: a short client limit comes first")
        for (route, limit, want) in [("targets", nil, 50), ("targets", 0, 1), ("targets", 501, 501),
                                     ("targets", 10_000, 10_000), ("targets", 10_001, 10_000),
                                     ("find", nil, 25), ("find", 0, 1), ("find", 501, 500)] as [(String, Int?, Int)] {
            check(Router.readLimit(route, limit) == want, "limit \(limit ?? -1) of \(route) is \(want)")
        }
    }

    /// The exit rule on a fake clock.
    private static func exitRuleChecks() {
        func state(at: TimeInterval = 0, active: Int = 0, seen: Bool = true) -> DaemonState.Snapshot {
            .init(lastCaptureOkAt: nil, consecutiveTimeouts: 0, activeWorkerPid: nil, socketInode: 0, socketPath: nil,
                  activeRequests: active, lastActivityAt: at, leaseSeen: seen)
        }
        /// The first second with a reason. The state and the lease count come from the time.
        func exit(_ idleMs: Int64 = 600_000, explicit: Bool = false, until: Int = 2_000,
                  _ at: (Int) -> (live: Int, state: DaemonState.Snapshot)) -> Int? {
            var rule = ExitRule(idleMs: idleMs, explicit: explicit)
            return (0...until).first { t in
                let (live, state) = at(t)
                return rule.reason(live: live, state: state, now: TimeInterval(t)) != nil
            }
        }
        check(exit { ($0 < 100 ? 1 : 0, state()) } == 110, "exit: 10 s after the last session closed")
        check(exit { ($0 < 700 ? 1 : 0, state()) } == 710, "exit: also 10 s when the last request is older than 10 min")
        check(exit { ($0 < 100 ? 2 : 1, state()) } == nil, "exit: two sessions and one closes, the helper stays")
        check(exit(until: 90_000) { _ in (1, state()) } == nil, "exit: a session that is idle for 25 h keeps the helper")
        check(exit { ($0 < 100 || (105..<200).contains($0) ? 1 : 0, state()) } == 210,
              "exit: a new lease in the 10 s starts the time again")
        check(exit { ($0 < 100 ? 1 : 0, state(at: $0 < 106 ? 0 : 106)) } == 116, "exit: a request in the 10 s starts the time again")
        check(exit { ($0 < 100 ? 1 : 0, state(at: $0 < 150 ? 0 : 150, active: $0 < 150 ? 1 : 0)) } == 160,
              "exit: never during a request")
        check(exit { _ in (0, state(seen: false)) } == 600, "exit: with no lease ever, the limit is 10 min")
        check(exit { _ in (0, state()) } == 10, "exit: a lease that only a ping saw counts")
        check(exit(60_000, explicit: true) { ($0 < 100 ? 1 : 0, state(at: 90)) } == 150,
              "exit: CUD_IDLE_MS replaces the 10 s")
        check(exit(2_000, explicit: true) { _ in (0, state(seen: false)) } == 2, "exit: a short CUD_IDLE_MS works with no lease")
        // The full time from the close to the decision is 12 s maximum.
        check(LeaseMonitor.sweepMs(idleMs: 600_000, explicit: false) == 1_000, "exit: a check each 1 s")
        check(LeaseMonitor.sweepMs(idleMs: 600_000, explicit: true) == 30_000
              && LeaseMonitor.sweepMs(idleMs: 1_000, explicit: true) == 250, "exit: CUD_IDLE_MS keeps its check times")
        // `clock_gettime(3)`: CLOCK_UPTIME_RAW does not increment while the system is asleep.
        let raw = TimeInterval(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / 1_000_000_000
        check(abs(DaemonState().snapshot().lastActivityAt - raw) < 1, "exit: the clock stops while the Mac sleeps")
    }

    /// The lease files on disk: a dead process, a live one, an old lease, and a new
    /// lease between the two counts.
    private static func leaseSweepChecks() {
        let fm = FileManager.default
        // Short, because a socket path has a limit of 103 bytes.
        let base = (NSTemporaryDirectory() as NSString).appendingPathComponent("cu-\(UUID().uuidString.prefix(8))")
        let sock = (base as NSString).appendingPathComponent("c.sock")
        let dir = Paths.leasesDir(socketPath: sock)
        defer {
            chmod(dir, 0o700)
            try? fm.removeItem(atPath: base)
        }
        func lease(_ pid: pid_t) {
            fm.createFile(atPath: (dir as NSString).appendingPathComponent("\(pid)"), contents: Data("{\"pid\":\(pid)}".utf8))
        }
        func left() -> [String] { ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).sorted() }
        do {
            try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
            let child = Process()
            child.executableURL = URL(fileURLWithPath: "/bin/sleep")
            child.arguments = ["60"]
            try child.run()
            let me = getpid()

            // A new helper waits for the lock of the one that exits.
            let lock = Paths.lockPath(socketPath: sock)
            let old = try HTTPServer.takeLock(lock, wait: 0)
            check((try? HTTPServer.takeLock(lock, wait: 0.1)) == nil, "lock: no second helper while the first one runs")
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.2) { close(old) }
            let server = HTTPServer(socketPath: sock, pingHandler: { (200, [:]) }) { _, _, _, _ in (200, [:]) }
            check((try? server.start()) != nil, "lock: a new helper starts when the old one ends")
            server.stop()

            // A session can close before the first sweep.
            let pinged = DaemonState()
            pinged.setSocket(path: sock, inode: 0)
            _ = Router.pingResponse(state: pinged)
            check(!pinged.snapshot().leaseSeen, "leases: a ping with no lease notes none")
            lease(me)
            _ = Router.pingResponse(state: pinged)
            check(pinged.snapshot().leaseSeen, "leases: a ping notes a live lease")
            try fm.removeItem(atPath: (dir as NSString).appendingPathComponent("\(me)"))

            let state = DaemonState()
            var rule = ExitRule(idleMs: 600_000, explicit: false)
            let start = HumanActivityMonitor.uptime()
            func sweep(_ at: TimeInterval, _ onClosing: () -> Void = {}) -> String? {
                LeaseMonitor.sweep(&rule, state: state, leasesDir: dir, now: start + at, onClosing: onClosing)
            }

            lease(child.processIdentifier)
            check(sweep(0) == nil && left().count == 1 && state.snapshot().leaseSeen, "leases: a live process keeps its lease")
            kill(child.processIdentifier, SIGKILL)
            child.waitUntilExit()
            check(sweep(2) == nil && left().isEmpty, "leases: the file of a process that got SIGKILL goes away")
            check(sweep(11) == nil && !state.isClosing && Router.pingResponse(state: state).status == 200,
                  "leases: ping answers in the 10 s")

            for mode: mode_t in [0o000, 0o444] {
                chmod(dir, mode)
                check(sweep(12.5) == nil && !state.isClosing, "leases: no exit when the folder cannot be read, mode \(mode)")
                chmod(dir, 0o700)
                state.cancelClosing()
            }
            check(sweep(12.6) { state.beginWork() } == nil && !state.isClosing,
                  "leases: a request that comes during the decision stops the exit")
            state.endWork()

            // A session starts at the moment of the exit. Its ping came before the 503.
            check(sweep(13) { lease(me) } == nil && !state.isClosing, "leases: a lease that comes during the decision stops the exit")
            state.beginWork()
            check(sweep(14) == nil && !state.beginClosing(), "leases: no exit during a request")
            state.endWork()

            // A lease of a live process with no call for more than 24 h.
            let dayAgo = Date(timeIntervalSinceNow: -LeaseMonitor.maxLeaseAgeSeconds - 60)
            try fm.setAttributes([.modificationDate: dayAgo], ofItemAtPath: (dir as NSString).appendingPathComponent("\(me)"))
            check(sweep(20) == nil && left().isEmpty, "leases: a lease with no call for 24 h goes away")
            check(sweep(29) == nil && sweep(31) != nil, "leases: then the helper stops after 10 s")
            check(state.isClosing && Router.pingResponse(state: state).status == 503, "leases: ping gives a 503 during the exit")
        } catch {
            check(false, "leases: setup: \(error.localizedDescription)")
        }
    }

    /// S9: HTTP header and JSON body parsing reject Transfer-Encoding and malformed JSON.
    private static func httpParseChecks() {
        let te = HTTPServer.parseHeaders("POST /apps HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked")
        if case .failure(let err) = te {
            check(err.status == 400 && err.message.contains("Transfer-Encoding"),
                  "HTTPServer rejects Transfer-Encoding with 400")
        } else {
            check(false, "HTTPServer rejects Transfer-Encoding with 400")
        }

        let badJson = HTTPServer.parseBody(Data("{bad".utf8), contentLength: 4)
        if case .failure(let err) = badJson {
            check(err.status == 400 && err.message == "invalid JSON body",
                  "HTTPServer rejects malformed JSON body with 400")
        } else {
            check(false, "HTTPServer rejects malformed JSON body with 400")
        }

        let arrJson = HTTPServer.parseBody(Data("[1,2]".utf8), contentLength: 5)
        if case .failure(let err) = arrJson {
            check(err.status == 400, "HTTPServer rejects non-object JSON body with 400")
        } else {
            check(false, "HTTPServer rejects non-object JSON body with 400")
        }

        let empty = HTTPServer.parseBody(Data(), contentLength: 0)
        if case .success(let dict) = empty {
            check(dict.isEmpty, "HTTPServer accepts empty body with Content-Length 0")
        } else {
            check(false, "HTTPServer accepts empty body with Content-Length 0")
        }
    }
}
