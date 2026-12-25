import ApplicationServices
import AppKit
import Foundation

/// Accessibility inspection + interaction. The AX-first surface: snapshot the
/// tree, find elements, read/write values, perform AX actions. Everything keys
/// off the shared Registry for stable handles.
enum AXService {
    /// Default per-element messaging timeout so a wedged target can't hang us.
    static let messagingTimeout: Float = 2.0

    /// The total time for one activate call, window lookup included. One AX
    /// read can end `messagingTimeout` late, so keep this far below the client
    /// limit (30 s, lib/client.ts): no input after the client stopped.
    static let activateBudget: TimeInterval = 8

    /// More than the depth limit of `find` (40), so each element that a read
    /// gives can reach its window.
    static let maxAncestorHops = 100

    // MARK: - App / window enumeration

    static func apps() -> [[String: Any]] {
        onMainSync {
            let running = NSWorkspace.shared.runningApplications
            let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
            var out: [[String: Any]] = []
            for app in running where app.activationPolicy == .regular {
                out.append([
                    "pid": Int(app.processIdentifier),
                    "bundleId": app.bundleIdentifier ?? NSNull(),
                    "name": app.localizedName ?? NSNull(),
                    "frontmost": app.processIdentifier == front,
                ])
            }
            return out
        }
    }

    /// The result of an activate call. `ok` means the target app is frontmost.
    /// `notFound` means the target could not be resolved. `notFrontmost` means
    /// the app was resolved and asked to activate, but is still not frontmost
    /// after the poll window, so input would land in the wrong app.
    enum ActivateOutcome: String {
        case ok
        case notFound
        case notFrontmost
        case ambiguousWindow
        case windowNotFound
        case windowNotFocused
        case staleElement
        case stopped  // the checkpoint gave a stop, for example an active user
    }

    /// The result of matching a windowId against the AX window list.
    enum WindowMatchResult {
        case index(Int)          // the AX window at this index
        case ambiguous(Int)      // several candidates, or shared CG bounds
        case none                // no AX window matches
    }

    /// Pure window matcher. `cgBounds`/`cgTitle` name the target CG window.
    /// `cgWindows` are the CG windows of that pid at layer 0, with the target.
    /// When several share `cgBounds` (another Space, a sheet), one AX frame
    /// match is not proof: the AX list can hold only the other window. Then
    /// bounds + title must name exactly one CG window and one AX window.
    /// `axFrames`/`axTitles` are the app's AX windows. Returns the matched AX
    /// index, `.ambiguous`, or `.none`.
    static func matchWindow(cgBounds: CGRect, cgTitle: String?,
                            cgWindows: [(bounds: CGRect, title: String?)],
                            axFrames: [CGRect?], axTitles: [String?]) -> WindowMatchResult {
        let hasTitle = cgTitle.map { !$0.isEmpty } ?? false
        let cgSharing = cgWindows.filter { Geometry.framesMatch($0.bounds, cgBounds) }
        var candidates = axFrames.indices.filter { i in
            guard let f = axFrames[i] else { return false }
            return Geometry.framesMatch(f, cgBounds)
        }
        if cgSharing.count > 1 {
            let cgSame = cgSharing.filter { $0.title == cgTitle }
            let axSame = candidates.filter { axTitles[$0] == cgTitle }
            guard hasTitle, cgSame.count == 1, axSame.count == 1 else { return .ambiguous(cgSharing.count) }
            return .index(axSame[0])
        }
        if hasTitle, candidates.count > 1 {
            let byTitle = candidates.filter { axTitles[$0] == cgTitle }
            if !byTitle.isEmpty { candidates = byTitle }
        }
        if candidates.count == 1 { return .index(candidates[0]) }
        if candidates.count > 1 { return .ambiguous(candidates.count) }
        return .none
    }

    /// The AX window a windowId or el target names, plus the owning pid.
    enum WindowTarget {
        case window(AXUIElement)   // exactly one AX window matched
        case none                  // no target, or el in the menu bar or the app itself
        case ambiguous(Int)        // several AX windows matched
        case windowNotFound        // the window or el exists, but AX gives no window for it
        case unresolved            // windowId not in the CG list, or its app stopped
        case staleElement          // el stale or unknown
    }

    /// What the role of one element says about the walk to its window.
    enum AncestorStep {
        case window     // this is the window
        case appLevel   // the menu bar or the app: there is no window
        case up         // read the parent
        case failed     // the role cannot be read
    }

    static func ancestorStep(role: String?) -> AncestorStep {
        switch role {
        case nil: return .failed
        case "AXWindow": return .window
        case "AXMenuBar", "AXApplication": return .appLevel
        default: return .up
        }
    }

    /// The window of an element. `.none` only when the walk really reaches the
    /// menu bar or the app. A failed read, the hop limit or the deadline gives
    /// `.windowNotFound`, so input never goes to an unknown window. An element
    /// that is itself a window returns itself.
    static func ancestorWindow(of el: AXUIElement, deadline: DispatchTime) -> WindowTarget {
        // In a sheet this can be the sheet, so take it only when it is a window.
        if let w: AXUIElement = timed(el, by: deadline).value(kAXWindowAttribute as String),
           timed(w, by: deadline).role == "AXWindow" {
            return .window(w)
        }
        var cur = el
        for _ in 0..<maxAncestorHops {
            guard DispatchTime.now() < deadline else { break }
            switch ancestorStep(role: timed(cur, by: deadline).role) {
            case .window: return .window(cur)
            case .appLevel: return .none
            case .failed: return .windowNotFound
            case .up:
                guard let p = timed(cur, by: deadline).parent else { return .windowNotFound }
                cur = p
            }
        }
        return .windowNotFound
    }

    /// Resolve a windowId or el target to the AX window it names and the owning
    /// pid. An ambiguous match is reported, not guessed, so callers error
    /// instead of picking the first window.
    static func windowTarget(windowId: UInt32?, windowEl: String?,
                             deadline: DispatchTime = .now() + activateBudget) -> (target: WindowTarget, pid: pid_t?) {
        if let windowId {
            let cgAll = TargetsService.cgWindows(onScreenOnly: false)
            guard let cg = cgAll.first(where: { $0.id == windowId }) else { return (.unresolved, nil) }
            guard let (appEl, app) = appElement(pid: cg.pid, bundleId: nil) else {
                // AppKit does not know each process that has a window. Only a
                // process that stopped proves that the window is gone.
                let stopped = kill(cg.pid, 0) != 0 && errno == ESRCH
                return stopped ? (.unresolved, nil) : (.windowNotFound, cg.pid)
            }
            let wins = appEl.windows
            var frames: [CGRect?] = []
            var titles: [String?] = []
            for w in wins {
                guard DispatchTime.now() < deadline else { return (.windowNotFound, cg.pid) }
                frames.append(timed(w).frame)
                titles.append(w.title)
            }
            // CG windows of this app at layer 0, to detect shared bounds. The
            // target itself always stays: a panel has a different layer.
            let cgWindows = cgAll
                .filter { $0.pid == cg.pid && ($0.layer == 0 || $0.id == windowId) }
                .map { (bounds: $0.bounds, title: $0.name) }
            switch matchWindow(cgBounds: cg.bounds, cgTitle: cg.name, cgWindows: cgWindows,
                               axFrames: frames, axTitles: titles) {
            case .index(let i): return (.window(wins[i]), app.processIdentifier)
            case .ambiguous(let n): return (.ambiguous(n), app.processIdentifier)
            case .none: return (.windowNotFound, cg.pid)
            }
        }
        if let windowEl {
            guard let el = Registry.shared.get(windowEl) else { return (.staleElement, nil) }
            // This ref stays in the registry. Because we never mutate the global
            // timeout on `AXUIElementCreateSystemWide()`, passing 0 restores
            // macOS's built-in 6-second default for any later `perform`.
            defer { AXUIElementSetMessagingTimeout(el, 0) }
            guard timed(el, by: deadline).isAlive(), let p = el.pid else { return (.staleElement, nil) }
            let found = ancestorWindow(of: el, deadline: deadline)
            // The caller reads the window next, with the usual limit.
            if case .window(let w) = found { _ = timed(w) }
            return (found, p)
        }
        return (.none, nil)
    }

    /// The focused window of an app, compared with the target window.
    enum FocusedWindow {
        case unreadable
        case target
        case sheetOfTarget
        case other
    }

    /// Pure focus rule. `mainIsTarget` is nil when the main window cannot be
    /// read: fail closed. A readable focused window decides, because it gets
    /// the keys: a panel that cannot become main passes when it has the focus,
    /// and a main window with the focus in another panel does not.
    static func windowHasFocus(mainIsTarget: Bool?, focused: FocusedWindow) -> Bool {
        guard let mainIsTarget else { return false }
        switch focused {
        case .target, .sheetOfTarget: return true
        case .other: return false
        case .unreadable: return mainIsTarget
        }
    }

    /// True when input to the app goes to the target window. Identity is
    /// compared with CFEqual, not by frame, so two windows with the same
    /// bounds do not pass.
    static func isFocusedWindow(_ pid: pid_t, _ target: AXUIElement, deadline: DispatchTime) -> Bool {
        let appEl = AXUIElementCreateApplication(pid)
        let main: AXUIElement? = timed(appEl, by: deadline).value(kAXMainWindowAttribute as String)
        var focused = FocusedWindow.unreadable
        if let f: AXUIElement = timed(appEl, by: deadline).value(kAXFocusedWindowAttribute as String) {
            if CFEqual(f, target) {
                focused = .target
            } else if timed(f, by: deadline).role == "AXSheet", let p = timed(f, by: deadline).parent, CFEqual(p, target) {
                focused = .sheetOfTarget
            } else {
                focused = .other
            }
        }
        return windowHasFocus(mainIsTarget: main.map { CFEqual($0, target) }, focused: focused)
    }

    /// Unminimize a window, make it the app's main window, and raise it. Each
    /// step is IPC into the target app: call it off the main thread. False when
    /// `checkpoint` gave a stop: it then writes nothing more.
    static func raiseWindow(_ w: AXUIElement, deadline: DispatchTime, checkpoint: () -> InputStop?) -> Bool {
        for (attr, value) in [(kAXMinimizedAttribute as String, kCFBooleanFalse!),
                              (kAXMainAttribute as String, kCFBooleanTrue!)] {
            guard DispatchTime.now() < deadline else { return true }
            guard timed(w, by: deadline).isSettable(attr) else { continue }
            timed(w, by: deadline)
            guard checkpoint() == nil else { return false }
            w.set(attr, value)
        }
        guard DispatchTime.now() < deadline else { return true }
        timed(w, by: deadline)
        guard checkpoint() == nil else { return false }
        _ = w.perform("AXRaise")
        return true
    }

    static func isFrontmost(_ pid: pid_t) -> Bool {
        onMainSync { NSWorkspace.shared.frontmostApplication?.processIdentifier == pid }
    }

    /// The app and the window that `activate` found. The input routes check
    /// them again immediately before the input.
    struct InputTarget {
        var pid: pid_t?
        var window: AXUIElement?  // nil: the target names no window
    }

    /// One element on the way up from the element at a point.
    struct PointNode {
        var role: String?   // nil: the role cannot be read
        var isTarget: Bool  // this is the target window, or AX names it as the window
        var samePid: Bool   // the element is in the target app
    }

    /// Pure rule for a press: true when the way up reaches the target window
    /// (its sheets are below it), or ends at the target app through a menu.
    /// Another window, a failed read or a way that stops early gives false.
    static func pointIsInWindow<S: Sequence>(_ path: S) -> Bool where S.Element == PointNode {
        var inMenu = false
        for node in path {
            if node.isTarget { return true }
            switch node.role {
            case nil, "AXWindow": return false
            case "AXApplication": return inMenu && node.samePid
            case "AXMenu", "AXMenuBar": inMenu = true
            default: break
            }
        }
        return false
    }

    /// Pure rule for a press when the target names only an app: the hit
    /// element, or the app at the top of its parents, is the target app.
    static func pointIsInApp<S: Sequence>(_ path: S) -> Bool where S.Element == PointNode {
        for (i, node) in path.enumerated() {
            if i == 0, node.samePid { return true }
            switch node.role {
            case nil: return false
            case "AXApplication": return node.samePid
            default: break
            }
        }
        return false
    }

    /// Hit-test `p` and apply `pointIsInWindow`, or `pointIsInApp` when there
    /// is no window. The reads stop when the rule has its answer. False after `limit`.
    static func pointIsInTarget(_ p: CGPoint, window: AXUIElement?, pid: pid_t?, limit: TimeInterval) -> Bool {
        let deadline = DispatchTime.now() + limit
        return bounded(limit) { pointIsInTarget(p, window: window, pid: pid, deadline: deadline) } ?? false
    }

    private static func pointIsInTarget(_ p: CGPoint, window: AXUIElement?, pid: pid_t?, deadline: DispatchTime) -> Bool {
        guard let hit = hitTest(p, reads: .live).element else { return false }
        var next: AXUIElement? = hit
        var hops = 0
        let path = AnyIterator<PointNode> {
            guard let cur = next, hops < maxAncestorHops, DispatchTime.now() < deadline else { return nil }
            hops += 1
            let role = timed(cur).role
            var isTarget = false
            if let window {
                isTarget = CFEqual(cur, window)
                if hops == 1, !isTarget, let w: AXUIElement = cur.value(kAXWindowAttribute as String) {
                    isTarget = CFEqual(w, window)
                }
            }
            next = isTarget ? nil : cur.parent
            return PointNode(role: role, isTarget: isTarget, samePid: pid != nil && cur.pid == pid)
        }
        return window == nil ? pointIsInApp(path) : pointIsInWindow(path)
    }

    /// The frame of the target window, for a `path`. With no window in `target`, it
    /// takes the focused window of the app, or its main window, and keeps it there.
    static func frame(ofTarget target: inout InputTarget) -> CGRect? {
        if target.window == nil, let pid = target.pid {
            let app = timed(AXUIElementCreateApplication(pid))
            target.window = app.value(kAXFocusedWindowAttribute as String) ?? app.value(kAXMainWindowAttribute as String)
        }
        return target.window.flatMap { reading($0) { $0.frame } }
    }

    /// The element at the point of a press, read before the press. The verdict is
    /// nil when it cannot be read, or not in `limit`. The pid is only for a password
    /// field.
    static func clickedField(at p: CGPoint, limit: TimeInterval) -> (verdict: SecureField.Verdict?, pid: pid_t?) {
        bounded(limit) { clickedField(at: p) } ?? (nil, nil)
    }

    private static func clickedField(at p: CGPoint) -> (verdict: SecureField.Verdict?, pid: pid_t?) {
        guard let hit = hitTest(p, reads: .live).element else { return (nil, nil) }
        let verdict = reading(hit) { $0.secureKind().verdict }
        guard SecureField.clickedFieldError(verdict) != nil else { return (verdict, nil) }
        return (verdict, clickedApp(hit.pid) { pid in
            onMainSync { NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular }
        })
    }

    /// The pid to compare with the front app. Web content can have the pid of a
    /// helper process, which is never the front app: that pid is not known. Pure.
    static func clickedApp(_ pid: pid_t?, isRegular: (pid_t) -> Bool) -> pid_t? {
        pid.flatMap { isRegular($0) ? $0 : nil }
    }

    /// Where the keyboard focus of the Mac is, compared with the target app.
    enum KeyFocus {
        case target
        case other
        case unreadable
    }

    /// Pure rule for keys: the element with the keyboard focus must be in the
    /// target app. Web content can have the pid of a helper process, so a
    /// different pid also passes when the target app names the same element as
    /// its focus. `sameElement` is nil when the app gives no focused element.
    static func keyFocus(focusedPid: pid_t?, targetPid: pid_t?, sameElement: Bool?) -> KeyFocus {
        guard let focusedPid, let targetPid else { return .unreadable }
        if focusedPid == targetPid { return .target }
        guard let sameElement else { return .unreadable }
        return sameElement ? .target : .other
    }

    /// Read the system-wide focused element one time and apply `keyFocus`. The
    /// focus of the app is read only when the pid is different.
    static func keyFocus(targetPid: pid_t?) -> KeyFocus {
        let attr = kAXFocusedUIElementAttribute as String
        guard let targetPid,
              let focused: AXUIElement = AXUIElementCreateSystemWide().value(attr) else { return .unreadable }
        let focusedPid = timed(focused).pid
        var same: Bool?
        if focusedPid != targetPid {
            let own: AXUIElement? = timed(AXUIElementCreateApplication(targetPid)).value(attr)
            same = own.map { CFEqual($0, focused) }
        }
        return keyFocus(focusedPid: focusedPid, targetPid: targetPid, sameElement: same)
    }

    /// Read the element with the keyboard focus, for `SecureField.keyboardGate`.
    /// - read: the system-wide read. The self-test gives its own.
    static func focusedAnswer(read: () -> (AXError, CFTypeRef?) = {
        AXUIElementCreateSystemWide().rawRead(kAXFocusedUIElementAttribute as String)
    }) -> SecureField.FocusAnswer {
        let (err, ref) = read()
        return focusAnswer(err, ref) { timed($0).secureKind() }
    }

    /// The timeout of the direct focus read. It comes after a system-wide read
    /// that failed, so it is shorter than `messagingTimeout`.
    static let frontFocusTimeout: Float = 0.5

    /// The PID of the front app, for `SecureField.FocusReader`. AppKit updates
    /// the running apps only when the main run loop runs in a common mode
    /// (NSRunningApplication.h:54-56, 182). A process with no main run loop keeps
    /// an old front app: https://github.com/dimusic/active-win-pos-rs/issues/49
    /// The daemon runs its main loop in `app.run()` (main.swift), and the input
    /// routes run on the work queue. `onMainSync` thus reads the value on the
    /// main thread, between two turns of that loop. Known limit: AppKit can get
    /// the change of the front app a short time after it occurs.
    static func frontPid() -> pid_t? {
        onMainSync { NSWorkspace.shared.frontmostApplication?.processIdentifier }
    }

    /// Ask one app for its focused element, for `SecureField.FocusReader`.
    static func focusedAnswer(ofApp pid: pid_t) -> SecureField.FocusAnswer {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, frontFocusTimeout)
        let (err, ref) = app.rawRead(kAXFocusedUIElementAttribute as String)
        untimed(app)
        return focusAnswer(err, ref) { reading($0) { $0.secureKind() } }
    }

    /// The answer of one focus read. Only `noValue`, or a success with no value,
    /// says that there is no focused element. Each other error is a failed read.
    static func focusAnswer(_ err: AXError, _ ref: CFTypeRef?,
                            kind: (AXUIElement) -> SecureField.Kind) -> SecureField.FocusAnswer {
        switch err {
        case .noValue: return .none
        case .success:
            guard let ref, CFGetTypeID(ref) != CFNullGetTypeID() else { return .none }
            guard CFGetTypeID(ref) == AXUIElementGetTypeID() else { return .failed(.failure) }
            return .element(kind(ref as! AXUIElement))
        default: return .failed(err)
        }
    }

    /// Bring an app (and optionally one of its windows) to the foreground so
    /// subsequent keyboard input lands in it. Under macOS 14+ cooperative
    /// activation from an `.accessory` helper, `NSRunningApplication.activate`
    /// can fail to take focus, so we verify `frontmostApplication` and fall
    /// back to setting `kAXFrontmostAttribute` on the app element. The poll
    /// window gives a slow activation time to take focus before reporting
    /// `notFrontmost`, so a slow but real activation is not mistaken for
    /// "app not found".
    /// `resolved` gets the app and the window when the outcome is `ok`.
    /// `checkpoint` runs immediately before each write. After a stop, `activate`
    /// writes nothing more and gives `stopped`.
    /// `budget` is the time for the full call, `activateBudget` maximum.
    static func activate(pid: pid_t?, bundleId: String?, windowId: UInt32?,
                         windowEl: String?, budget: TimeInterval = activateBudget,
                         resolved: inout InputTarget,
                         checkpoint: @escaping () -> InputStop?) -> ActivateOutcome {
        let deadline = DispatchTime.now() + max(0, min(budget, activateBudget))
        // Resolve the target app and, when a window is named, that window.
        var appPid: pid_t?
        var targetWindow: AXUIElement?
        // The ref can be in the registry. Passing 0 restores macOS's built-in
        // 6-second default because the global system-wide timeout is never mutated.
        defer { if let targetWindow { AXUIElementSetMessagingTimeout(targetWindow, 0) } }
        if windowId != nil || windowEl != nil {
            let (target, pid) = windowTarget(windowId: windowId, windowEl: windowEl, deadline: deadline)
            switch target {
            case .window(let w):
                targetWindow = timed(w); appPid = pid
            case .ambiguous: return .ambiguousWindow
            case .windowNotFound: return .windowNotFound
            case .unresolved: return .notFound
            case .staleElement: return .staleElement
            case .none: appPid = pid  // el in the menu bar or the app itself: activate app only
            }
            // Too late: do not take the focus for a call that fails.
            guard DispatchTime.now() < deadline else { return .windowNotFocused }
        }
        if appPid == nil {
            let app = onMainSync { () -> NSRunningApplication? in
                if let pid { return NSRunningApplication(processIdentifier: pid) }
                if let bundleId {
                    return NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == bundleId }
                }
                return nil
            }
            guard let app else { return .notFound }
            appPid = app.processIdentifier
        }
        guard let finalPid = appPid else { return .notFound }
        resolved = InputTarget(pid: finalPid, window: targetWindow)

        // Cooperative activation on the main thread.
        let activated = onMainSync { () -> Bool in
            guard let app = NSRunningApplication(processIdentifier: finalPid) else { return true }
            guard checkpoint() == nil else { return false }
            app.activate(options: [.activateAllWindows])
            return true
        }
        guard activated else { return .stopped }
        // If cooperative activation did not take focus, ask AX to make the app
        // frontmost. AX messaging is synchronous IPC into the target app, so
        // keep it off the main thread; the focus update then processes while we
        // poll below instead of being blocked behind this call.
        if !isFrontmost(finalPid) {
            let el = AXUIElementCreateApplication(finalPid)
            timed(el, by: deadline)
            guard checkpoint() == nil else { return .stopped }
            AXUIElementSetAttributeValue(el, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        // Raise the specific window so it becomes the app's main window.
        if let targetWindow, !raiseWindow(targetWindow, deadline: deadline, checkpoint: checkpoint) {
            return .stopped
        }
        // Poll until the app is frontmost; when a window is named, also until
        // that window has the focus. Sleeping off the main thread
        // lets AppKit update frontmostApplication; sleeping inside onMainSync
        // would block it.
        for _ in 0..<10 {
            guard DispatchTime.now() < deadline else { break }
            usleep(30_000)
            guard isFrontmost(finalPid) else { continue }
            // Strict: a window that is not proven to have the focus keeps
            // polling, and the loop ends in windowNotFocused, never a silent ok.
            if let targetWindow, !isFocusedWindow(finalPid, targetWindow, deadline: deadline) { continue }
            // The AX reads can take seconds: check again just before the ok.
            if isFrontmost(finalPid), DispatchTime.now() < deadline { return .ok }
        }
        return targetWindow != nil && isFrontmost(finalPid) ? .windowNotFocused : .notFrontmost
    }

    static func appInfo(_ app: NSRunningApplication) -> [String: Any] {
        [
            "pid": Int(app.processIdentifier),
            "bundleId": app.bundleIdentifier ?? NSNull(),
            "name": app.localizedName ?? NSNull(),
        ]
    }

    static func appElement(pid: pid_t?, bundleId: String?) -> (AXUIElement, NSRunningApplication)? {
        let target: NSRunningApplication? = onMainSync {
            if let pid { return NSRunningApplication(processIdentifier: pid) }
            if let bundleId {
                return NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == bundleId }
            }
            return NSWorkspace.shared.frontmostApplication
        }
        guard let app = target else { return nil }
        let el = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(el, messagingTimeout)
        return (el, app)
    }

    static func windows(pid: pid_t?, bundleId: String?) -> [String: Any] {
        guard let (appEl, app) = appElement(pid: pid, bundleId: bundleId) else {
            return ["error": "app not found"]
        }
        let list: [AXUIElement]
        switch WindowsRead.of(appEl) {
        case .answer(let found): list = found
        case .noAnswer(let error): return WindowsRead.refusal(error).merging(["app": appInfo(app)]) { a, _ in a }
        }
        var wins: [[String: Any]] = []
        var axKeys: [(frame: CGRect?, title: String?)] = []
        for w in list {
            defer { untimed(w) }
            let handle = Registry.shared.put(timed(w))
            let title = w.title
            let frame = w.frame
            var entry: [String: Any] = [
                "el": handle,
                "title": title ?? NSNull(),
                "subrole": w.subrole ?? NSNull(),
            ]
            if let f = frame { entry["bbox"] = [f.origin.x, f.origin.y, f.size.width, f.size.height] }
            if let minimized: Bool = w.value(kAXMinimizedAttribute as String) {
                entry["minimized"] = minimized
            }
            wins.append(entry)
            axKeys.append((frame, title))
        }
        // Window ids for capture. Never prompts for Screen Recording.
        let lookup = TargetsService.windowIds(pid: app.processIdentifier, axWindows: axKeys)
        for (i, id) in lookup.ids.enumerated() where i < wins.count {
            if let id { wins[i]["windowId"] = Int(id) }
        }
        var out: [String: Any] = [
            "app": appInfo(app),
            "windows": wins,
        ]
        if let e = lookup.error { out["windowIdError"] = e }
        return out
    }

    // MARK: - Snapshot

    struct SnapshotOptions {
        var maxDepth = 20
        var maxNodes = 2000
        var visibleOnly = true
        var flatten = true
    }

    static func snapshot(pid: pid_t?, bundleId: String?, options: SnapshotOptions,
                         windowRoot: AXUIElement? = nil,
                         clientGone: @escaping () -> Bool = { false },
                         endsAt: TimeInterval = .infinity) -> [String: Any] {
        guard let (appEl, app) = appElement(pid: pid, bundleId: bundleId) else {
            return ["error": "app not found"]
        }
        // When the caller targets one window, walk from that window, not the
        // whole app, so the read never mixes in the app's other windows.
        let walkRoot = windowRoot ?? appEl
        _ = timed(walkRoot).role  // wake the tree
        let snapshotId = Registry.shared.newSnapshotId()
        let maxDepth = min(max(1, options.maxDepth), 50)
        let maxNodes = min(max(1, options.maxNodes), 5000)
        var nodeCount = 0
        var truncated = false
        let screenBounds = unionDisplayBounds()

        // Flattened collector
        var flat: [[String: Any]] = []

        let walkEnd = walkEnd(endsAt: endsAt, now: HumanActivityMonitor.uptime())
        var stuck = false
        func stopped() -> Bool {
            stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd
        }

        /// One read of the walk, or nil after its end.
        func read<T>(_ value: @autoclosure () -> T?) -> T? {
            if stopped() { truncated = true; return nil }
            return value()
        }

        func visible(_ frame: CGRect?) -> Bool {
            guard options.visibleOnly else { return true }
            guard let f = frame else { return true }  // unknown frame: keep
            if f.size.width <= 0 || f.size.height <= 0 { return false }
            return f.intersects(screenBounds)
        }

        func emit(_ el: AXUIElement, depth: Int) -> [String: Any]? {
            if stopped() || nodeCount >= maxNodes { truncated = true; return nil }
            defer { untimed(el) }
            let frame = timed(el).frame
            if options.visibleOnly && depth > 0 && !visible(frame) { return nil }
            if stopped() { truncated = true; return nil }
            nodeCount += 1
            let handle = Registry.shared.put(el)
            var node: [String: Any] = ["el": handle]
            let startedAt = HumanActivityMonitor.uptime()
            let kind = el.ownKind()
            stuck = stuck || appIsStuck(role: kind.role, took: HumanActivityMonitor.uptime() - startedAt)
            let sec = kind.verdict
            if sec == .unreadable { truncated = true; node["unreadable"] = true }
            var cachedSecret: SecureField.Read?
            func secret() -> SecureField.Read {
                if let s = cachedSecret { return s }
                let s = el.secretForCompare()
                cachedSecret = s
                return s
            }
            func label(_ s: @autoclosure () -> String?) -> String? {
                SecureField.label(read(s()), secret: secret(), sec)
            }
            func fixedLabel(_ s: @autoclosure () -> String?) -> String? { SecureField.fixedLabel(read(s()), sec) }
            if let r = kind.role { node["role"] = r }
            if let sr = kind.subrole { node["subrole"] = sr }
            if let t = label(el.title), !t.isEmpty { node["title"] = t }
            if let v = read(SecureField.shown(el.rawValueString, sec)), !v.isEmpty { node["value"] = clip(v, 500) }
            if let d = label(el.axDescription), !d.isEmpty { node["desc"] = clip(d, 200) }
            if let id = fixedLabel(el.identifier), !id.isEmpty { node["id"] = id }
            if let enabled = read(el.isEnabled) { node["enabled"] = enabled }
            if let f = frame {
                node["bbox"] = [round2(f.origin.x), round2(f.origin.y),
                                round2(f.size.width), round2(f.size.height)]
            }
            if let acts = read(el.actionNames()), !acts.isEmpty { node["actions"] = acts }

            if !SecureField.walksChildren(sec) {
                // H-06: a child text can hold the value.
            } else if depth < maxDepth {
                var childNodes: [[String: Any]] = []
                for c in read(el.children) ?? [] {
                    if nodeCount >= maxNodes || stopped() { truncated = true; break }
                    if let child = emit(c, depth: depth + 1) {
                        if !options.flatten { childNodes.append(child) }
                    }
                }
                if !options.flatten && !childNodes.isEmpty { node["children"] = childNodes }
            } else if let children = read(el.children), !children.isEmpty {
                node["truncated"] = true
            }
            if options.flatten { flat.append(node) }
            return node
        }

        let root = emit(walkRoot, depth: 0)

        var result: [String: Any] = [
            "snapshotId": snapshotId,
            "app": appInfo(app),
            "truncated": truncated,
            "nodeCount": nodeCount,
        ]
        if options.flatten {
            result["elements"] = flat
        } else {
            result["tree"] = root ?? NSNull()
        }
        return result
    }

    /// The compact `snapshot`: `text` or `interactive`.
    /// 8 s for the walk. One late step adds 4 s (2 reads), or 10 s for the root check of a window (5 reads).
    static func snapshotText(pid: pid_t?, bundleId: String?, options: SnapshotOptions, mode: SnapshotFormat.Mode,
                             includeMenuBar: Bool, boxes: Bool, windowRoot: AXUIElement? = nil,
                             clientGone: @escaping () -> Bool = { false },
                             endsAt: TimeInterval = .infinity) -> [String: Any] {
        guard let (appEl, app) = appElement(pid: pid, bundleId: bundleId) else { return ["error": "app not found"] }
        let walkEnd = shortWalkEnd(endsAt: endsAt, now: HumanActivityMonitor.uptime())
        var stuck = false
        func stopped() -> Bool {
            stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd
        }
        let screen = options.visibleOnly ? unionDisplayBounds() : nil
        let focused: AXUIElement? = stopped() ? nil : appEl.value(kAXFocusedUIElementAttribute as String)
        let walk = SnapshotWalk.run(windowRoot ?? appEl, source: AXSource(onStuck: { stuck = true }), focused: focused,
            options: .init(mode: mode, screen: screen, includeMenuBar: includeMenuBar, maxNodes: options.maxNodes,
                           maxDepth: options.maxDepth, checkRoot: windowRoot != nil),
            expired: stopped)
        guard let tree = walk.root else { return ["error": walk.error ?? "no snapshot"] }
        let out = SnapshotFormat.render(tree, options: .init(
            mode: mode, app: .init(name: app.localizedName, pid: Int(app.processIdentifier)), focus: walk.focus, screen: screen,
            includeMenuBar: includeMenuBar, boxes: boxes, sourceTruncated: walk.stopped, skipped: walk.skipped))
        return ["snapshotId": Registry.shared.newSnapshotId(), "app": appInfo(app), "format": mode.rawValue, "content": out.text,
                "truncated": out.truncated, "nodeCount": walk.nodeCount, "hiddenNodes": out.hiddenNodes]
    }

    // MARK: - Find

    /// The error text when the role of the root cannot be read, else nil. A
    /// search from that root gives 0 matches, and that proves nothing.
    static func findRootError(role: String?) -> String? {
        role == nil ? "the search root could not be read; retry" : nil
    }

    /// True when a read of the children failed, so a part of the tree was not
    /// searched. An element with no children attribute is not a failure.
    static func childrenReadFailed(_ err: AXError) -> Bool {
        err == .cannotComplete || err == .failure
    }

    /// True when the app did not answer a read that a filter of `find` needs,
    /// so the element is possibly a match. Not `.failure`: some apps give it
    /// for an attribute that an element does not have.
    static func filterReadFailed(_ err: AXError) -> Bool { err == .cannotComplete }

    static func find(role: String?, title: String?, identifier: String?,
                     valueContains: String?, pid: pid_t?, bundleId: String?,
                     limit: Int, windowRoot: AXUIElement? = nil,
                     clientGone: @escaping () -> Bool = { false },
                     endsAt: TimeInterval = .infinity) -> [String: Any] {
        guard let (appEl, _) = appElement(pid: pid, bundleId: bundleId) else {
            return ["error": "app not found"]
        }
        // Target one window: walk from that window, not the whole app.
        let walkRoot = windowRoot ?? appEl
        // The reads of one late element can add some seconds.
        let walkEnd = shortWalkEnd(endsAt: endsAt, now: HumanActivityMonitor.uptime())
        var stuck = false
        func stopped() -> Bool {
            stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd
        }
        if let error = findRootError(role: reading(walkRoot) { $0.role }) { return ["error": error] }
        var search = FindSearch(limit: min(max(1, limit), 500), expired: stopped)

        /// One read of the walk, or nil after its end.
        func read<T>(_ value: @autoclosure () -> T?) -> T? { search.hasTime() ? value() : nil }

        func walk(_ el: AXUIElement, depth: Int) {
            guard search.enter(depth: depth) else { return }
            defer { untimed(el) }
            _ = timed(el)
            let startedAt = HumanActivityMonitor.uptime()
            let kind = el.ownKind()
            stuck = stuck || appIsStuck(role: kind.role, took: HumanActivityMonitor.uptime() - startedAt)
            guard search.hasTime() else { return }
            let sec = kind.verdict
            if sec == .unreadable { search.missedPart() }
            // Before the labels, so a field that changes has a small gap only.
            let secret: SecureField.Read = sec == .secure ? el.secretForCompare() : .absent
            func label(_ s: String?) -> String? { SecureField.label(s, secret: secret, sec) }
            func fixedLabel(_ s: String?) -> String? { SecureField.fixedLabel(s, sec) }
            /// The text of one read, or nil after the end of the walk.
            func checked(_ read: @autoclosure () -> (AXError, String?)) -> String? {
                guard search.hasTime() else { return nil }
                let (error, text) = read()
                if filterReadFailed(error) { search.missedPart() }
                return text
            }
            // The filters and the match use the same read of each text.
            lazy var ownTitle = label(checked(el.rawText(kAXTitleAttribute)))
            lazy var ownDescription = label(checked(el.rawText(kAXDescriptionAttribute)))
            lazy var ownHelp = label(checked(el.rawText(kAXHelpAttribute)))
            lazy var ownValue = SecureField.shown(checked(el.rawValueRead()), sec)
            var ok = true
            if let role { ok = ok && (kind.role == role) }
            if SecureField.titleTestIsBlind(title, othersMatch: ok, secret: secret) { search.missedPart() }
            var field: FindSearch.Field?
            if ok, let title {
                field = FindSearch.field(holding: title, title: ownTitle, description: ownDescription, help: ownHelp)
                ok = field != nil
            }
            if let identifier {
                ok = ok && (fixedLabel(checked(el.rawText(kAXIdentifierAttribute))) == identifier)
            }
            if SecureField.valueTestIsBlind(valueContains, othersMatch: ok, sec) { search.missedPart() }
            if let valueContains {
                ok = ok && SecureField.matches(ownValue, contains: valueContains, sec)
            }
            if ok, search.hasPlace(field) {
                let handle = Registry.shared.put(el)
                var m: [String: Any] = ["el": handle]
                if sec == .unreadable { m["unreadable"] = true }
                if let r = kind.role { m["role"] = r }
                if let t = ownTitle { m["title"] = t }
                if let d = ownDescription, !d.isEmpty { m["desc"] = clip(d, 200) }
                if let h = ownHelp, !h.isEmpty { m["help"] = clip(h, 200) }
                if let v = ownValue { m["value"] = clip(v, 300) }
                if let f = read(el.frame) {
                    m["bbox"] = [round2(f.origin.x), round2(f.origin.y),
                                 round2(f.size.width), round2(f.size.height)]
                }
                if let acts = read(el.actionNames()), !acts.isEmpty { m["actions"] = acts }
                search.add(m, field)
            }
            guard SecureField.walksChildren(sec) else { return }
            guard search.hasTime() else { return }
            let (err, ref) = el.rawRead(kAXChildrenAttribute as String)
            if childrenReadFailed(err) { search.missedPart() }
            for c in (ref as? [AXUIElement]) ?? [] {
                guard search.hasRoom() else { break }
                walk(c, depth: depth + 1)
            }
        }
        walk(walkRoot, depth: 0)
        return search.result
    }

    // MARK: - Hit test / focused

    /// The reads of one hit test. The self-test uses fakes.
    struct HitReads {
        typealias Answer = (element: AXUIElement?, error: AXError)

        var system: (CGPoint) -> Answer
        var app: (pid_t, CGPoint) -> Answer
        /// Front to back.
        var windows: () -> [TargetsService.CGInfo]

        static let live = HitReads(
            system: { copyElement(AXUIElementCreateSystemWide(), $0) },
            app: { pid, p in copyElement(timed(AXUIElementCreateApplication(pid)), p) },
            windows: { TargetsService.cgWindows(onScreenOnly: true) })
    }

    /// The element at a point, or `cannotComplete` after `limit`. A click has one
    /// budget for all its reads: `InputCall.pointTimeLeft()`.
    static func hitTest(_ p: CGPoint, limit: TimeInterval) -> HitReads.Answer {
        bounded(limit) { hitTest(p, reads: .live) } ?? (nil, .cannotComplete)
    }

    /// Use only this function for a hit test, in `bounded`: the drawn cursor and the
    /// status icon are above all windows, and it never gives them.
    ///
    /// macOS normally looks through a window with `ignoresMouseEvents`, but Apple
    /// does not document that. So when the answer is this process, or when there is
    /// none, ask the app of the first window below the panels. When the first read has
    /// no answer in time, there is no second read.
    static func hitTest(_ p: CGPoint, reads: HitReads) -> HitReads.Answer {
        let first = reads.system(p)
        let isOwn = first.element.map { $0.pid == getpid() } ?? false
        if first.element != nil, !isOwn { return first }
        // Never a panel of the helper, also when nothing is below it.
        let miss: HitReads.Answer = isOwn ? (nil, .noValue) : first
        if miss.error == .cannotComplete { return miss }
        guard let below = pidBelowPanels(at: p, own: getpid(), windows: reads.windows()) else { return miss }
        return reads.app(below, p)
    }

    private static func copyElement(_ root: AXUIElement, _ p: CGPoint) -> HitReads.Answer {
        var hit: AXUIElement?
        let error = AXUIElementCopyElementAtPosition(root, Float(p.x), Float(p.y), &hit)
        return (error == .success ? hit : nil, error)
    }

    /// Wait `limit` maximum for some reads, else nil. The timeout of macOS is for each
    /// read, and on the system-wide element it is for the full process, also for each
    /// `perform`. A late read ends on its own thread, and nobody uses its answer.
    static func bounded<T>(_ limit: TimeInterval, _ read: @escaping () -> T) -> T? {
        guard limit > 0 else { return nil }
        return try? Bridge.wait("the element at the point", timeout: limit) { done in
            DispatchQueue.global(qos: .userInitiated).async { done(read(), nil) }
        }
    }

    /// The app of the first window at `p` below the panels of the helper. Nil when the
    /// first window there is not a panel. A window of another app above the panels (a
    /// menu, an alert, an overlay) gets the click, so the app below is not the answer. Pure.
    /// - windows: front to back.
    static func pidBelowPanels(at p: CGPoint, own: pid_t, windows: [TargetsService.CGInfo]) -> pid_t? {
        let here = windows.filter { $0.alpha > 0 && $0.bounds.contains(p) }
        guard here.first?.pid == own else { return nil }
        return here.first { $0.pid != own }?.pid
    }

    static func elementAtPoint(x: CGFloat, y: CGFloat) -> [String: Any] {
        let (out, err) = hitTest(CGPoint(x: x, y: y), limit: InputCall.pointTime)
        guard let el = out else {
            return ["error": "no element at point", "axError": axErrorName(err)]
        }
        return ["element": describeElement(el, includeAttributes: false)]
    }

    static func focused() -> [String: Any] {
        let sys = AXUIElementCreateSystemWide()
        guard let el: AXUIElement = sys.value(kAXFocusedUIElementAttribute as String) else {
            return ["error": "no focused element"]
        }
        return ["element": describeElement(el, includeAttributes: true)]
    }

    // MARK: - Describe / get / set / perform

    static func describe(handle: String) -> [String: Any] {
        guard let el = liveElement(handle) else { return staleError(handle) }
        return ["element": describeElement(el, includeAttributes: true)]
    }

    static func getValue(handle: String) -> [String: Any] {
        guard let el = liveElement(handle) else { return staleError(handle) }
        defer { untimed(el) }
        _ = timed(el)
        let sec = el.secureKind().verdict
        if let v = SecureField.shown(el.rawValueString, sec) { return ["value": v] }
        // `shown` is never nil for a secure field, so this is a plain value.
        if let v: CFTypeRef = el.value(kAXValueAttribute as String) {
            return ["value": String(describing: v)]
        }
        return ["value": NSNull()]
    }

    /// The body after a stop. The router sends the response of the stop itself.
    private static let stoppedBody: [String: Any] = ["error": "input stopped"]

    static func setValue(handle: String, value: Any, checkpoint: () -> InputStop?) -> [String: Any] {
        guard let el = liveElement(handle) else { return staleError(handle) }
        let blocked = reading(el) { el in SecureField.setValueError(el.secureKind().verdict) }
        if let blocked { return blocked }
        let attr = kAXValueAttribute as String
        guard reading(el, { $0.isSettable(attr) }) else {
            return ["error": "value not settable on this element"]
        }
        let cfValue: CFTypeRef
        if let s = value as? String { cfValue = s as CFString }
        else if let n = value as? NSNumber { cfValue = n }
        else { cfValue = String(describing: value) as CFString }
        guard checkpoint() == nil else { return stoppedBody }
        let err = el.set(attr, cfValue)
        if err == .success { return ["ok": true] }
        return ["error": "setValue failed", "axError": axErrorName(err)]
    }

    static func perform(handle: String, action: String, checkpoint: () -> InputStop?) -> [String: Any] {
        guard let el = liveElement(handle) else { return staleError(handle) }
        let available = reading(el) { $0.actionNames() }
        guard available.contains(action) else {
            return ["error": "action not supported", "available": available]
        }
        let note = action != "AXConfirm" ? nil : reading(el) {
            ConfirmCheck.warning(action: action, role: $0.role, focused: $0.value(kAXFocusedAttribute as String))
        }
        guard checkpoint() == nil else { return stoppedBody }
        let err = el.perform(action)
        // cannotComplete can mean "app slow"; treat success/cannotComplete leniently.
        if err == .success { return note.map { ["ok": true, "warning": $0] } ?? ["ok": true] }
        if err == .cannotComplete {
            return ["ok": true, "warning": "cannotComplete (app may be slow); action likely dispatched"]
        }
        return ["error": "perform failed", "axError": axErrorName(err)]
    }

    // MARK: - Helpers

    /// Put the messaging timeout on one ref and return it. A ref that comes
    /// from an attribute read does not get the timeout of its app element.
    static func timed(_ el: AXUIElement) -> AXUIElement {
        AXUIElementSetMessagingTimeout(el, messagingTimeout)
        return el
    }

    /// The timeout of one message when `left` seconds are left. Not 0: that is the default of macOS.
    static func messageLimit(left: TimeInterval) -> Float {
        Float(min(TimeInterval(messagingTimeout), max(0.05, left)))
    }

    /// `timed`, but the next message to `el` also ends at the deadline. Call it
    /// before each message, so a slow app cannot add the time of many messages.
    @discardableResult
    static func timed(_ el: AXUIElement, by deadline: DispatchTime) -> AXUIElement {
        let now = DispatchTime.now()
        let left = deadline > now ? TimeInterval(deadline.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000_000 : 0
        AXUIElementSetMessagingTimeout(el, messageLimit(left: left))
        return el
    }

    /// Remove the timeout of `timed` from a ref that stays in the registry, so a
    /// later `perform` gets the default of macOS.
    static func untimed(_ el: AXUIElement) { AXUIElementSetMessagingTimeout(el, 0) }

    /// Run the reads of a registry element with the short timeout.
    static func reading<T>(_ el: AXUIElement, _ body: (AXUIElement) -> T) -> T {
        defer { untimed(el) }
        return body(timed(el))
    }

    /// When a walk must stop, so the client still gets the partial tree. The
    /// margin has room for the two reads of `ownKind` that time out. It is
    /// smaller for a short request: a poll of `wait` can have a limit of 100 ms.
    static func walkEnd(endsAt: TimeInterval, now: TimeInterval) -> TimeInterval {
        endsAt - min(2 * TimeInterval(messagingTimeout) + 0.5, max(0, endsAt - now) * 0.2)
    }

    /// The time for the walk of `find` and of the compact `snapshot`.
    static let shortWalkBudget: TimeInterval = 8

    /// `walkEnd`, but not later than `shortWalkBudget` from now.
    static func shortWalkEnd(endsAt: TimeInterval, now: TimeInterval) -> TimeInterval {
        min(walkEnd(endsAt: endsAt, now: now), now + shortWalkBudget)
    }

    /// True when the reads of one role and subrole show that the app does not
    /// answer. A walk then stops, so it does not hold the work queue.
    static func appIsStuck(role: String?, took: TimeInterval) -> Bool {
        role == nil && took >= TimeInterval(messagingTimeout)
    }

    /// Resolve a handle to a live element, or nil if stale/dead.
    static func liveElement(_ handle: String) -> AXUIElement? {
        guard let el = Registry.shared.get(handle) else { return nil }
        return reading(el) { $0.isAlive() } ? el : nil
    }

    static func staleError(_ handle: String) -> [String: Any] {
        ["error": "stale or unknown handle \(handle); re-snapshot", "stale": true,
         "code": "stale_element"]
    }

    static func describeElement(_ el: AXUIElement, includeAttributes: Bool) -> [String: Any] {
        defer { untimed(el) }
        let handle = Registry.shared.put(timed(el))
        var d: [String: Any] = ["el": handle]
        let kind = el.secureKind()
        let sec = kind.verdict
        if sec == .unreadable { d["unreadable"] = true }
        var cachedSecret: SecureField.Read?
        func secret() -> SecureField.Read {
            if let s = cachedSecret { return s }
            let s = el.secretForCompare()
            cachedSecret = s
            return s
        }
        func label(_ s: String?) -> String? { SecureField.label(s, secret: secret(), sec) }
        func fixedLabel(_ s: String?) -> String? { SecureField.fixedLabel(s, sec) }
        if let r = kind.role { d["role"] = r }
        if let sr = kind.subrole { d["subrole"] = sr }
        if let t = label(el.title) { d["title"] = t }
        if let rd = fixedLabel(el.roleDescription) { d["roleDescription"] = rd }
        if let v = SecureField.shown(el.rawValueString, sec) { d["value"] = clip(v, 1000) }
        if let desc = label(el.axDescription) { d["desc"] = desc }
        if let id = fixedLabel(el.identifier) { d["id"] = id }
        if let h = label(el.help) { d["help"] = h }
        d["enabled"] = el.isEnabled
        d["focused"] = el.isFocused
        if let f = el.frame {
            d["bbox"] = [round2(f.origin.x), round2(f.origin.y),
                         round2(f.size.width), round2(f.size.height)]
        }
        d["actions"] = el.actionNames()
        if includeAttributes { d["attributes"] = el.attributeNames() }
        if let p = el.pid { d["pid"] = Int(p) }
        return d
    }
}

/// The Accessibility reads of a compact `snapshot`. Each read uses
/// `AXService.reading`, so no element keeps the short timeout.
struct AXSource: SnapshotSource {
    /// Called when the app does not answer. The walk must then stop.
    let onStuck: () -> Void

    func kind(_ e: AXUIElement) -> SnapshotKind? {
        let startedAt = HumanActivityMonitor.uptime()
        let k = AXService.reading(e) { $0.ownKind() }
        if AXService.appIsStuck(role: k.role, took: HumanActivityMonitor.uptime() - startedAt) { onStuck() }
        guard k.verdict != .unreadable, let role = k.role else { return nil }
        return SnapshotKind(role: role, subrole: k.subrole)
    }
    func frame(_ e: AXUIElement) -> CGRect? { AXService.reading(e) { $0.frame } }
    func title(_ e: AXUIElement) -> String? { AXService.reading(e) { $0.title } }
    func description(_ e: AXUIElement) -> String? { AXService.reading(e) { $0.axDescription } }
    func help(_ e: AXUIElement) -> String? { AXService.reading(e) { $0.help } }
    /// Never called for a secure element.
    func value(_ e: AXUIElement) -> String? { AXService.reading(e) { $0.rawValueString } }
    func secret(_ e: AXUIElement) -> SecureField.Read { AXService.reading(e) { $0.secretForCompare() } }
    func isEnabled(_ e: AXUIElement) -> Bool { AXService.reading(e) { $0.isEnabled } }
    func actions(_ e: AXUIElement) -> [String] { AXService.reading(e) { $0.actionNames() } }
    func children(_ e: AXUIElement) -> [AXUIElement]? {
        let (error, ref) = AXService.reading(e) { $0.rawRead(kAXChildrenAttribute as String) }
        return AXService.childrenReadFailed(error) ? nil : (ref as? [AXUIElement]) ?? []
    }
    func rootVerdict(_ e: AXUIElement) -> SecureField.Verdict { AXService.reading(e) { $0.secureKind().verdict } }
    func isSame(_ a: AXUIElement, _ b: AXUIElement) -> Bool { CFEqual(a, b) }
    func handle(_ e: AXUIElement) -> String { Registry.shared.put(e) }
}

// MARK: - Free helpers

func clip(_ s: String, _ n: Int) -> String {
    if s.count <= n { return s }
    return String(s.prefix(n)) + "…"
}

func round2(_ v: CGFloat) -> Double { (Double(v) * 100).rounded() / 100 }

/// The bounds of each active display in CG top-left global coords.
func activeDisplayBounds() -> [CGRect] {
    let maxDisplays = 16
    var ids = [CGDirectDisplayID](repeating: 0, count: maxDisplays)
    var count: UInt32 = 0
    CGGetActiveDisplayList(UInt32(maxDisplays), &ids, &count)
    return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
}

/// Union of all active display bounds in CG top-left global coords.
func unionDisplayBounds() -> CGRect {
    let rect = activeDisplayBounds().reduce(CGRect.null) { $0.union($1) }
    return rect.isNull ? CGRect(x: 0, y: 0, width: 100000, height: 100000) : rect
}
