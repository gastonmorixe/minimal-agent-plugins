import AppKit
import QuartzCore

// The status icon: it tells the user if the agent uses the computer. It posts no
// event, and no input waits for it.

/// Gets the events of the helper from any thread. The state and its timers run on
/// a queue of its own. The main thread gets work only when the state changes.
final class StatusFeed: @unchecked Sendable {
    static let shared = StatusFeed(
        clock: { ProcessInfo.processInfo.systemUptime },
        off: { Safety.shared.disabled },
        show: { state, large in
            DispatchQueue.main.async { MainActor.assumeIsolated { StatusIcon.shared.show(state, large: large) } }
        },
        later: { queue, delay, block in queue.asyncAfter(deadline: .now() + delay, execute: block) })
    /// The time between two reads of the kill switch while the icon is visible.
    static let killSwitchCheck: TimeInterval = 2

    private let clock: () -> TimeInterval
    /// The kill switch.
    private let off: () -> Bool
    private let show: (_ state: StatusState, _ large: Bool) -> Void
    /// Runs a block one time on the queue, after a delay on `clock`.
    private let later: (DispatchQueue, TimeInterval, @escaping () -> Void) -> Void
    /// Not `.utility`: "Paused" must not come late on a busy Mac.
    private let queue = DispatchQueue(label: "dev.example.computeruse.status", qos: .userInitiated)
    // Only `queue` uses these fields.
    private var machine = StatusMachine()
    private var shown = StatusState.hidden
    private var style = BadgeStyle.regular
    /// Changes with each event, so an old timer does nothing.
    private var turn = 0

    /// Not a default argument: a self-test that forgets one must not compile, or it
    /// shows the icon. All of them run on the queue.
    init(clock: @escaping () -> TimeInterval, off: @escaping () -> Bool,
         show: @escaping (_ state: StatusState, _ large: Bool) -> Void,
         later: @escaping (DispatchQueue, TimeInterval, @escaping () -> Void) -> Void) {
        self.clock = clock
        self.off = off
        self.show = show
        self.later = later
    }

    func send(_ event: StatusEvent) {
        queue.async { [self] in
            machine.apply(event, off: off(), now: clock())
            refresh()
        }
    }

    /// For the self-test: wait for the events that were sent.
    func settle() { queue.sync {} }

    func send(_ event: CursorEvent) {
        if let event = StatusEvent(event) { send(event) }
    }

    /// Use a style from now on. It shows no icon. It keeps its place before the events of
    /// the same request, so a new icon has the new style at once.
    func use(_ new: BadgeStyle) {
        queue.async { [self] in
            guard new != style else { return }
            style = new
            DispatchQueue.main.async { MainActor.assumeIsolated { StatusIcon.shared.use(new) } }
        }
    }

    private func refresh() {
        let now = clock()
        turn += 1
        let state = machine.state(now: now)
        if state != shown {
            let large = StatusState.isLarge(from: shown, to: state)
            shown = state
            show(state, large)
        }
        guard state != .hidden else { return }
        let current = turn
        let wait = min(Self.killSwitchCheck, (machine.nextChange(now: now) ?? .infinity) - now)
        // The small part is for the rounding of the timer.
        later(queue, wait + 0.001) { [self] in
            guard turn == current else { return }
            machine.setOff(off(), now: clock())
            refresh()
        }
    }
}

/// Draws the icon with views that are made one time. Only the pill is new when the style
/// changes. The render server does the glide, the fade and the glow. The panel changes its
/// frame only before a large show and after the glide, when it becomes as small as the
/// small icon.
@MainActor
final class StatusIcon {
    /// Where the small icon stays. Change only this to move it.
    nonisolated static let place = StatusPlace.topCenter

    /// The time in the middle of the screen before the glide.
    static let largeTime: TimeInterval = 1
    static let glideTime: TimeInterval = 0.5
    nonisolated static let fadeTime: TimeInterval = 0.3
    static let height = StatusLabel.height
    /// The small pill is 31 points high, so its edges are on full pixels.
    static let smallScale: CGFloat = 31 / 56
    /// A new icon grows from this scale to its large form.
    static let startScale: CGFloat = 0.9

    // The glow of `engaged`: two violet halos that breathe, and a faint light that
    // moves along the edge. The sizes are for the large form.

    /// One full breath, in and out.
    static let breathPeriod: TimeInterval = 4
    static let glowFadeTime: TimeInterval = 0.8
    /// Close to the pill: it is always visible.
    static let nearHalo = Halo(radius: 3, low: 0.65, high: 0.9)
    /// Far from the pill: it gives the breath.
    static let farHalo = Halo(radius: 11, low: 0.45, high: 0.95)
    static let haloColor = StatusLabel.rgb(0.58, 0.33, 1)
    /// The time of the light for one turn around the pill.
    static let glintLap: TimeInterval = 10
    static let glintSize: CGFloat = 120
    static let glintWidth: CGFloat = 1.5
    static let glintColor = StatusLabel.rgb(0.90, 0.83, 1, 0.75)
    /// Set it to false to remove the light on the edge. It has a mask, which costs
    /// more than the halos.
    static let glintOn = true
    /// WindowServer draws the panel again for each frame of the glow. This rate is
    /// sufficient for a slow glow.
    static let glowRate = CAFrameRateRange(minimum: 10, maximum: 15, preferred: 15)

    struct Halo {
        let radius: CGFloat
        /// The opacity at the two ends of a breath.
        let low: Float, high: Float
        /// The halo has no visible color after this distance.
        var margin: CGFloat { radius * 2.5 }
    }

    /// What `show` uses of the screen and of the time.
    @MainActor struct ShowEffects {
        /// Runs a block one time after a delay.
        var later: @MainActor (TimeInterval, @escaping @MainActor () -> Void) -> Void
        /// Bring the panel to the front, or take it off the screen.
        var order: @MainActor (NSPanel, _ front: Bool) -> Void
        /// The layer as the screen shows it now. It can be older than the last change.
        var onScreen: @MainActor (CALayer) -> CALayer

        static let live = ShowEffects(
            later: { delay, work in
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { MainActor.assumeIsolated { work() } }
            },
            // It does not make the helper active, and it does not move the focus.
            order: { panel, front in if front { panel.orderFrontRegardless() } else { panel.orderOut(nil) } },
            onScreen: { $0.presentation() ?? $0 })
    }

    static let shared = StatusIcon()

    /// Only the self-test changes it. It must do that before it calls `show`, or the icon
    /// comes to the screen.
    var effects = ShowEffects.live

    private let panel = AgentCursorPanel(frame: CGRect(x: 0, y: 0, width: 10, height: 10))
    /// Its coordinates are those of the screen, so the icon stays at its place when the
    /// panel changes its frame. Its `sublayerTransform` has the place and the scale of the
    /// icon: AppKit does not write that property.
    private let stage = NSView(frame: CGRect(x: 0, y: 0, width: 10, height: 10))
    /// As wide as the widest pill. The pill is in its middle.
    private let holder = NSView()
    /// Its opacity is the fade of the icon.
    private var pill = NSView()
    /// The dark layer and the labels. It moves to the new pill when the style changes.
    private let content = NSView()
    private var labels: [StatusState: StatusLabel] = [:]
    private var style = BadgeStyle.regular
    private(set) var material = PillMaterial.solid
    /// Above the pill. Glass takes color from what is below it, so a halo there makes it
    /// dirty. Its opacity is the soft start and end.
    private let glow = NSView()
    private let near = CALayer()
    private let far = CALayer()
    /// The light on the edge of the engaged pill.
    private let edge = CALayer()
    private let glint = CAGradientLayer()
    /// For each scale of the displays. A show on a different display then only selects.
    private var halos: [CGFloat: (near: CGImage, far: CGImage)] = [:]
    private var width: CGFloat = 0
    private(set) var shown = StatusState.hidden
    /// The pixels in one point of the display.
    private var screenScale: CGFloat = 2
    /// The scale of the form that the labels are drawn for.
    private var formScale: CGFloat = 1
    // The centers of the two forms and the frames of the panel, on the screen.
    private var large = CGPoint.zero
    private var small = CGPoint.zero
    private var largeFrame = CGRect.zero
    private var smallFrame = CGRect.zero
    /// Changes with each large show, so an old timer does nothing.
    private var largeTurn = 0

    /// Make the panel and the views before the first event. It shows nothing.
    nonisolated static func prepare() {
        DispatchQueue.main.async { MainActor.assumeIsolated { _ = shared } }
    }

    private init() {
        // Always the dark form: the text is white.
        panel.appearance = NSAppearance(named: .darkAqua)
        let root = NSView(frame: CGRect(origin: .zero, size: panel.frame.size))
        for view in [root, stage, holder, content, glow] {
            view.wantsLayer = true
            view.setAccessibilityElement(false)
        }
        panel.contentView = root
        root.addSubview(stage)
        stage.addSubview(holder)
        content.layer?.cornerRadius = Self.height / 2
        for state in StatusState.allCases where state != .hidden {
            let label = StatusLabel(state)
            label.layer?.opacity = 0
            labels[state] = label
            width = max(width, label.width)
            content.addSubview(label)
        }
        holder.frame = CGRect(x: 0, y: 0, width: width, height: Self.height)
        glow.frame = holder.bounds
        holder.addSubview(glow)
        makeGlow()
        applyOptions()
        // Now, not at the first show: an input can start then, and it waits only a
        // short time for this thread.
        drawForDisplays()
        setScale((NSScreen.main ?? NSScreen.screens.first)?.backingScaleFactor ?? 2, form: 1)
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated { StatusIcon.shared.displaysChanged() }
        }
        // The user can change an accessibility option while the icon is visible.
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                StatusIcon.shared.applyOptions()
                StatusIcon.shared.stopGlow()
                if StatusIcon.shared.shown == .engaged { StatusIcon.shared.startGlow() }
            }
        }
    }

    // MARK: - Look

    private var still: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    private var contrast: Bool { NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast }

    /// Change the style. A visible icon keeps its place, its state and its glow.
    func use(_ new: BadgeStyle) {
        style = new
        if wantedMaterial != material { setMaterial(wantedMaterial) }
    }

    /// Reduce Transparency, Increase Contrast and Reduce Motion.
    private func applyOptions() {
        setMaterial(wantedMaterial)
        // It moves, and it makes the border less clear.
        withNoActions { edge.isHidden = still || contrast || !Self.glintOn }
    }

    private var wantedMaterial: PillMaterial {
        PillMaterial(style, solid: contrast || NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency,
                     glass: PillMaterial.hasGlass)
    }

    /// Put a new pill at the place of the old one, in one step with no fade.
    func setMaterial(_ new: PillMaterial) {
        material = new
        let old = pill
        withNoActions {
            pill = new.makePill(height: Self.height, contrast: contrast, content: content)
            holder.addSubview(pill, positioned: .below, relativeTo: glow)
            pill.layer?.opacity = shown == .hidden ? 0 : 1
            old.removeFromSuperview()
            setWidth(time: 0)
        }
    }

    /// Draw for each display that is connected.
    private func drawForDisplays() {
        for screen in NSScreen.screens { draw(screen.backingScaleFactor) }
    }

    /// Draw the halos, and each label for the two forms. It does nothing the second time.
    func draw(_ scale: CGFloat) {
        guard halos[scale] == nil else { return }
        for label in labels.values {
            label.prepare(scale)
            label.prepare(scale * Self.smallScale)
        }
        if let near = Self.haloImage(Self.nearHalo, pill: edge.bounds.size, scale: scale),
           let far = Self.haloImage(Self.farHalo, pill: edge.bounds.size, scale: scale) {
            halos[scale] = (near, far)
        }
    }

    /// One pixel of a label for each pixel of the screen: sharp text in the two forms.
    private func setScale(_ scale: CGFloat, form: CGFloat) {
        draw(scale)
        screenScale = scale
        formScale = form
        withNoActions {
            for label in labels.values { label.use(scale * form) }
            for (layer, image) in [(near, halos[scale]?.near), (far, halos[scale]?.far)] {
                layer.contentsScale = scale
                layer.contents = image
            }
        }
    }

    /// For the self-test: no picture for `scale` waits for the first show.
    func isDrawn(_ scale: CGFloat) -> Bool {
        halos[scale] != nil && labels.values.allSatisfy { $0.isPrepared(scale) && $0.isPrepared(scale * Self.smallScale) }
    }

    /// For the self-test: the scale of the visible labels, and the pixels of the halo.
    var look: (scale: CGFloat, haloWidth: Int) {
        (labels[.engaged]?.scale ?? 0, halos[screenScale]?.far.width ?? 0)
    }

    /// The width of the pill for the present state. The pill keeps its center.
    private func setWidth(time: TimeInterval) {
        guard let new = labels[shown == .hidden ? .engaged : shown]?.width else { return }
        // The left end is on a full pixel, for equal gaps around the sign.
        let px = screenScale * formScale
        let frame = CGRect(x: ((width - new) / 2 * px).rounded() / px, y: 0, width: new, height: Self.height)
        guard time > 0 else {
            withNoActions {
                pill.frame = frame
                content.frame = CGRect(origin: .zero, size: frame.size)
            }
            return
        }
        // AppKit changes the shape of the glass.
        NSAnimationContext.runAnimationGroup { context in
            context.duration = time
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            context.allowsImplicitAnimation = true
            pill.animator().frame = frame
        }
    }

    // MARK: - Glow

    private func makeGlow() {
        guard let layer = glow.layer, let engaged = labels[.engaged] else { return }
        let area = CGRect(x: (width - engaged.width) / 2, y: 0, width: engaged.width, height: Self.height)
        for (halo, look) in [(far, Self.farHalo), (near, Self.nearHalo)] {
            halo.frame = area.insetBy(dx: -look.margin, dy: -look.margin)
            // Without an animation: the middle of a breath, for Reduce Motion.
            halo.opacity = (look.low + look.high) / 2
            layer.addSublayer(halo)
        }
        edge.frame = area
        let ring = CAShapeLayer()
        ring.path = Self.outline(edge.bounds.insetBy(dx: Self.glintWidth / 2, dy: Self.glintWidth / 2))
        ring.fillColor = nil
        ring.strokeColor = StatusLabel.rgb(0, 0, 0)
        ring.lineWidth = Self.glintWidth
        edge.mask = ring
        glint.type = .radial
        glint.bounds = CGRect(x: 0, y: 0, width: Self.glintSize, height: Self.glintSize)
        glint.position = CGPoint(x: edge.bounds.midX, y: edge.bounds.maxY)
        glint.startPoint = CGPoint(x: 0.5, y: 0.5)
        glint.endPoint = CGPoint(x: 1, y: 1)
        glint.colors = [Self.glintColor, Self.glintColor.copy(alpha: 0) ?? Self.glintColor]
        edge.addSublayer(glint)
        layer.addSublayer(edge)
        layer.opacity = 0
    }

    private static func outline(_ rect: CGRect) -> CGPath {
        CGPath(roundedRect: rect, cornerWidth: rect.height / 2, cornerHeight: rect.height / 2, transform: nil)
    }

    /// The halo as one image, so a breath changes only an opacity. It is empty where the
    /// pill is.
    private static func haloImage(_ halo: Halo, pill: CGSize, scale: CGFloat) -> CGImage? {
        let size = CGSize(width: pill.width + 2 * halo.margin, height: pill.height + 2 * halo.margin)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: Int(ceil(size.width * scale)), height: Int(ceil(size.height * scale)),
                                      bitsPerComponent: 8, bytesPerRow: 0, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.scaleBy(x: scale, y: scale)
        let shape = outline(CGRect(origin: CGPoint(x: halo.margin, y: halo.margin), size: pill))
        context.saveGState()
        // The shape is out of the image, and only its shadow is in it. The offset and
        // the blur do not use the scale of the context. The blur is 2 radiuses.
        context.setShadow(offset: CGSize(width: size.width * scale, height: 0), blur: 2 * halo.radius * scale, color: haloColor)
        context.translateBy(x: -size.width, y: 0)
        context.addPath(shape)
        context.setFillColor(haloColor)
        context.fillPath()
        context.restoreGState()
        context.setBlendMode(.clear)
        context.addPath(shape)
        context.fillPath()
        return context.makeImage()
    }

    /// The render server runs the animations: no timer and no work on this thread.
    private func startGlow() {
        guard !still, far.animation(forKey: "breath") == nil else { return }
        for (layer, halo) in [(far, Self.farHalo), (near, Self.nearHalo)] {
            let breath = CABasicAnimation(keyPath: "opacity")
            breath.fromValue = halo.low
            breath.toValue = halo.high
            breath.duration = Self.breathPeriod / 2
            breath.autoreverses = true
            breath.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            loop(breath, on: layer, key: "breath")
        }
        guard !edge.isHidden else { return }
        let lap = CAKeyframeAnimation(keyPath: "position")
        lap.path = Self.outline(edge.bounds)
        // The same speed on the straight parts and on the round ends.
        lap.calculationMode = .paced
        lap.duration = Self.glintLap
        loop(lap, on: glint, key: "lap")
    }

    private func loop(_ animation: CAAnimation, on layer: CALayer, key: String) {
        animation.repeatCount = .infinity
        animation.preferredFrameRateRange = Self.glowRate
        layer.add(animation, forKey: key)
    }

    private func stopGlow() {
        far.removeAnimation(forKey: "breath")
        near.removeAnimation(forKey: "breath")
        glint.removeAnimation(forKey: "lap")
    }

    /// For the self-test: the animations of the glow that run now.
    var glowAnimations: [CAAnimation] {
        [far.animation(forKey: "breath"), near.animation(forKey: "breath"), glint.animation(forKey: "lap")]
            .compactMap { $0 }
    }

    /// Not private for the self-test.
    func glowFadeEnded() {
        if shown != .engaged { stopGlow() }
    }

    private func setGlow(_ on: Bool) {
        if on { startGlow() }
        guard let layer = glow.layer, layer.opacity != (on ? 1 : 0) else { return }
        // Out before the pill has its new width: the empty part of the halo has the old one.
        fade(layer, to: on ? 1 : 0, time: on ? Self.glowFadeTime : Self.fadeTime / 2)
        guard !on else { return }
        // Not before the end of the fade, or the halo jumps.
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.glowFadeTime) { [self] in
            MainActor.assumeIsolated { glowFadeEnded() }
        }
    }

    // MARK: - Show

    /// - isLarge: first in the middle for `largeTime`, then at `place`.
    func show(_ state: StatusState, large isLarge: Bool) {
        guard state != shown, let pillLayer = pill.layer else { return }
        let old = shown
        shown = state
        setGlow(state == .engaged)
        if state == .hidden {
            fade(pillLayer, to: 0)
            effects.later(Self.fadeTime) { [self] in
                guard shown == .hidden else { return }
                effects.order(panel, false)
            }
            return
        }
        if old == .hidden { locate() }
        for (key, label) in labels {
            guard let layer = label.layer else { continue }
            let target: Float = key == state ? 1 : 0
            guard layer.opacity != target else { continue }
            // With a hidden pill, an old label must not show in the fade.
            if old == .hidden { set(layer, opacity: target) } else { fade(layer, to: target) }
        }
        setWidth(time: old == .hidden || still ? 0 : Self.fadeTime)
        if isLarge {
            setScale(screenScale, form: 1)
            fit(largeFrame)
            if old == .hidden {
                // With `from`: the screen can still have the icon at its last place.
                move(from: transform(large, Self.startScale), to: large, scale: 1, time: still ? 0 : Self.fadeTime)
            } else {
                move(to: large, scale: 1, time: still ? 0 : Self.glideTime)
            }
            largeTurn += 1
            let current = largeTurn
            let wait = Self.largeTime + (old == .hidden ? Self.fadeTime : Self.glideTime)
            effects.later(wait) { [self] in
                guard largeTurn == current, shown != .hidden else { return }
                move(to: small, scale: Self.smallScale, time: still ? 0 : Self.glideTime)
            }
            // A short time after the glide, so the panel never cuts the icon.
            effects.later(wait + Self.glideTime + 0.1) { [self] in
                guard largeTurn == current, shown != .hidden else { return }
                rest()
            }
        }
        if old == .hidden { fade(pillLayer, to: 1) }
        if !panel.isVisible { effects.order(panel, true) }
    }

    /// The small form is at its place: a small panel, and labels for its pixels.
    private func rest() {
        fit(smallFrame)
        setScale(screenScale, form: Self.smallScale)
        setWidth(time: 0)
    }

    /// Put the panel on the display with the keyboard focus. Only for a new show.
    private func locate() {
        guard let screen = NSScreen.main ?? NSScreen.screens.first else { return }
        // Below the menu bar, and below the camera housing in a full-screen app.
        var area = screen.visibleFrame
        area.size.height = min(area.maxY, screen.frame.maxY - screen.safeAreaInsets.top) - area.minY
        let size = CGSize(width: width, height: Self.height)
        let small = Self.place.center(in: area, size: CGSize(width: width * Self.smallScale, height: Self.height * Self.smallScale))
        let large = StatusPlace.middle.center(in: area, size: size)
        let glow = Self.farHalo.margin
        self.large = large
        self.small = small
        largeFrame = StatusPlace.panelFrame(large: large, small: small, size: size, glow: glow)
        smallFrame = StatusPlace.panelFrame(center: small, size: size, glow: glow, scale: Self.smallScale)
        setScale(screen.backingScaleFactor, form: 1)
    }

    /// Change the frame of the panel. The icon stays at its place on the screen.
    func fit(_ frame: CGRect) {
        let origin = CGPoint(x: -frame.minX, y: -frame.minY)
        guard panel.frame != frame || stage.frame.origin != origin else { return }
        withNoActions {
            panel.setFrame(frame, display: false)
            stage.setFrameOrigin(origin)
        }
    }

    /// For the self-test: where a point of the screen is on the screen, through the
    /// views and the panel. It is the same point when `fit` is correct.
    func onScreen(_ p: CGPoint) -> CGPoint {
        let local = stage.convert(p, to: nil)
        return CGPoint(x: local.x + panel.frame.minX, y: local.y + panel.frame.minY)
    }

    /// For the self-test: the small form is at its place, in a panel of its size.
    var isAtPlace: Bool {
        guard small != .zero, panel.frame == smallFrame, let layer = stage.layer else { return false }
        return CATransform3DEqualToTransform(layer.sublayerTransform, transform(small, Self.smallScale))
    }

    /// For the self-test: the large form is in the middle, in a panel with room for the glide.
    var isInMiddle: Bool {
        guard large != .zero, panel.frame == largeFrame, let layer = stage.layer else { return false }
        return CATransform3DEqualToTransform(layer.sublayerTransform, transform(large, 1))
    }

    /// For the self-test: the present glide starts as a new icon does. Nil with no glide.
    var glideStartsInMiddle: Bool? {
        guard let glide = stage.layer?.animation(forKey: "sublayerTransform") as? CABasicAnimation,
              let from = (glide.fromValue as? NSValue)?.caTransform3DValue else { return nil }
        return CATransform3DEqualToTransform(from, transform(large, Self.startScale))
    }

    /// Put a visible icon in its small form at its place on the new displays.
    private func displaysChanged() {
        drawForDisplays()
        guard shown != .hidden else { return }
        largeTurn += 1
        locate()
        move(to: small, scale: Self.smallScale, time: 0)
        rest()
    }

    private func withNoActions(_ body: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        body()
        CATransaction.commit()
    }

    /// One matrix has the place and the scale. The place is on a full pixel, for sharp text.
    private func transform(_ center: CGPoint, _ scale: CGFloat) -> CATransform3D {
        let x = ((center.x - width * scale / 2) * screenScale).rounded() / screenScale
        let y = ((center.y - Self.height * scale / 2) * screenScale).rounded() / screenScale
        return CATransform3DScale(CATransform3DMakeTranslation(x, y, 0), scale, scale, 1)
    }

    /// - from: where the glide starts, or nil for the place on the screen.
    private func move(from start: CATransform3D? = nil, to point: CGPoint, scale: CGFloat, time: TimeInterval) {
        guard let layer = stage.layer else { return }
        let from = start ?? effects.onScreen(layer).sublayerTransform, to = transform(point, scale)
        withNoActions { layer.sublayerTransform = to }
        animate(layer, "sublayerTransform", from: from, to: to, time: time)
    }

    private func set(_ layer: CALayer, opacity: Float) {
        layer.removeAnimation(forKey: "opacity")
        withNoActions { layer.opacity = opacity }
    }

    private func fade(_ layer: CALayer, to opacity: Float, time: TimeInterval = StatusIcon.fadeTime) {
        let from = (layer.presentation() ?? layer).opacity
        withNoActions { layer.opacity = opacity }
        animate(layer, "opacity", from: from, to: opacity, time: time)
    }

    /// Give one animation to the render server. A time of 0 stops the old one.
    private func animate(_ layer: CALayer, _ key: String, from: Any, to: Any, time: TimeInterval) {
        guard time > 0 else { return layer.removeAnimation(forKey: key) }
        let animation = CABasicAnimation(keyPath: key)
        animation.fromValue = from
        animation.toValue = to
        animation.duration = time
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        layer.add(animation, forKey: key)
    }

    // MARK: - Offscreen

    /// Put one state at rest in the panel, which stays off the screen, for the self-test.
    func pose(_ state: StatusState, screenScale: CGFloat = 1) {
        shown = state
        setScale(screenScale, form: 1)
        withNoActions {
            for (key, label) in labels { label.layer?.opacity = key == state ? 1 : 0 }
            pill.layer?.opacity = 1
        }
        setWidth(time: 0)
        setGlow(state == .engaged)
    }

    /// For the self-test: the parts that a change of the style must keep or replace.
    var parts: (pills: Int, pill: CGRect, content: CGRect, contentIsInPill: Bool, glowIsAbove: Bool, opacity: Float) {
        (holder.subviews.count - 1, pill.frame, content.frame, content.superview === pill,
         holder.subviews.last === glow, pill.layer?.opacity ?? -1)
    }

    /// For the self-test: the panel never takes the focus or a click, and it is not visible.
    var isPassive: Bool {
        !panel.canBecomeKey && !panel.canBecomeMain && panel.ignoresMouseEvents && !panel.isVisible
    }
}
