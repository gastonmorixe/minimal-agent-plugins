import AppKit
import QuartzCore

// The drawn cursor of the agent. It only shows where the agent acts: it posts no
// event, and no input waits for it. Each public function gives its work to the
// main queue and returns at once.

/// The panel of the drawn cursor. It never takes the focus or a click.
final class AgentCursorPanel: NSPanel {
    static let style: NSWindow.StyleMask = [.borderless, .nonactivatingPanel]
    static let spaces: NSWindow.CollectionBehavior = [
        .canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle,
    ]

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    /// No element at any point. macOS can call it on the thread of a hit test of the
    /// helper, so it touches nothing.
    override nonisolated func accessibilityHitTest(_ point: NSPoint) -> Any? { nil }

    init(frame: CGRect) {
        super.init(contentRect: frame, styleMask: Self.style,
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        animationBehavior = .none
        // 25: above normal windows, and above `ScreenshotService.maxCoverLayer`.
        level = .statusBar
        collectionBehavior = Self.spaces
        setAccessibilityElement(false)
        setAccessibilityHidden(true)
    }
}

/// It draws on the main thread, and each input checkpoint reads secure input on
/// that thread. So an event does only small work there: it sets layer properties.
/// The panel covers one display and does not move. The render server does the
/// glide, the ripple and the fade.
@MainActor
final class AgentCursor {
    static let glideTime: TimeInterval = 0.14
    static let rippleTime: TimeInterval = 0.26
    static let fadeTime: TimeInterval = 0.4

    static let shared = AgentCursor()
    /// Reads the frame of an element with no wait for the input.
    private nonisolated static let frames = DispatchQueue(label: "dev.example.computeruse.cursor")

    private let panel = AgentCursorPanel(frame: NSScreen.screens.first?.frame ?? .zero)
    /// The pointer, the ripple and the badges. Its position is the tip.
    private let cursor = CALayer()
    private let ripple = CAShapeLayer()
    /// One badge for each label, made one time.
    private var badges: [String: CALayer] = [:]
    private var badge: CALayer?
    /// The texts of the badges for each scale of the displays. Only those of one
    /// scale are visible. A change of the display then draws nothing.
    private var texts: [CGFloat: [CATextLayer]] = [:]
    private var machine = CursorStateMachine()
    private var displayed = CursorState.hidden
    private var lastPoint: CGPoint?
    /// The displays changed, so the same point can have a different place.
    private var displaysChanged = false
    private var glideEnds: TimeInterval = 0
    /// Changes with each event, so an old timer does nothing.
    private var turn = 0

    // MARK: - Calls from any thread

    /// Make the panel and the layers before the first action. It shows nothing.
    nonisolated static func prepare() {
        DispatchQueue.main.async { MainActor.assumeIsolated { _ = shared } }
    }

    /// Tell the cursor what the agent does. Points are global, top-left origin.
    nonisolated static func send(_ event: CursorEvent) {
        let sent = ProcessInfo.processInfo.systemUptime
        DispatchQueue.main.async { MainActor.assumeIsolated { shared.handle(event, sent: sent) } }
    }

    /// Run `work` on an element, and show `state` at its center when `worked`
    /// gives true. The read of the frame starts before `work`, because a press can
    /// remove the element. `work` does not wait for the read.
    /// - send: the self-test uses a different one, so no cursor comes to the screen.
    nonisolated static func around<T>(_ state: CursorState, frame: @escaping () -> CGRect?,
                                      send: @escaping (CursorEvent) -> Void = { AgentCursor.send($0) },
                                      work: () -> T, worked: (T) -> Bool) -> T {
        let started = ProcessInfo.processInfo.systemUptime
        let box = FrameBox()
        frames.async { box.rect = frame() }
        let result = work()
        if worked(result) {
            let finished = ProcessInfo.processInfo.systemUptime
            frames.async {
                guard let r = box.rect else { return }
                send(.did(state, at: CGPoint(x: r.midX, y: r.midY), started: started, finished: finished))
            }
        }
        return result
    }

    /// Only the queue `frames` uses it.
    private final class FrameBox: @unchecked Sendable { var rect: CGRect? }

    // MARK: - Pure

    /// The display of `point` and the point in it, from its bottom left.
    /// - point: global, top-left origin.
    /// - screens: the AppKit frames. The first is the primary display.
    nonisolated static func locate(_ point: CGPoint, screens: [CGRect]) -> (screen: CGRect, local: CGPoint)? {
        guard let primary = screens.first else { return nil }
        let screen = screens.first {
            CGRect(x: $0.minX, y: primary.height - $0.maxY, width: $0.width, height: $0.height).contains(point)
        } ?? primary
        return (screen, CGPoint(x: point.x - screen.minX, y: primary.height - point.y - screen.minY))
    }

    // MARK: - Main thread

    private init() {
        let view = NSView(frame: CGRect(origin: .zero, size: panel.frame.size))
        view.wantsLayer = true
        view.setAccessibilityElement(false)
        panel.contentView = view
        let accent = NSColor(srgbRed: 0.48, green: 0.23, blue: 0.96, alpha: 1).cgColor

        ripple.path = CGPath(ellipseIn: CGRect(x: -22, y: -22, width: 44, height: 44), transform: nil)
        ripple.fillColor = accent.copy(alpha: 0.25)
        ripple.strokeColor = accent
        ripple.lineWidth = 2.5
        ripple.opacity = 0

        let pointer = CAShapeLayer()
        let path = CGMutablePath()
        path.addLines(between: [
            CGPoint(x: 0, y: 0), CGPoint(x: 6.5, y: -21), CGPoint(x: 11, y: -12.5), CGPoint(x: 20, y: -9.5),
        ])
        path.closeSubpath()
        pointer.path = path
        pointer.fillColor = accent
        pointer.strokeColor = .white
        pointer.lineWidth = 2
        pointer.lineJoin = .round
        pointer.shadowOpacity = 0.4
        pointer.shadowRadius = 3
        pointer.shadowOffset = CGSize(width: 0, height: -1)

        cursor.opacity = 0
        cursor.addSublayer(ripple)
        cursor.addSublayer(pointer)
        for label in CursorState.labels {
            let badge = Self.makeBadge(Self.textWidth(label), accent)
            badges[label] = badge
            cursor.addSublayer(badge)
        }
        // Now, so the first action on each display does not draw.
        drawForDisplays()
        setScale(NSScreen.screens.first?.backingScaleFactor ?? 2)
        view.layer?.addSublayer(cursor)
        NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { _ in
            MainActor.assumeIsolated {
                AgentCursor.shared.drawForDisplays()
                AgentCursor.shared.displaysChanged = true
                if AgentCursor.shared.displayed != .hidden {
                    AgentCursor.shared.place(nil, ProcessInfo.processInfo.systemUptime)
                }
            }
        }
    }

    private static let font = NSFont.systemFont(ofSize: 11, weight: .semibold)

    private static func textWidth(_ label: String) -> CGFloat {
        ceil((label as NSString).size(withAttributes: [.font: font]).width) + 16
    }

    private static func makeText(_ label: String, _ scale: CGFloat) -> CATextLayer {
        let text = CATextLayer()
        text.string = label
        text.font = font
        text.fontSize = 11
        text.alignmentMode = .center
        text.foregroundColor = .white
        text.frame = CGRect(x: 0, y: 2, width: textWidth(label), height: 15)
        text.contentsScale = scale
        text.isHidden = true
        return text
    }

    private static func makeBadge(_ width: CGFloat, _ color: CGColor) -> CALayer {
        let badge = CALayer()
        badge.frame = CGRect(x: 18, y: -42, width: width, height: 20)
        badge.cornerRadius = 10
        badge.backgroundColor = color
        badge.opacity = 0
        return badge
    }

    /// Draw the labels for each display that is connected.
    private func drawForDisplays() {
        for screen in NSScreen.screens { draw(screen.backingScaleFactor) }
    }

    /// Draw each label for `scale`. It does nothing the second time.
    func draw(_ scale: CGFloat) {
        guard texts[scale] == nil else { return }
        withNoActions {
            texts[scale] = badges.map { label, badge in
                let text = Self.makeText(label, scale)
                badge.addSublayer(text)
                text.displayIfNeeded()
                return text
            }
        }
    }

    private func setScale(_ scale: CGFloat) {
        draw(scale)
        withNoActions {
            for (key, layers) in texts { layers.forEach { $0.isHidden = key != scale } }
        }
    }

    /// For the self-test: no label for `scale` waits for the first action.
    func isDrawn(_ scale: CGFloat) -> Bool {
        guard let layers = texts[scale], layers.count == CursorState.labels.count else { return false }
        return layers.allSatisfy { $0.contents != nil && !$0.needsDisplay() && $0.contentsScale == scale }
    }

    /// For the self-test: the panel, the tip in it, and the scale of the labels.
    var spot: (panel: CGRect, tip: CGPoint, scale: CGFloat) {
        (panel.frame, cursor.position, texts.first { !$0.value.contains(where: \.isHidden) }?.key ?? 0)
    }

    private var still: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    private func handle(_ event: CursorEvent, sent: TimeInterval) {
        let now = ProcessInfo.processInfo.systemUptime
        turn += 1
        if machine.apply(event, sent: sent, now: now) {
            switch event {
            // A scroll with no point goes to the real pointer.
            case .begin(.scrolling, nil): place(CGEvent(source: nil)?.location, now)
            case .begin(_, let point): place(point, now)
            case .did(_, let point, _, _): place(point, now)
            case .end, .stopped: break
            }
            if machine.state(now: now) == .clicking, !still { playRipple(after: max(0, glideEnds - now)) }
        }
        refresh(now)
    }

    /// Show the state of this moment, and come back when it changes by itself.
    private func refresh(_ now: TimeInterval) {
        let state = machine.state(now: now)
        if state != displayed {
            displayed = state
            if state == .hidden { fade() } else { setLabel(state.label) }
        }
        guard let next = machine.nextChange(now: now) else { return }
        let current = turn
        // The small part is for the rounding of the timer.
        DispatchQueue.main.asyncAfter(deadline: .now() + (next - now) + 0.001) { [self] in
            MainActor.assumeIsolated {
                if turn == current { refresh(ProcessInfo.processInfo.systemUptime) }
            }
        }
    }

    private func setLabel(_ label: String) {
        guard let next = badges[label], next !== badge else { return }
        // With no action, or the old label stays during the implicit animation.
        withNoActions {
            badge?.opacity = 0
            next.opacity = 1
        }
        badge = next
    }

    /// Bring the cursor to the screen, and glide to `point` when it is new.
    private func place(_ point: CGPoint?, _ now: TimeInterval) {
        let screens = NSScreen.screens.map { (frame: $0.frame, scale: $0.backingScaleFactor) }
        guard let primary = screens.first?.frame else { return }
        // An action with no point and no earlier point: the center of the primary
        // display.
        position(point ?? lastPoint ?? CGPoint(x: primary.midX, y: primary.midY), screens: screens, now)
        cursor.removeAnimation(forKey: "opacity")
        withNoActions { cursor.opacity = 1 }
        // It does not make the helper active, and it does not move the focus.
        if !panel.isVisible { panel.orderFrontRegardless() }
    }

    /// Move the cursor to `target`. It does not show the panel.
    func position(_ target: CGPoint, screens: [(frame: CGRect, scale: CGFloat)], _ now: TimeInterval) {
        // A second event for the same point does not start the glide again.
        if target != lastPoint || displaysChanged, let (screen, local) = Self.locate(target, screens: screens.map(\.frame)) {
            let sameScreen = panel.frame == screen
            // Only for a different display, never for a step of the glide.
            if !sameScreen { panel.setFrame(screen, display: false) }
            if !sameScreen || displaysChanged { setScale(screens.first { $0.frame == screen }?.scale ?? 2) }
            let glides = lastPoint != nil && panel.isVisible && sameScreen && !still && !displaysChanged
            displaysChanged = false
            let from = cursor.presentation()?.position ?? cursor.position
            withNoActions { cursor.position = local }
            animate("position", from: from, to: local, time: glides ? Self.glideTime : 0)
            glideEnds = glides ? now + Self.glideTime : now
            lastPoint = target
        }
    }

    private func withNoActions(_ body: () -> Void) {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        body()
        CATransaction.commit()
    }

    /// Give one animation to the render server. A time of 0 stops the old one.
    private func animate(_ key: String, from: Any, to: Any, time: TimeInterval) {
        guard time > 0 else { return cursor.removeAnimation(forKey: key) }
        let animation = CABasicAnimation(keyPath: key)
        animation.fromValue = from
        animation.toValue = to
        animation.duration = time
        animation.timingFunction = CAMediaTimingFunction(name: .easeOut)
        cursor.add(animation, forKey: key)
    }

    private func playRipple(after delay: TimeInterval) {
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.2
        scale.toValue = 1
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = Self.rippleTime
        group.beginTime = ripple.convertTime(CACurrentMediaTime(), from: nil) + delay
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        ripple.add(group, forKey: "ripple")
    }

    private func fade() {
        withNoActions { cursor.opacity = 0 }
        animate("opacity", from: 1, to: 0, time: still ? 0 : Self.fadeTime)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.fadeTime) { [self] in
            MainActor.assumeIsolated { if displayed == .hidden { panel.orderOut(nil) } }
        }
    }
}
