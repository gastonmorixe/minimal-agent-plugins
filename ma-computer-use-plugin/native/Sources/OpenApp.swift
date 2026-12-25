import AppKit
import ApplicationServices
import Foundation

// `open`: start or show an app, open a page in it, and give the window.
//
// API: `NSWorkspace.openApplication(at:configuration:completionHandler:)` and
// `open(_:withApplicationAt:configuration:completionHandler:)`,
// https://developer.apple.com/documentation/appkit/nsworkspace/openconfiguration
// Both open in the background. Known limit: an app that runs with no window can
// take the front itself, https://github.com/code-yeongyu/oh-my-openagent/issues/12370

/// One `open` request with all its fields checked.
struct OpenRequest {
    let bundleId: String?
    let url: URL?
    let timeout: TimeInterval

    enum Parsed {
        case ok(OpenRequest)
        case bad(String)
    }

    static func parse(_ body: Body) -> Parsed {
        if let m = Router.targetTypeError(body) { return .bad(m) }
        var timeout = 10.0
        if body.any("timeoutMs") != nil {
            guard let ms = body.int("timeoutMs"), (1000...20_000).contains(ms) else {
                return .bad("open: timeoutMs must be an integer from 1000 to 20000")
            }
            timeout = Double(ms) / 1000
        }
        let bundleId = body.string("bundleId")
        if bundleId == "" { return .bad("open: bundleId must not be empty") }
        guard let raw = body.any("url") else {
            return bundleId == nil ? .bad("open requires bundleId or url")
                : .ok(OpenRequest(bundleId: bundleId, url: nil, timeout: timeout))
        }
        let text = raw as? String ?? ""
        let web = text.range(of: "^https?://[^/?#]", options: [.regularExpression, .caseInsensitive]) != nil
        let clean = !text.unicodeScalars.contains { $0.value <= 32 || $0.value == 127 || $0 == "\\" }
        if web, clean, let url = URL(string: text), url.host?.isEmpty == false {
            return .ok(OpenRequest(bundleId: bundleId, url: url, timeout: timeout))
        }
        let scheme = text.range(of: "^[A-Za-z][A-Za-z0-9+.-]*:", options: .regularExpression).map { " Not \(text[$0])" } ?? ""
        return .bad("open: url must start with http:// or https:// and have no spaces.\(web ? "" : scheme)")
    }
}

/// One window of the app, with the facts that select it.
struct OpenWindow {
    let ref: AXUIElement
    var title: String?
    var frame: CGRect?
    var focused = false
    var minimized = false
}

/// The windows of the app, or the error when it gave no answer.
enum OpenWindows {
    case list([OpenWindow])
    case noAnswer(AXError)
}

/// The parts of `open` that touch the Mac. The self-test uses fakes.
struct OpenEffects {
    struct App {
        let url: URL
        let bundleId: String
        let name: String
    }
    enum Found {
        case app(App)
        case missing
        case cannotOpenPage
    }
    enum LaunchReply {
        case running(pid_t)
        case failed(String)
    }

    /// As `InputEffects.windowServer`.
    var windowServer: () -> InputEffects.Reply?
    var accessibility: () -> InputEffects.Reply?
    var gate: () -> [String: Any]?
    var disabled: () -> String?
    var find: (OpenRequest) -> Found
    /// Each process of the app: two copies can run.
    var running: (_ bundleId: String) -> [pid_t]
    var launch: (App, URL?, @escaping (LaunchReply) -> Void) -> Void
    /// `until` is on `clock`. A read that does not end by then gives `noAnswer`, never a part of the list.
    var windows: (pid_t, _ until: TimeInterval) -> OpenWindows
    var windowId: (pid_t, OpenWindow) -> UInt32?
    var activate: (OpenWindow, _ until: TimeInterval, @escaping InputEffects.Checkpoint) -> AXService.ActivateOutcome
    var handle: (AXUIElement) -> String
    var clock: () -> TimeInterval
    var pause: (TimeInterval) -> Void
    /// As `InputEffects.cursor`.
    var cursor: (CursorEvent) -> Void
}

extension Router {
    static func handleOpen(_ body: Body, clientGone: @escaping () -> Bool, endsAt: TimeInterval,
                           store: InputSessionStore, effects: OpenEffects) -> Reply {
        if let refused = effects.windowServer() { return refused }
        if let refused = effects.accessibility() { return refused }
        if let blocked = effects.gate() { return (429, blocked) }
        let request: OpenRequest
        switch OpenRequest.parse(body) {
        case .bad(let message): return (400, ["error": message])
        case .ok(let parsed): request = parsed
        }
        let app: OpenEffects.App
        switch effects.find(request) {
        case .missing: return (409, ["ok": false, "code": "app_not_found", "error": "no app found for this request"])
        case .cannotOpenPage:
            return (409, ["ok": false, "code": "app_cannot_open_url", "error": "this app does not open web pages"])
        case .app(let found): app = found
        }
        let result = store.input(id: body.string("inputSession"), needsSameFocus: false, endsAt: endsAt,
                                 clientGone: clientGone) { call -> Reply in
            var run = OpenRun(request: request, app: app, call: call, gone: clientGone, fx: effects,
                              startedAt: effects.clock(), endsAt: endsAt)
            let reply = run.run()
            effects.cursor(call.stopped.map { .stopped($0) } ?? .end)
            guard let stop = call.stopped else { return reply }
            let stopped = stopReply(stop, completed: 0)
            var json = (stopped.json as? [String: Any] ?? [:]).merging(run.facts) { a, _ in a }
            if run.sent {
                json["error"] = "\(stop.message). The app or the page possibly opened. Read the screen before you open it again"
            }
            return (stopped.status, json)
        }
        switch result {
        case .success(let reply): return reply
        case .failure(let stop):
            tellStop(stop, effects.cursor)
            return stopReply(stop)
        }
    }
}

/// The answer of macOS, which comes on another queue.
private final class LaunchBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: OpenEffects.LaunchReply?
    var value: OpenEffects.LaunchReply? { lock.withLock { stored } }
    func set(_ v: OpenEffects.LaunchReply) { lock.withLock { stored = v } }
}

/// One `open` in its input session. It opens in the background, and moves the
/// window to the front only after a checkpoint, so the user keeps the front.
struct OpenRun {
    let request: OpenRequest
    let app: OpenEffects.App
    let call: InputCall
    let gone: () -> Bool
    let fx: OpenEffects
    let startedAt: TimeInterval
    let endsAt: TimeInterval
    var pid: pid_t?
    var started = false
    var sent = false

    var facts: [String: Any] {
        var out: [String: Any] = ["opened": sent, "waitedMs": Int(((fx.clock() - startedAt) * 1000).rounded())]
        if let pid { out["pid"] = Int(pid); out["started"] = started }
        return out
    }

    /// When the search for the window ends, and when the front step ends. The front
    /// step gets 1 s more, so it also has time when the window comes at the end.
    /// The client gets the answer some seconds before `endsAt`. Pure.
    static func limits(now: TimeInterval, timeout: TimeInterval, endsAt: TimeInterval) -> (search: TimeInterval, front: TimeInterval) {
        let search = min(now + timeout, endsAt - min(5, max(0, endsAt - now) * 0.25))
        return (search, min(search + 1, (search + endsAt) / 2))
    }

    /// False for a title that a window can have before its page loads. Known
    /// limit: it knows only the English name.
    static func isPageTitle(_ title: String?) -> Bool {
        let text = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !text.isEmpty && text.caseInsensitiveCompare("Untitled") != .orderedSame
    }

    /// The best window, and if it shows a new page. `before` is nil when there is
    /// nothing to compare. A new page is in a new window, or in the window with the
    /// focus. The title of another window can change for a different reason, for
    /// example an unread count. Pure.
    static func pick(_ list: [OpenWindow], before: [OpenWindow]?, page: Bool) -> (window: OpenWindow, changed: Bool)? {
        func moved(_ w: OpenWindow) -> Bool {
            guard page, let before else { return false }
            guard let old = before.first(where: { CFEqual($0.ref, w.ref) }) else { return true }
            // A title that was not read proves nothing.
            return w.focused && old.title != nil && w.title != nil && old.title != w.title
        }
        func score(_ w: OpenWindow) -> Int {
            (moved(w) ? 4 : 0) + (w.minimized ? 0 : 2) + (w.focused ? 1 : 0)
        }
        var best: OpenWindow?
        for w in list {
            guard let f = w.frame, TargetsService.bigEnough(f) else { continue }
            if best.map({ score(w) > score($0) }) ?? true { best = w }
        }
        return best.map { ($0, !page || (moved($0) && isPageTitle($0.title))) }
    }

    private func stops() -> Bool { (call.humanActive || gone()) && call.checkpoint() != nil }

    private func failure(_ code: String, _ text: String) -> InputEffects.Reply {
        (409, facts.merging(["ok": false, "code": code, "error": text]) { _, b in b })
    }

    private func timeout(_ what: String) -> InputEffects.Reply {
        failure("open_timeout", "open stopped after its limit of \(Int(request.timeout * 1000)) ms: \(what)")
    }

    mutating func run() -> InputEffects.Reply {
        let stopped: InputEffects.Reply = (409, ["error": "input stopped"])
        if let message = fx.disabled() { return (429, ["error": message]) }
        if call.checkpoint() != nil { return stopped }
        // "Computer use on", as for the other inputs. It has no point.
        call.unlessHumanActive { fx.cursor(.begin(.working, at: nil)) }
        let (end, frontEnd) = Self.limits(now: startedAt, timeout: request.timeout, endsAt: endsAt)
        let page = request.url != nil
        let running = fx.running(app.bundleId)
        pid = running.first
        started = pid == nil
        var before: [OpenWindow]? = []
        if let pid {
            // A slow app must leave time for the launch.
            let readEnd = min(startedAt + 2, (startedAt + end) / 2)
            if case .list(let list) = fx.windows(pid, readEnd) { before = list } else { before = nil }
        }
        if page || Self.pick(before ?? [], before: [], page: false) == nil {
            if fx.clock() >= end { return timeout("no time was left to open it") }
            // The read of the windows can take seconds, so read the switch again.
            if let message = fx.disabled() { return (429, facts.merging(["error": message]) { _, b in b }) }
            if call.checkpoint() != nil { return stopped }
            let box = LaunchBox()
            sent = true
            fx.launch(app, request.url) { box.set($0) }
            while box.value == nil {
                if stops() { return stopped }
                if fx.clock() >= end { return timeout("macOS did not answer the request to open") }
                fx.pause(0.05)
            }
            switch box.value {
            case .running(let p)?:
                // The windows of one copy tell nothing about the windows of a different one.
                if let pid, pid != p { before = nil }
                pid = p
                started = !running.contains(p)
            case .failed(let text)?:
                sent = false
                return failure("open_failed", "macOS could not open it: \(text)")
            case nil: break
            }
        }
        guard let pid else { return timeout("the process of the app is not known") }
        let changeEnd = fx.clock() + 2
        var idEnd: TimeInterval?
        var fronts = 0
        // The last answer stays, because the last read can end at the limit.
        var best: (window: OpenWindow, changed: Bool)?
        while true {
            if stops() { return stopped }
            var what = "the app has no window"
            switch fx.windows(pid, end) {
            case .list(let list): best = Self.pick(list, before: before, page: page)
            case .noAnswer: what = "the app did not answer"
            }
            let now = fx.clock()
            var lost = false
            if let best, best.changed || now >= changeEnd || now >= end {
                let id = fx.windowId(pid, best.window)
                let idLimit = idEnd ?? now + 1
                idEnd = idLimit
                if id != nil || now >= idLimit || now >= end {
                    if let message = fx.disabled() { return (429, facts.merging(["error": message]) { _, b in b }) }
                    let outcome = fx.activate(best.window, frontEnd, call.checkpoint)
                    if call.stopped != nil { return stopped }
                    fronts += 1
                    if outcome == .staleElement {
                        // The window is gone, so do not give it. A new read can find the next one.
                        if fronts >= 3 || fx.clock() >= end {
                            return failure("window_gone", "the window closed, or the app stopped answering. Read the screen before you open it again")
                        }
                        lost = true
                    } else if outcome == .ok || fronts >= 3 || fx.clock() >= end {
                        return success(best.window, best.changed, id, outcome)
                    }
                }
            } else if best == nil, now >= end { return timeout(what) }
            if lost { best = nil }
            fx.pause(0.05)
        }
    }

    private func success(_ w: OpenWindow, _ changed: Bool, _ id: UInt32?, _ outcome: AXService.ActivateOutcome) -> InputEffects.Reply {
        var json = facts
        json["opened"] = nil
        json["ok"] = true
        json["bundleId"] = app.bundleId
        json["app"] = app.name
        json["front"] = outcome == .ok
        json["el"] = fx.handle(w.ref)
        json["title"] = w.title ?? NSNull()
        if let f = w.frame { json["bbox"] = Geometry.bboxJSON(f) }
        if let id { json["windowId"] = Int(id) }
        // A new app can show the windows of its last session: nothing proves the page.
        if request.url != nil { json["page"] = changed && !started ? "new" : "not_confirmed" }
        var notes: [String] = []
        if !changed { notes.append("no title of a new page was seen, so the window possibly shows the old page: read it") }
        if outcome != .ok { notes.append("the window is not in front: use activate before a click") }
        if id == nil { notes.append("no windowId was found: use pid") }
        if !notes.isEmpty { json["warning"] = notes.joined(separator: ". ") }
        return (200, json)
    }
}

extension OpenEffects {
    static let live = OpenEffects(
        windowServer: { WindowServer.refusal(absent: WindowServer.isAbsent()) },
        accessibility: { Router.accessibilityError() },
        gate: { Safety.shared.gate(route: "open") },
        disabled: { Safety.shared.disabled ? Safety.shared.disabledMessage() : nil },
        find: { request in
            let ws = NSWorkspace.shared
            let at = request.bundleId.map { ws.urlForApplication(withBundleIdentifier: $0) }
                ?? request.url.flatMap { ws.urlForApplication(toOpen: $0) }
            guard let at, let bundle = Bundle(url: at), let id = bundle.bundleIdentifier else { return .missing }
            if let url = request.url, request.bundleId != nil,
               !ws.urlsForApplications(toOpen: url).contains(where: { Bundle(url: $0)?.bundleIdentifier == id }) {
                return .cannotOpenPage
            }
            return .app(App(url: at, bundleId: id, name: at.deletingPathExtension().lastPathComponent))
        },
        running: { id in
            onMainSync { NSWorkspace.shared.runningApplications.filter { $0.bundleIdentifier == id }.map(\.processIdentifier) }
        },
        launch: { app, url, reply in
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.promptsUserIfNeeded = false
            let done: @Sendable (NSRunningApplication?, (any Error)?) -> Void = { running, error in
                if let running { reply(.running(running.processIdentifier)) } else {
                    // Not the full error: it can hold the URL.
                    let e = error as NSError?
                    reply(.failed("\(e?.domain ?? "unknown error") \(e?.code ?? 0)"))
                }
            }
            if let url {
                NSWorkspace.shared.open([url], withApplicationAt: app.url, configuration: config, completionHandler: done)
            } else {
                NSWorkspace.shared.openApplication(at: app.url, configuration: config, completionHandler: done)
            }
        },
        windows: { pid, until in
            func left() -> TimeInterval { until - HumanActivityMonitor.uptime() }
            /// One message, with the time that is left. None after the limit.
            func ask<T>(_ el: AXUIElement, _ read: (AXUIElement) -> T?) -> T? {
                let time = left()
                guard time > 0 else { return nil }
                AXUIElementSetMessagingTimeout(el, AXService.messageLimit(left: time))
                return read(el)
            }
            guard left() > 0 else { return .noAnswer(.cannotComplete) }
            let el = AXUIElementCreateApplication(pid)
            let read = WindowsRead.of(el) { AXUIElementSetMessagingTimeout(el, AXService.messageLimit(left: left())) }
            guard case .answer(let list) = read else {
                if case .noAnswer(let error) = read { return .noAnswer(error) }
                return .noAnswer(.failure)
            }
            let focused: AXUIElement? = ask(el) { $0.value(kAXFocusedWindowAttribute as String) }
            var windows: [OpenWindow] = []
            for w in list {
                defer { AXService.untimed(w) }
                let title = ask(w) { $0.title }
                let position = ask(w) { $0.position }
                let size = ask(w) { $0.size }
                let minimized: Bool? = ask(w) { $0.value(kAXMinimizedAttribute as String) }
                var frame: CGRect?
                if let position, let size { frame = CGRect(origin: position, size: size) }
                windows.append(OpenWindow(ref: w, title: title, frame: frame,
                                          focused: focused.map { CFEqual($0, w) } ?? false, minimized: minimized ?? false))
            }
            // A part of the list would look like a change.
            return left() > 0 ? .list(windows) : .noAnswer(.cannotComplete)
        },
        windowId: { pid, w in
            guard let frame = w.frame else { return nil }
            let keys = TargetsService.cgWindows(onScreenOnly: false).filter { $0.pid == pid && $0.layer == 0 }
                .map { Geometry.WindowKey(id: $0.id, pid: $0.pid, frame: $0.bounds, title: $0.name) }
            let ids = Geometry.matchWindowIds(pid: pid, frame: frame, title: w.title, in: keys)
            return ids.count == 1 ? ids[0] : nil
        },
        activate: { w, until, checkpoint in
            var resolved = AXService.InputTarget()
            return AXService.activate(pid: nil, bundleId: nil, windowId: nil, windowEl: Registry.shared.put(w.ref),
                                      budget: until - HumanActivityMonitor.uptime(), resolved: &resolved, checkpoint: checkpoint)
        },
        handle: { Registry.shared.put($0) },
        clock: HumanActivityMonitor.uptime,
        pause: { usleep(useconds_t($0 * 1_000_000)) },
        cursor: { InputEffects.live.cursor($0) })
}
