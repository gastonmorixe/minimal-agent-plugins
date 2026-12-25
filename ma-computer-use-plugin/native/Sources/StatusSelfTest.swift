import AppKit

// Offline checks of the status icon, with a fake clock. No window comes to the
// screen.

/// One `StatusFeed` on a fake Mac. Its queue is empty after each call here, so the fields
/// need no lock.
private final class FeedRig {
    var now: TimeInterval = 100
    var off = false
    var offReads = 0
    /// Each state that the icon got.
    var shown: [String] = []
    var timers: [(at: TimeInterval, queue: DispatchQueue, block: () -> Void)] = []

    private lazy var feed = StatusFeed(
        clock: { [unowned self] in now },
        off: { [unowned self] in
            offReads += 1
            return off
        },
        show: { [unowned self] in shown.append($1 ? "\($0) large" : "\($0)") },
        later: { [unowned self] in timers.append((now + $1, $0, $2)) })

    func send(_ event: StatusEvent) {
        feed.send(event)
        feed.settle()
    }

    /// Run each timer until `end`, in the sequence of their times.
    func run(to end: TimeInterval) {
        while let next = timers.indices.min(by: { timers[$0].at < timers[$1].at }), timers[next].at <= end {
            let timer = timers.remove(at: next)
            now = timer.at
            timer.queue.sync(execute: timer.block)
        }
        now = end
    }
}

extension SelfTest {
    /// The states that the icon shows for some events, each one time. It uses the
    /// timers of the machine, as `StatusFeed.refresh` does.
    static func statusStates(_ events: [(TimeInterval, StatusEvent)], off: Bool = false) -> [StatusState] {
        var machine = StatusMachine()
        var out: [StatusState] = []
        var now = -TimeInterval.infinity
        func note() {
            let state = machine.state(now: now)
            if state != out.last ?? .hidden { out.append(state) }
        }
        for (time, event) in events {
            while let next = machine.nextChange(now: now), next < time {
                now = next
                note()
            }
            now = time
            machine.apply(event, off: off, now: now)
            note()
        }
        while let next = machine.nextChange(now: now) {
            now = next
            note()
        }
        return out
    }

    /// The state at `time`, after the events that came before it.
    static func statusState(_ events: [(TimeInterval, StatusEvent)], at time: TimeInterval) -> StatusState {
        var machine = StatusMachine()
        for (at, event) in events where at <= time { machine.apply(event, off: false, now: at) }
        return machine.state(now: time)
    }

    static func statusChecks() {
        // The mapping of the helper events.
        let map: [(CursorEvent, StatusEvent?)] = [
            (.begin(.clicking, at: .zero), .begin), (.begin(.working, at: nil), .begin), (.end, .end),
            (.stopped(.yieldedToHuman(.key)), .paused), (.stopped(.secureInput), .stopped), (.stopped(.clientGone), .stopped),
            (.stopped(.inputHeld([.fn])), .paused),
            (.stopped(.sessionExpired), .stopped), (.did(.clicking, at: .zero, started: 1, finished: 1), nil),
        ]
        for (event, want) in map { check(StatusEvent(event) == want, "status event of \(event)") }

        // The sequences. Each one ends hidden with no more event.
        check(statusStates([(10, .begin), (10.1, .end)]) == [.engaged, .ready, .hidden], "one action, then the icon goes away")
        check(statusStates([(10, .used)]) == [.ready, .hidden], "a screenshot shows ready")
        check(statusStates([(10, .begin), (10.1, .end), (12, .begin), (12.1, .end), (12.2, .used)])
              == [.engaged, .ready, .hidden], "the steps of a batch are one engaged state")
        check(statusStates([(10, .begin), (10.1, .paused), (10.2, .used), (11, .stopped)]) == [.engaged, .paused, .ready, .hidden],
              "a read or an expired session does not end a pause")
        check(statusStates([(10, .begin), (10.1, .paused), (14, .begin), (14.1, .end)])
              == [.engaged, .paused, .engaged, .ready, .hidden], "the next action ends a pause")
        check(statusStates([(10, .paused)]) == [.paused, .ready, .hidden], "a user who is active before the first action")
        check(statusStates([(10, .begin), (10.1, .stopped)]) == [.engaged, .ready, .hidden], "a different stop is no pause")
        check(statusStates([(10, .begin), (10.1, .human), (10.2, .end)]) == [.engaged, .paused, .ready, .hidden],
              "an act in a long action shows paused at once")
        check(statusStates([(10, .begin), (10.1, .end), (11, .human)]) == [.engaged, .paused, .ready, .hidden],
              "an act between two steps shows paused at once")
        check(statusStates([(10, .human)]).isEmpty && statusStates([(10, .used), (11, .human)]) == [.ready, .hidden],
              "an act with no engaged agent changes nothing")
        check(statusStates([(10, .refused)], off: true) == [.inputOff, .hidden], "a refused action shows input off")
        check(statusStates([(10, .refused), (30, .used), (40, .begin), (40.1, .end), (50, .stopped)], off: true) == [.inputOff, .hidden],
              "a read does not show input off again")
        check(statusStates([(10, .used), (30, .refused)], off: true) == [.inputOff, .hidden, .inputOff, .hidden],
              "a refused action shows input off again")
        check([200, 400, 403, 404, 409, 499, 503].allSatisfy { StatusEvent.after(status: $0) == .used }
              && StatusEvent.after(status: 429) == .refused, "only the kill switch reply is a refused action")

        let polls = (1...20).map { (10.1 + 0.5 * Double($0), StatusEvent.used) }
        check(statusState([(10, .begin), (10.1, .end)] + polls, at: 13) == .engaged
              && statusState([(10, .begin), (10.1, .end)] + polls, at: 13.2) == .ready, "single reads do not keep on")

        var m = StatusMachine()
        check(m.state(now: 0) == .hidden && m.nextChange(now: 0) == nil, "the icon starts hidden")
        m.apply(.begin, off: false, now: 10)
        check(m.state(now: 500) == .engaged && m.nextChange(now: 500) == nil, "a long action stays engaged")
        m.apply(.end, off: false, now: 500)
        check(m.state(now: 502.9) == .engaged && m.state(now: 503) == .ready, "engaged ends after its time")
        check(m.state(now: 544.9) == .ready && m.state(now: 545) == .hidden, "ready ends after its time")
        m.setOff(true, now: 510)
        check(m.state(now: 510) == .inputOff && m.nextChange(now: 510) == 518, "the kill switch shows with no request")
        m.setOff(true, now: 517)
        check(m.state(now: 518) == .hidden, "a second read of the kill switch does not keep the icon")
        m.setOff(false, now: 519)
        check(m.state(now: 519) == .ready, "ready again after the kill switch is off")
        m = StatusMachine()
        m.apply(.refused, off: true, now: 10)
        for second in 11...17 { m.apply(.used, off: true, now: TimeInterval(second)) }
        check(m.state(now: 17.9) == .inputOff && m.state(now: 18) == .hidden, "reads do not keep input off on the screen")
        m.apply(.refused, off: false, now: 20)
        check(m.state(now: 20) == .ready, "the rate limit is not input off")
        feedChecks()

        // The large form.
        for old in StatusState.allCases {
            for new in [StatusState.engaged, .paused, .inputOff] where old != new && !(old == .ready && new == .engaged) {
                check(StatusState.isLarge(from: old, to: new), "\(old) to \(new) shows large")
            }
            check(!StatusState.isLarge(from: old, to: .hidden), "\(old) to hidden is never large")
        }
        check(StatusState.isLarge(from: .hidden, to: .ready), "the first show is large")
        check(!StatusState.isLarge(from: .engaged, to: .ready) && !StatusState.isLarge(from: .ready, to: .engaged),
              "a turn of the model does not cover the work")

        // The place, on a display with a menu bar of 38 points.
        let area = CGRect(x: 0, y: 0, width: 1512, height: 944)
        let size = CGSize(width: 200, height: 30)
        check(StatusPlace.topCenter.center(in: area, size: size) == CGPoint(x: 756, y: 917), "top center below the menu bar")
        check(StatusPlace.topRight.center(in: area, size: size) == CGPoint(x: 1400, y: 917), "top right")
        check(StatusPlace.bottomCenter.center(in: area, size: size) == CGPoint(x: 756, y: 27), "bottom center")
        let frame = StatusPlace.panelFrame(large: CGPoint(x: 756, y: 472), small: CGPoint(x: 756, y: 917), size: size, glow: 20)
        check(frame == CGRect(x: 636, y: 437, width: 240, height: 515), "the panel has room for the two forms")

        let small = StatusPlace.panelFrame(center: CGPoint(x: 756, y: 917), size: size, glow: 20, scale: 0.5)
        check(small == CGRect(x: 696, y: 899, width: 120, height: 36) && frame.contains(small), "the panel of the small form")

        iconChecks()

        // Each label is short and each state has its own symbol, which macOS has.
        let visible = StatusState.allCases.filter { $0 != .hidden }
        check(Set(visible.map(\.symbol)).count == visible.count && Set(visible.map(\.label)).count == visible.count,
              "each state has its own symbol and label")
        for state in visible {
            check(NSImage(systemSymbolName: state.symbol, accessibilityDescription: nil) != nil, "symbol \(state.symbol) exists")
        }
    }

    /// The real `StatusFeed`, with a fake clock, kill switch and icon.
    private static func feedChecks() {
        var rig = FeedRig()
        rig.send(.begin)
        rig.run(to: 100.5)
        rig.send(.human)
        rig.run(to: 101)
        rig.send(.end)
        check(rig.shown == ["engaged large", "paused large"], "the feed shows on, and paused at the act: \(rig.shown)")
        rig.run(to: 200)
        check(rig.shown == ["engaged large", "paused large", "ready", "hidden"], "the feed ends each state by itself: \(rig.shown)")
        check(rig.timers.isEmpty, "a hidden icon needs no timer")

        // The kill switch, with no request.
        rig = FeedRig()
        rig.send(.begin)
        rig.run(to: 101)
        rig.off = true
        rig.run(to: 100 + StatusFeed.killSwitchCheck + 0.1)
        check(rig.shown == ["engaged large", "inputOff large"], "a visible icon reads the kill switch each 2 s: \(rig.shown)")
        rig.run(to: 130)
        rig.send(.used)
        rig.run(to: 140)
        check(rig.shown == ["engaged large", "inputOff large", "hidden"] && rig.timers.isEmpty,
              "a read after input off went away shows nothing: \(rig.shown)")
        rig.send(.refused)
        check(rig.shown.last == "inputOff large", "a refused input shows input off again")

        // Each event starts a timer, and only the last one continues.
        rig = FeedRig()
        for _ in 0..<20 { rig.send(.used) }
        rig.offReads = 0
        rig.run(to: 110)
        check(rig.offReads == 4, "old timers of the feed do nothing: \(rig.offReads) reads in 10 s")
    }

    /// The real icon, which never comes to the screen here.
    private static func iconChecks() {
        MainActor.assumeIsolated {
            let icon = StatusIcon.shared
            check(NSScreen.screens.allSatisfy { icon.isDrawn($0.backingScaleFactor) },
                  "the icon is drawn for each display before its first show")
            let scale = icon.look.scale
            icon.draw(1)
            icon.draw(3)
            check(icon.isDrawn(1) && icon.isDrawn(3) && icon.isDrawn(scale) && icon.look.scale == scale,
                  "images for one more scale do not change the visible ones")
            let p = CGPoint(x: 756, y: 917)
            for frame in [CGRect(x: 400, y: 300, width: 700, height: 680), CGRect(x: 640, y: 860, width: 240, height: 110)] {
                icon.fit(frame)
                check(icon.onScreen(p) == p, "the icon stays at its place in a panel of \(Int(frame.width)) points")
            }
            styleChecks(icon)
            guard !NSScreen.screens.isEmpty else { return }
            // `pose` makes it engaged with no window on the screen.
            icon.pose(.engaged)
            check(!icon.isAtPlace, "the icon is not at its place before the displays change")
            NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: nil)
            check(icon.isAtPlace, "a change of the displays puts the icon at its place")
            for style in BadgeStyle.allCases {
                icon.use(style)
                check(icon.isAtPlace && icon.shown == .engaged, "the style \(style) keeps the place and the state")
            }
            icon.use(.regular)
            glowChecks(icon)
            showChecks(icon)
            check(icon.isPassive, "the panel takes no focus and no click, and these checks do not show it")
        }
    }

    /// The setting of the user, and its change while the helper runs.
    @MainActor private static func styleChecks(_ icon: StatusIcon) {
        func asked(_ lines: String...) -> BadgeStyle? {
            guard case .success(let head) = HTTPServer.parseHeaders((["POST /apps HTTP/1.1"] + lines).joined(separator: "\r\n"))
            else { return nil }
            return head.style
        }
        check(asked("Host: localhost") == nil, "a request with no style keeps the present one")
        for style in BadgeStyle.allCases {
            check(asked("Host: localhost", "X-Badge-Style: \(style.rawValue)") == style, "the header gives the style \(style)")
        }
        for name in ["shiny", "", "Clear glass"] {
            check(asked("x-badge-style: \(name)") == .regular, "the unknown style '\(name)' gives regular")
        }

        for (style, glass) in [(BadgeStyle.regular, PillMaterial.regular), (.tinted, .tinted), (.clear, .clear)] {
            check(PillMaterial(style, solid: false, glass: true) == glass, "\(style) has its own glass")
            check(PillMaterial(style, solid: false, glass: false) == .effect, "\(style) with no glass in macOS uses the fallback")
            check(PillMaterial(style, solid: true, glass: true) == .solid && PillMaterial(style, solid: true, glass: false) == .solid,
                  "\(style) with an accessibility option is solid")
        }
        check(PillMaterial.solid.dim == 0 && PillMaterial.effect.dim > 0, "each material with a background has a dark layer")

        // The options of this Mac can make each style solid.
        let space = NSWorkspace.shared
        let solid = space.accessibilityDisplayShouldIncreaseContrast || space.accessibilityDisplayShouldReduceTransparency
        func want(_ style: BadgeStyle) -> PillMaterial { PillMaterial(style, solid: solid, glass: PillMaterial.hasGlass) }
        check(icon.material == want(.regular), "the icon starts with the default style")
        icon.use(.clear)
        check(icon.shown == .hidden && icon.parts.opacity == 0 && icon.isPassive, "a new style does not show a hidden icon")
        icon.pose(.engaged)
        let before = icon.parts, glow = icon.glowAnimations.count
        // Two sessions, one after the other.
        for style in [BadgeStyle.tinted, .clear, .clear, .tinted] {
            icon.use(style)
            let now = icon.parts
            check(icon.material == want(style), "the last session gives the style \(style)")
            check(now.pills == 1 && now.contentIsInPill && now.glowIsAbove && now.opacity == 1, "one visible pill below the glow after \(style)")
            check(now.pill == before.pill && now.content == before.content && icon.shown == .engaged
                  && icon.glowAnimations.count == glow, "\(style) changes only the pill, not the state or the glow")
        }
        // The materials that this Mac does not use.
        for material in [PillMaterial.effect, .solid] {
            icon.setMaterial(material)
            check(icon.parts.pills == 1 && icon.parts.contentIsInPill && icon.parts.pill == before.pill, "the pill of \(material)")
        }
        icon.use(.clear)
        icon.use(.regular)
        check(icon.material == want(.regular), "the style goes back to regular")
    }

    /// The real `show`, with fake timers and a fake screen. The panel stays off the screen.
    @MainActor private static func showChecks(_ icon: StatusIcon) {
        var timers: [@MainActor () -> Void] = []
        var panel: [String] = []
        // The screen still has the small icon of the last show.
        let last = CALayer()
        last.sublayerTransform = CATransform3DMakeScale(StatusIcon.smallScale, StatusIcon.smallScale, 1)
        icon.effects = StatusIcon.ShowEffects(later: { timers.append($1) }, order: { panel.append($1 ? "front" : "out") },
                                              onScreen: { _ in last })
        defer { icon.effects = .live }
        /// The timers until now. A later show does not remove them.
        func take() -> [@MainActor () -> Void] {
            defer { timers = [] }
            return timers
        }

        icon.show(.hidden, large: false)
        check(panel.isEmpty, "the panel stays until the end of the fade")
        take().forEach { $0() }
        check(panel == ["out"], "a hidden icon takes its panel off the screen: \(panel)")

        icon.show(.ready, large: true)
        check(panel == ["out", "front"] && icon.isInMiddle, "a new icon comes to the middle")
        let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        check(icon.glideStartsInMiddle == (still ? nil : true), "a new icon does not start at the place of the last one")
        take().forEach { $0() }
        check(icon.isAtPlace, "then it goes to its place")

        // A second large show starts before the timers of the first one end.
        icon.show(.paused, large: true)
        check(icon.isInMiddle && icon.glideStartsInMiddle == (still ? nil : false), "a visible icon glides from where it is")
        let old = take()
        icon.show(.inputOff, large: true)
        for (i, timer) in old.enumerated() {
            timer()
            check(icon.isInMiddle, "old timer \(i) does not move the large icon")
        }
        take().forEach { $0() }
        check(icon.isAtPlace, "the timers of the last show move it")

        // It hides before the glide.
        icon.show(.engaged, large: true)
        let glide = take()
        icon.show(.hidden, large: false)
        let hide = take()
        for (i, timer) in glide.enumerated() {
            timer()
            check(icon.isInMiddle, "timer \(i) does not move a hidden icon")
        }
        // It comes back before the end of the fade.
        panel = []
        icon.show(.ready, large: true)
        hide.forEach { $0() }
        check(!panel.contains("out"), "an icon that comes back in the fade stays on the screen")
        icon.show(.hidden, large: false)
        take().forEach { $0() }
        check(panel.last == "out" && icon.shown == .hidden, "the icon is hidden after these checks")
    }

    /// The real animations of the glow, in a panel that is not on the screen.
    @MainActor private static func glowChecks(_ icon: StatusIcon) {
        // Not with the timer: the self-test does not wait.
        func afterFade() { icon.glowFadeEnded() }
        icon.pose(.engaged, screenScale: 3)
        let large = icon.look
        icon.pose(.engaged)
        check(large.scale == 3 && icon.look.scale == 1 && abs(large.haloWidth - 3 * icon.look.haloWidth) <= 3,
              "each scale has its own texts and halos")
        let space = NSWorkspace.shared
        let want = space.accessibilityDisplayShouldReduceMotion ? 0
            : space.accessibilityDisplayShouldIncreaseContrast || !StatusIcon.glintOn ? 2 : 3
        check(icon.glowAnimations.count == want, "engaged starts the glow")
        check(icon.glowAnimations.allSatisfy { $0.preferredFrameRateRange.maximum == 15 && $0.preferredFrameRateRange.preferred == 15 },
              "each animation of the glow has the low frame rate")
        icon.pose(.ready)
        icon.pose(.engaged)
        afterFade()
        check(icon.glowAnimations.count == want, "a short ready does not stop the glow of the next engaged")
        icon.pose(.ready)
        check(icon.glowAnimations.count == want, "the glow runs until the end of its fade")
        afterFade()
        check(icon.glowAnimations.isEmpty, "the glow stops after engaged")
    }
}
