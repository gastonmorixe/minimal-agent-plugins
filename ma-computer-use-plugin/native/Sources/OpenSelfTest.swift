import ApplicationServices
import Foundation

// Offline checks of `open`, with a fake tap, a fake clock and fake apps: no app
// starts, no window moves and no event tap runs.

private final class FakeOpenTap: HumanTap {
    let onHuman: (HumanInputClass) -> Void
    let finished = true
    init(_ onHuman: @escaping (HumanInputClass) -> Void) { self.onHuman = onHuman }
    func start() -> HumanActivityError? { nil }
    func ensureEnabled() -> Bool { true }
    func stop() {}
}

/// One fake Mac. `log` has each effect in sequence.
private final class OpenRig {
    static let safari = OpenEffects.App(url: URL(fileURLWithPath: "/Applications/Safari.app"),
                                        bundleId: "com.apple.Safari", name: "Safari")
    var now: TimeInterval = 100
    var log: [String] = []
    var tap: FakeOpenTap?
    var noWindowServer = false
    var trusted = true
    var blocked = false
    var killed = false
    var secure = false
    var found = OpenEffects.Found.app(safari)
    var runningPid: pid_t?
    /// A second copy of the app.
    var otherPid: pid_t?
    /// The process that macOS gives after a launch.
    var launchPid: pid_t = 501
    /// The time until macOS answers a launch. Nil: never.
    var launchTime: TimeInterval? = 0.2
    var launchError: String?
    var launched: [URL?] = []
    var launchedAt: TimeInterval?
    /// The windows of the app. `since` is the time after the launch, or nil before it.
    var windows: (_ since: TimeInterval?) -> OpenWindows = { _ in .list([OpenRig.window(1, "Start")]) }
    var windowId: (_ since: TimeInterval?) -> UInt32? = { _ in 77 }
    var outcomes: [AXService.ActivateOutcome] = []
    /// The time that the app needs for one read of its windows, and for one front step.
    var readTime: TimeInterval = 0
    var frontTime: TimeInterval = 0.03
    /// The time of the last front step that began.
    var frontAt: TimeInterval?
    var fronts = 0
    var onPause: () -> Void = {}
    /// The time before the run starts: the quiet wait has a maximum of 5 s.
    var beforeQuiet: TimeInterval = 0
    var onFront: () -> Void = {}
    var cursor: [CursorEvent] = []
    private var pending: (at: TimeInterval, reply: (OpenEffects.LaunchReply) -> Void)?

    /// A window with its own identity. Nothing is read from the ref.
    static func window(_ n: Int32, _ title: String?, focused: Bool = true, minimized: Bool = false,
                       side: CGFloat = 600) -> OpenWindow {
        OpenWindow(ref: AXUIElementCreateApplication(900_000 + n), title: title,
                   frame: CGRect(x: 10, y: 20, width: side, height: side), focused: focused, minimized: minimized)
    }

    /// A step that needs `time` and must stop at `until`. False when it did not end.
    private func spend(_ time: TimeInterval, _ until: TimeInterval) -> Bool {
        let left = max(0.05, until - now)
        now += min(time, left)
        return time <= left
    }

    private var since: TimeInterval? { launchedAt.map { now - $0 } }

    lazy var held = HeldButton { _ in { _ in } }
    lazy var store = InputSessionStore(
        monitor: HumanActivityMonitor(
            linger: 0,
            makeTap: { [unowned self] human, _ in
                let t = FakeOpenTap(human)
                log.append("tap")
                tap = t
                return t
            },
            clock: { [unowned self] in now },
            sleep: { [unowned self] in now += $0 },
            secureInputActive: { [unowned self] _ in secure },
            userSessionActive: { true }, inputHeld: { [] }),
        held: held, clock: { [unowned self] in now }, schedule: { _, _ in })

    lazy var effects = OpenEffects(
        windowServer: { [unowned self] in WindowServer.refusal(absent: noWindowServer) },
        accessibility: { [unowned self] in trusted ? nil : (403, ["error": "ax"]) },
        gate: { [unowned self] in blocked ? ["error": "blocked"] : nil },
        disabled: { [unowned self] in killed ? "killed" : nil },
        find: { [unowned self] _ in now += beforeQuiet; return found },
        running: { [unowned self] _ in [runningPid, otherPid].compactMap { $0 } },
        launch: { [unowned self] _, url, reply in
            log.append("launch")
            launched.append(url)
            launchedAt = now
            if let launchTime { pending = (now + launchTime, reply) }
        },
        windows: { [unowned self] _, until in
            spend(readTime, until) ? windows(since) : .noAnswer(.cannotComplete)
        },
        windowId: { [unowned self] _, _ in windowId(since) },
        activate: { [unowned self] _, until, checkpoint in
            frontAt = now
            onFront()
            guard checkpoint() == nil else { return .stopped }
            log.append("front")
            defer { fronts += 1 }
            guard spend(frontTime, until) else { return .windowNotFocused }
            return fronts < outcomes.count ? outcomes[fronts] : .ok
        },
        handle: { _ in "e7" },
        clock: { [unowned self] in now },
        pause: { [unowned self] in
            now += $0
            onPause()
            guard let due = pending, now >= due.at else { return }
            pending = nil
            due.reply(launchError.map { .failed($0) } ?? .running(launchPid))
        },
        cursor: { [unowned self] in cursor.append($0) })

    func open(_ body: [String: Any], limit: TimeInterval = 30,
              gone: @escaping () -> Bool = { false }) -> (status: Int, body: [String: Any]) {
        let r = Router.handleOpen(Body(body), clientGone: gone, endsAt: now + limit, store: store, effects: effects)
        return (r.status, r.json as? [String: Any] ?? [:])
    }
}

extension SelfTest {
    static func openChecks() {
        openParseChecks()
        openGateChecks()
        openWindowChecks()
        openGoneChecks()
        openPageChecks()
        openTimeoutChecks()
        openLimitChecks()
        openUserChecks()
        openCursorChecks()
        windowsReadChecks()
        confirmChecks()
    }

    /// `open` shows "Computer use on" as the other inputs, and it has no point.
    private static func openCursorChecks() {
        var rig = OpenRig()
        check(rig.open(app).status == 200 && rig.cursor == [.begin(.working, at: nil), .end], "open tells its start and its end")
        rig = OpenRig()
        rig.onFront = { [unowned rig] in rig.tap?.onHuman(.click) }
        check(rig.open(app).status == 409 && rig.cursor == [.begin(.working, at: nil), .stopped(.yieldedToHuman(.click))],
              "open tells the stop of the user")
        rig = OpenRig()
        check(rig.open(["bundleId": ""]).status == 400 && rig.cursor.isEmpty, "a bad open does not change the cursor")
        rig = OpenRig()
        rig.secure = true
        check(rig.open(app).status == 409 && rig.cursor == [.stopped(.secureInput)], "an open that cannot start tells its stop")
        rig = OpenRig()
        let expired = rig.open(["bundleId": "com.apple.Safari", "inputSession": "none"])
        check(expired.body["code"] as? String == "session_expired" && rig.cursor.isEmpty, "an open of an expired batch tells nothing")
    }

    private static let app: [String: Any] = ["bundleId": "com.apple.Safari"]
    private static let page: [String: Any] = ["bundleId": "com.apple.Safari", "url": "https://example.com/a"]

    private static func openParseChecks() {
        func parse(_ body: [String: Any]) -> (request: OpenRequest?, error: String) {
            switch OpenRequest.parse(Body(body)) {
            case .ok(let r): return (r, "")
            case .bad(let text): return (nil, text)
            }
        }
        for url in ["https://example.com", "HTTP://127.0.0.1:8080/a?b=c#d", "https://es.wikipedia.org/wiki/España"] {
            check(parse(["url": url]).request?.url != nil, "open accepts \(url)")
        }
        for url in ["file:///etc/secret", "javascript:alert(1)//secret", "slack://secret", "data:text/html,secret",
                    "x-apple.systempreferences:secret", "about:blank", "example.com/secret", "https:secret", "https://",
                    "http:///secret", " https://example.com/secret", "https://example.com/a secret",
                    "https://example.com\\secret", "https://example.com/\nsecret", ""] {
            let r = parse(["url": url])
            check(r.request == nil && r.error.contains("http:// or https://") && !r.error.contains("secret"),
                  "open refuses \(url.debugDescription): \(r.error)")
        }
        check(parse(["url": "slack://secret"]).error.contains("slack:"), "the error names the scheme")
        check(parse(["url": 5]).request == nil, "open refuses a url that is no text")
        check(parse([:]).error.contains("bundleId or url"), "open needs an app or a page")
        check(parse(["bundleId": ""]).request == nil, "open refuses an empty bundleId")
        check(parse(app).request?.timeout == 10 && parse(["url": "https://a.b", "timeoutMs": 2000]).request?.timeout == 2,
              "open has a time limit")
        for ms in [999, 20_001, 1500.5, true] as [Any] {
            check(parse(["bundleId": "a.b", "timeoutMs": ms]).error.contains("1000 to 20000"), "open refuses timeoutMs \(ms)")
        }
        check(SecureField.logBody(page)["url"] as? String == "<redacted>"
              && SecureField.logBody(page)["bundleId"] as? String == "com.apple.Safari", "the log has no URL")
    }

    /// Part of `windowServerChecks`.
    static func openWindowServerCheck() {
        let rig = OpenRig()
        rig.noWindowServer = true
        rig.trusted = false
        let r = rig.open(app)
        check(r.status == 503 && r.body["code"] as? String == "no_window_server" && rig.log.isEmpty,
              "no window server refuses open")
    }

    /// Each refusal comes before a tap starts, and nothing opens.
    private static func openGateChecks() {
        func refused(_ name: String, _ status: Int, _ code: String? = nil, _ body: [String: Any] = page,
                     _ change: (OpenRig) -> Void) {
            let rig = OpenRig()
            change(rig)
            let r = rig.open(body)
            check(r.status == status && r.body["code"] as? String == code && r.body["error"] != nil && rig.log.isEmpty,
                  "open refused, \(name): \(r.status) \(rig.log)")
        }
        refused("no Accessibility", 403) { $0.trusted = false }
        refused("kill switch or rate limit", 429) { $0.blocked = true }
        refused("bad URL", 400, nil, ["url": "file:///a"]) { _ in }
        refused("bad session type", 400, nil, ["bundleId": "a.b", "inputSession": 5]) { _ in }
        refused("no such app", 409, "app_not_found") { $0.found = .missing }
        refused("an app that opens no web page", 409, "app_cannot_open_url") { $0.found = .cannotOpenPage }
        // The switch comes on in the quiet wait.
        let rig = OpenRig()
        rig.killed = true
        check(rig.open(app).status == 429 && !rig.log.contains("launch"), "open: the kill switch after the quiet wait")
        let late = OpenRig()
        late.windows = { _ in late.killed = true; return .list([OpenRig.window(1, "a")]) }
        let r = late.open(app)
        check(r.status == 429 && r.body["opened"] as? Bool == true && !late.log.contains("front"),
              "open: the kill switch before the front")
        // The switch comes on in the read before the launch.
        let before = OpenRig()
        before.runningPid = 501
        before.windows = { _ in before.killed = true; return .list([OpenRig.window(1, "a")]) }
        let b = before.open(page)
        check(b.status == 429 && b.body["opened"] as? Bool == false && before.launched.isEmpty,
              "open: the kill switch before the launch: \(b.status) \(before.log)")
        check(Safety.mutatingRoutes.contains("open"), "open is a gated route")
        let unknown = OpenRig()
        check(unknown.open(app.merging(["inputSession": "x"]) { a, _ in a }).body["code"] as? String == "session_expired"
              && unknown.log.isEmpty, "open with an unknown session opens nothing")
    }

    private static func openWindowChecks() {
        // The app does not run. Its window comes 0.5 s after the launch.
        var rig = OpenRig()
        rig.windows = { since in
            guard let since else { return .noAnswer(.cannotComplete) }
            return since < 0.3 ? .noAnswer(.cannotComplete) : .list(since < 0.5 ? [] : [OpenRig.window(1, "Start")])
        }
        var r = rig.open(app)
        check(r.status == 200 && rig.log == ["tap", "launch", "front"], "open starts an app: \(rig.log)")
        check(r.body["ok"] as? Bool == true && r.body["pid"] as? Int == 501 && r.body["windowId"] as? Int == 77
              && r.body["el"] as? String == "e7" && r.body["title"] as? String == "Start"
              && r.body["bundleId"] as? String == "com.apple.Safari" && r.body["app"] as? String == "Safari"
              && r.body["started"] as? Bool == true && r.body["front"] as? Bool == true
              && (r.body["bbox"] as? [NSNumber])?.map(\.doubleValue) == [10, 20, 600, 600]
              && r.body["warning"] == nil, "open gives the window: \(r.body)")
        let ms = r.body["waitedMs"] as? Int ?? 0
        check((500...700).contains(ms), "open waits only until the window is there: \(ms) ms")

        // It runs and has a window: only the front changes.
        rig = OpenRig()
        rig.runningPid = 400
        r = rig.open(app)
        check(r.status == 200 && rig.log == ["tap", "front"] && r.body["started"] as? Bool == false
              && r.body["pid"] as? Int == 400, "open shows an app that runs, with no launch: \(rig.log)")
        // It runs with no window, or does not answer: macOS must reopen it.
        for first in [OpenWindows.list([]), .noAnswer(.cannotComplete)] {
            rig = OpenRig()
            rig.runningPid = 501
            rig.windows = { $0 == nil ? first : .list([OpenRig.window(1, "Start")]) }
            r = rig.open(app)
            check(r.status == 200 && rig.launched == [nil] && r.body["started"] as? Bool == false,
                  "open reopens an app with \(first)")
        }
        // A minimized window is enough: the front step shows it.
        rig = OpenRig()
        rig.runningPid = 400
        rig.windows = { _ in .list([OpenRig.window(1, "a", minimized: true)]) }
        check(rig.open(app).status == 200 && rig.log == ["tap", "front"], "open shows a minimized window")

        // The window that the user sees, not a small helper window or a minimized one.
        let small = OpenRig.window(1, "tiny", side: 10)
        let hidden = OpenRig.window(2, "hidden", minimized: true)
        let back = OpenRig.window(3, "back", focused: false)
        let main = OpenRig.window(4, "main")
        func picked(_ list: [OpenWindow], _ before: [OpenWindow]?, page: Bool) -> String? {
            OpenRun.pick(list, before: before, page: page)?.window.title
        }
        check(picked([small, hidden, back, main], [], page: false) == "main", "pick the focused window")
        check(picked([small, hidden, back], [], page: false) == "back", "pick a window that shows")
        check(picked([small, hidden], [], page: false) == "hidden", "pick a minimized window last")
        check(picked([small], [], page: false) == nil, "a very small window does not count")

        // The window id can come some time after the window.
        rig = OpenRig()
        rig.windowId = { ($0 ?? 0) < 0.6 ? nil : 88 }
        check(rig.open(app).body["windowId"] as? Int == 88, "open waits for the window id")
        rig = OpenRig()
        rig.windowId = { _ in nil }
        r = rig.open(app)
        check(r.status == 200 && r.body["windowId"] == nil && (r.body["warning"] as? String)?.contains("windowId") == true
              && (r.body["waitedMs"] as? Int ?? 9999) < 1600, "open with no window id says it: \(r.body)")

        // A new app can refuse the front for a moment.
        rig = OpenRig()
        rig.outcomes = [.notFrontmost, .ok]
        r = rig.open(app)
        check(rig.fronts == 2 && r.body["front"] as? Bool == true && r.body["warning"] == nil, "open tries the front again")
        rig = OpenRig()
        rig.outcomes = Array(repeating: .notFrontmost, count: 9)
        r = rig.open(app)
        check(rig.fronts == 3 && r.status == 200 && r.body["front"] as? Bool == false
              && (r.body["warning"] as? String)?.contains("activate") == true, "open says that the app is not in front: \(r.body)")
    }

    /// The window that `open` found can go away before it is in front.
    private static func openGoneChecks() {
        // The app stops after one good list.
        var rig = OpenRig()
        rig.outcomes = Array(repeating: .staleElement, count: 9)
        rig.windows = { [unowned rig] _ in rig.fronts > 0 ? .noAnswer(.cannotComplete) : .list([OpenRig.window(1, "a")]) }
        var r = rig.open(app)
        check(r.status == 409 && r.body["ok"] as? Bool == false && r.body["error"] != nil && r.body["el"] == nil
              && r.body["opened"] as? Bool == true, "open: an app that stops is an error: \(r.body)")
        // Each window goes away.
        rig = OpenRig()
        rig.outcomes = Array(repeating: .staleElement, count: 9)
        r = rig.open(app)
        check(r.status == 409 && r.body["code"] as? String == "window_gone" && r.body["el"] == nil && rig.fronts == 3,
              "open: a window that goes away is an error: \(r.body)")
        // A start window goes away, and the main window comes.
        rig = OpenRig()
        rig.outcomes = [.staleElement, .ok]
        rig.windows = { [unowned rig] _ in .list([rig.fronts > 0 ? OpenRig.window(2, "Main") : OpenRig.window(1, "Splash")]) }
        r = rig.open(app)
        check(r.status == 200 && r.body["title"] as? String == "Main" && r.body["front"] as? Bool == true,
              "open gives the window that comes after a start window: \(r.body)")
    }

    private static func openPageChecks() {
        // A page always goes to macOS, also when the app has a window.
        let old = OpenRig.window(1, "Old page")
        var rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { ($0 ?? 0) < 0.4 ? .list([old]) : .list([OpenRig.window(1, "Markets")]) }
        var r = rig.open(page)
        check(rig.launched == [URL(string: "https://example.com/a")] && r.body["title"] as? String == "Markets"
              && r.body["warning"] == nil && r.body["started"] as? Bool == false
              && r.body["page"] as? String == "new", "open waits for the new title: \(r.body)")
        // The page is in a new window, and the old one still has the focus.
        rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { $0 == nil ? .list([old]) : .list([old, OpenRig.window(2, "Markets", focused: false)]) }
        check(rig.open(page).body["title"] as? String == "Markets", "open gives the new window of the page")
        // The unread count of a window in the back changes, and the page never loads.
        rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { .list([OpenRig.window(5, $0 == nil ? "Mail" : "(1) Mail", focused: false), old]) }
        r = rig.open(page)
        check(r.body["page"] as? String == "not_confirmed" && r.body["title"] as? String == "Old page",
              "open: a title change in a window in the back is no proof: \(r.body)")
        // The same change, and the page loads later in the window with the focus.
        rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { since in
            .list([OpenRig.window(5, since == nil ? "Mail" : "(1) Mail", focused: false),
                   (since ?? 0) < 0.8 ? old : OpenRig.window(1, "Markets")])
        }
        r = rig.open(page)
        check(r.body["page"] as? String == "new" && r.body["title"] as? String == "Markets",
              "open waits for the window with the focus: \(r.body)")
        // A temporary title, and then the title of the page.
        for temporary in ["Untitled", "", " "] {
            rig = OpenRig()
            rig.runningPid = 501
            rig.windows = { since in
                let t = since ?? 0
                return .list([t < 0.4 ? old : OpenRig.window(1, t < 0.9 ? temporary : "Markets")])
            }
            r = rig.open(page)
            check(r.body["page"] as? String == "new" && r.body["title"] as? String == "Markets",
                  "open waits after the title \(temporary.debugDescription): \(r.body)")
            rig = OpenRig()
            rig.runningPid = 501
            rig.windows = { $0 == nil ? .list([old]) : .list([OpenRig.window(1, temporary)]) }
            check(rig.open(page).body["page"] as? String == "not_confirmed",
                  "open: the title \(temporary.debugDescription) alone is no proof")
        }
        // A title that could not be read proves nothing.
        for (first, then) in [("Old page", nil), (nil, "Old page")] as [(String?, String?)] {
            rig = OpenRig()
            rig.runningPid = 501
            rig.windows = { .list([OpenRig.window(1, $0 == nil ? first : then)]) }
            check(rig.open(page).body["page"] as? String == "not_confirmed", "open: no title is no proof, \(first ?? "nil")")
        }
        // Two copies: the launch gives the other one, which ran already or is new.
        for (other, started) in [(502, false), (nil, true)] as [(pid_t?, Bool)] {
            rig = OpenRig()
            rig.runningPid = 400
            rig.otherPid = other
            rig.launchPid = 502
            rig.windows = { $0 == nil ? .list([old]) : .list([OpenRig.window(7, "Session page")]) }
            r = rig.open(page)
            check(r.body["pid"] as? Int == 502 && r.body["page"] as? String == "not_confirmed"
                  && r.body["started"] as? Bool == started && (r.body["warning"] as? String)?.contains("old page") == true,
                  "open: a different copy, started \(started): \(r.body)")
        }
        // Nothing changes: the same page, or a page that does not load.
        rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { _ in .list([old]) }
        r = rig.open(page)
        let ms = r.body["waitedMs"] as? Int ?? 0
        check(r.status == 200 && (r.body["warning"] as? String)?.contains("old page") == true
              && r.body["page"] as? String == "not_confirmed" && (2000...2600).contains(ms),
              "open says that it saw no change: \(r.body)")
        // The app did not answer before, so no compare is possible.
        rig = OpenRig()
        rig.runningPid = 501
        rig.windows = { $0 == nil ? .noAnswer(.cannotComplete) : .list([old]) }
        check((rig.open(page).body["warning"] as? String)?.contains("old page") == true, "open with no read before it says it")
        // A new app can show the windows of its last session, and nothing is there to compare.
        rig = OpenRig()
        r = rig.open(page)
        check(r.body["page"] as? String == "not_confirmed" && r.body["warning"] == nil
              && (r.body["waitedMs"] as? Int ?? 9999) < 600, "open of a page in a new app: \(r.body)")
        check(OpenRig().open(app).body["page"] == nil, "open with no url gives no page field")
    }

    private static func openTimeoutChecks() {
        // macOS says that the app runs, and the app never answers.
        for (state, text) in [(OpenWindows.noAnswer(.cannotComplete), "did not answer"), (.list([]), "no window")] {
            let rig = OpenRig()
            rig.windows = { _ in state }
            let r = rig.open(app.merging(["timeoutMs": 3000]) { a, _ in a })
            let error = r.body["error"] as? String ?? ""
            check(r.status == 409 && r.body["code"] as? String == "open_timeout" && error.contains(text)
                  && error.contains("3000 ms") && r.body["pid"] as? Int == 501 && r.body["opened"] as? Bool == true
                  && r.body["started"] as? Bool == true && !rig.log.contains("front"), "open timeout, \(text): \(r.body)")
            check(rig.now < 104.5, "open ends at its limit: \(rig.now)")
        }
        // macOS never answers.
        var rig = OpenRig()
        rig.launchTime = nil
        var r = rig.open(app)
        check(r.body["code"] as? String == "open_timeout" && r.body["pid"] == nil && r.body["opened"] as? Bool == true
              && (r.body["error"] as? String)?.contains("macOS") == true, "open timeout, no answer of macOS: \(r.body)")
        // The time of the client is shorter than the limit.
        rig = OpenRig()
        rig.windows = { _ in .list([]) }
        r = rig.open(app, limit: 4)
        check(r.body["code"] as? String == "open_timeout" && rig.now < 104, "open answers before the client stops: \(rig.now)")
        // macOS gives an error.
        rig = OpenRig()
        rig.launchError = "the app is damaged"
        r = rig.open(app)
        check(r.status == 409 && r.body["code"] as? String == "open_failed" && r.body["opened"] as? Bool == false
              && (r.body["error"] as? String)?.contains("damaged") == true && !rig.log.contains("front"), "open failed: \(r.body)")
    }

    /// No step continues after the limit, so the client always gets the answer.
    private static func openLimitChecks() {
        /// The time of the answer, from the request, in the slowest case that still opens.
        func slowest(_ ms: Int, _ change: (OpenRig) -> Void) -> (seconds: TimeInterval, rig: OpenRig, body: [String: Any]) {
            let rig = OpenRig()
            change(rig)
            let from = rig.now
            var body: [String: Any] = page
            body["timeoutMs"] = ms
            rig.beforeQuiet = 5
            let r = rig.open(body)
            return (rig.now - from, rig, r.body)
        }
        // The app shows its window at the end, and then the front step hangs.
        for (ms, most) in [(10_000, 16.5), (20_000, 26.5)] {
            let limit = Double(ms) / 1000
            let r = slowest(ms) { rig in
                rig.frontTime = 8
                rig.windows = { ($0 ?? 0) < limit - 0.5 ? .list([]) : .list([OpenRig.window(1, "a")]) }
            }
            check(r.seconds < most && r.rig.frontAt != nil, "open \(ms) ms, slow front: \(r.seconds) s")
            check(r.body["ok"] as? Bool == true && r.body["front"] as? Bool == false,
                  "open \(ms) ms, slow front, says that it is not in front: \(r.body)")
        }
        // Each window read hangs, also the one before the launch.
        for (ms, most) in [(10_000, 15.5), (20_000, 25.5)] {
            let r = slowest(ms) { rig in rig.runningPid = 501; rig.readTime = 60 }
            check(r.seconds < most && r.body["code"] as? String == "open_timeout", "open \(ms) ms, slow reads: \(r.seconds) s \(r.body)")
            check(r.rig.launched.count == 1, "open \(ms) ms: a slow read before the launch leaves time for the launch")
        }
        // A front step that is slow, but ends in time.
        let slow = OpenRig()
        slow.frontTime = 3
        let r = slow.open(app)
        check(r.body["front"] as? Bool == true && slow.fronts == 1, "open waits for a slow front step: \(r.body)")
        // The request waited in the queue, so the client has less time than the limit.
        let late = OpenRig()
        late.runningPid = 501
        late.readTime = 60
        let from = late.now
        _ = late.open(page.merging(["timeoutMs": 20_000]) { a, _ in a }, limit: 12)
        check(late.now - from < 10, "open answers before the client stops, also in a slow read: \(late.now - from) s")
        // The first read used all the time: nothing opens.
        let none = OpenRig()
        let e = none.open(page, limit: 0)
        check(e.body["code"] as? String == "open_timeout" && e.body["opened"] as? Bool == false && none.launched.isEmpty,
              "open with no time left opens nothing: \(e.body)")
        // An old page at a short limit: the last answer counts, also when the last read is late.
        let short = OpenRig()
        short.runningPid = 501
        short.readTime = 0.09
        let s = short.open(page.merging(["timeoutMs": 1000]) { a, _ in a })
        check(s.body["page"] as? String == "not_confirmed" && s.body["front"] as? Bool == true,
              "open keeps the last answer at its limit: \(s.body)")
        // For each time that the start of the session can take, and each limit of the client.
        for client in [1.0, 12, 30, 35] {
            for spent in stride(from: 0.0, through: 12, by: 0.5) where spent < client {
                let l = OpenRun.limits(now: spent, timeout: 20, endsAt: client)
                check(l.search >= spent && l.search < l.front && l.front < client && (client != 30 || l.front < 27),
                      "open limits, \(client) s client, \(spent) s used: \(l)")
            }
        }
        // The time for one message to an app.
        check(AXService.messageLimit(left: 9) == AXService.messagingTimeout && AXService.messageLimit(left: 0.5) == 0.5,
              "a message gets the time that is left")
        check(AXService.messageLimit(left: 0) == 0.05 && AXService.messageLimit(left: -3) == 0.05,
              "a message limit is never 0, because 0 is the default of macOS")
    }

    /// The user always keeps the front.
    private static func openUserChecks() {
        // Active when the call comes, for the full wait.
        var rig = OpenRig()
        let id = { () -> String in
            switch rig.store.begin(clientGone: { false }) {
            case .success(let opened): return opened.id
            case .failure: return ""
            }
        }()
        rig.tap?.onHuman(.key)
        var r = rig.open(app.merging(["inputSession": id]) { a, _ in a })
        check(r.status == 409 && r.body["code"] as? String == "yielded_to_human" && !rig.log.contains("launch"),
              "open: an active user, so nothing opens: \(r.body)")

        // Active after the launch: the app stays in the back.
        for (name, kind) in [("key", HumanInputClass.key)] {
            rig = OpenRig()
            rig.windows = { ($0 ?? 0) < 0.5 ? .list([]) : .list([OpenRig.window(1, "a")]) }
            rig.onPause = { [unowned rig] in if rig.now > 100.8, rig.now < 101.2 { rig.tap?.onHuman(kind) } }
            r = rig.open(app)
            check(r.status == 409 && r.body["code"] as? String == "yielded_to_human" && r.body["opened"] as? Bool == true
                  && (r.body["error"] as? String)?.contains("possibly") == true && !rig.log.contains("front"),
                  "open: a \(name) after the launch keeps the front: \(rig.log) \(r.body)")
        }
        // Immediately before the front.
        rig = OpenRig()
        rig.onFront = { [unowned rig] in rig.tap?.onHuman(.key) }
        r = rig.open(app)
        check(r.body["code"] as? String == "yielded_to_human" && !rig.log.contains("front"), "open: a key at the front step")
        // A password field, and a client that is gone.
        rig = OpenRig()
        rig.windows = { [unowned rig] _ in rig.secure = true; return .list([OpenRig.window(1, "a")]) }
        r = rig.open(app)
        check(r.body["code"] as? String == "secure_input" && !rig.log.contains("front"), "open: secure input stops the front")
        rig = OpenRig()
        rig.windows = { _ in .list([]) }
        var gone = false
        rig.onPause = { [unowned rig] in gone = rig.now > 101 }
        r = rig.open(app, gone: { gone })
        check(r.body["code"] as? String == "client_gone" && rig.now < 102, "open stops when the client is gone")
    }

    /// An app that does not answer is not an app with no window.
    private static func windowsReadChecks() {
        let ref = AXUIElementCreateApplication(900_001)
        func count(_ error: AXError, _ list: [AXUIElement]?, role: AXError = .success) -> Int? {
            if case .answer(let found) = WindowsRead.judge(error, list, role: role) { return found.count }
            return nil
        }
        check(count(.success, [ref]) == 1 && count(.success, []) == 0 && count(.success, nil) == 0, "windows: an answer")
        check(count(.noValue, nil) == 0 && count(.attributeUnsupported, nil) == 0, "windows: an app that has no window list")
        for error: AXError in [.cannotComplete, .failure, .invalidUIElement, .apiDisabled, .notImplemented] {
            check(count(error, nil) == nil, "windows: \(axErrorName(error)) is no empty list")
        }
        check(count(.success, [], role: .cannotComplete) == nil, "windows: an empty list from an app that gives no role")
        check(count(.success, [ref], role: .cannotComplete) == 1, "windows: a list is good also with no role")
        // Chromium turns on its accessibility only when a client reads the role of the app.
        for list in [[ref], []] {
            var asked: [String] = []
            let answer = WindowsRead.ask { name in
                asked.append(name)
                return (.success, name == kAXWindowsAttribute as String ? list as CFArray : "AXApplication" as CFString)
            }
            if case .answer(let found) = answer { check(found.count == list.count, "windows: the list, \(list.count)") } else {
                check(false, "windows: an answer, \(list.count)")
            }
            check(asked == [kAXRoleAttribute as String, kAXWindowsAttribute as String],
                  "windows: the role of the app comes first, \(list.count) windows: \(asked)")
        }
        let body = WindowsRead.refusal(.cannotComplete)
        check(body["code"] as? String == "app_no_answer" && body["windows"] == nil
              && (body["error"] as? String)?.contains("does not prove") == true, "windows: the text of the error")
        // No such process: the live read gives an error, with no app and no window.
        if case .answer = WindowsRead.of(AXUIElementCreateApplication(Int32.max - 1)) {
            check(false, "windows: a process that does not exist gives no list")
        } else { check(true, "windows: a process that does not exist gives no list") }
    }

    private static func confirmChecks() {
        for role in ["AXTextField", "AXComboBox"] {
            check(ConfirmCheck.warning(action: "AXConfirm", role: role, focused: false)?.contains("open") == true,
                  "AXConfirm on \(role) with no focus has a warning")
            for focused in [true, nil] as [Bool?] {
                check(ConfirmCheck.warning(action: "AXConfirm", role: role, focused: focused) == nil,
                      "AXConfirm on \(role), focused \(String(describing: focused))")
            }
            check(ConfirmCheck.warning(action: "AXPress", role: role, focused: false) == nil, "AXPress has no warning")
        }
        check(ConfirmCheck.warning(action: "AXConfirm", role: "AXButton", focused: false) == nil,
              "AXConfirm on a button has no warning")
    }
}
