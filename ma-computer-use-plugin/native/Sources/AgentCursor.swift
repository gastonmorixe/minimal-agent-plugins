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

    init(size: CGSize) {
        super.init(contentRect: CGRect(origin: .zero, size: size), styleMask: Self.style,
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
    }
}

@MainActor
final class AgentCursor {
    enum Action {
        case move, click, typing
    }

    static let glideTime: TimeInterval = 0.14
    static let rippleTime: TimeInterval = 0.26
    /// The time with no action before the cursor fades out.
    static let idleTime: TimeInterval = 4
    static let fadeTime: TimeInterval = 0.4
    nonisolated static let size = CGSize(width: 150, height: 100)
    /// The tip of the pointer in the panel, from the bottom left.
    nonisolated static let tip = CGPoint(x: 40, y: 60)

    private static let shared = AgentCursor()
    /// Reads the frame of an element with no wait for the input.
    private nonisolated static let frames = DispatchQueue(label: "dev.example.computeruse.cursor")
    private nonisolated static let typingGate = CursorThrottle(interval: 0.25)

    private let panel = AgentCursorPanel(size: AgentCursor.size)
    private let ripple = CAShapeLayer()
    private let badge = CALayer()
    private let badgeText = CATextLayer()
    private var shown = false
    /// Changes with each action, so an old timer does nothing.
    private var turn = 0

    // MARK: - Calls from any thread

    /// Glide to `point` (global, top-left origin). A click also shows a ripple.
    nonisolated static func show(_ action: Action, at point: CGPoint) {
        DispatchQueue.main.async { MainActor.assumeIsolated { shared.present(action, at: point) } }
    }

    /// Show the typing badge at the last point. It gets no text.
    nonisolated static func typing() {
        guard typingGate.pass(now: ProcessInfo.processInfo.systemUptime) else { return }
        DispatchQueue.main.async { MainActor.assumeIsolated { shared.present(.typing, at: nil) } }
    }

    /// Run `work`, and show `action` at the center of a frame when it gives true.
    /// The read of the frame starts before `work`, because a press can remove the
    /// element. `work` does not wait for the read.
    nonisolated static func around<T>(_ action: Action, frame: @escaping () -> CGRect?,
                                      work: () -> T, worked: (T) -> Bool) -> T {
        let box = FrameBox()
        frames.async { box.rect = frame() }
        let result = work()
        if worked(result) {
            frames.async {
                if let r = box.rect { show(action, at: CGPoint(x: r.midX, y: r.midY)) }
            }
        }
        return result
    }

    /// Only the queue `frames` uses it.
    private final class FrameBox: @unchecked Sendable { var rect: CGRect? }

    // MARK: - Pure

    /// The origin of the panel in AppKit coordinates (bottom-left origin of the
    /// primary display) that puts the tip at `point` (top-left origin).
    nonisolated static func panelOrigin(for point: CGPoint, primaryHeight: CGFloat) -> CGPoint {
        CGPoint(x: point.x - tip.x, y: primaryHeight - point.y - tip.y)
    }

    // MARK: - Main thread

    private init() {
        let view = NSView(frame: CGRect(origin: .zero, size: Self.size))
        view.wantsLayer = true
        view.setAccessibilityElement(false)
        panel.contentView = view
        let accent = NSColor(srgbRed: 0.48, green: 0.23, blue: 0.96, alpha: 1).cgColor

        ripple.path = CGPath(ellipseIn: CGRect(x: -22, y: -22, width: 44, height: 44), transform: nil)
        ripple.position = Self.tip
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
        pointer.position = Self.tip
        pointer.fillColor = accent
        pointer.strokeColor = .white
        pointer.lineWidth = 2
        pointer.lineJoin = .round
        pointer.shadowOpacity = 0.4
        pointer.shadowRadius = 3
        pointer.shadowOffset = CGSize(width: 0, height: -1)

        badge.frame = CGRect(x: Self.tip.x + 18, y: Self.tip.y - 42, width: 62, height: 20)
        badge.cornerRadius = 10
        badge.backgroundColor = accent
        badge.opacity = 0
        badgeText.string = "typing..."
        badgeText.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        badgeText.fontSize = 11
        badgeText.alignmentMode = .center
        badgeText.foregroundColor = .white
        badgeText.frame = CGRect(x: 0, y: 2, width: 62, height: 15)
        badge.addSublayer(badgeText)

        for layer in [ripple, pointer, badge] { view.layer?.addSublayer(layer) }
    }

    private func present(_ action: Action, at point: CGPoint?) {
        guard let primary = NSScreen.screens.first?.frame else { return }
        turn += 1
        let current = turn
        let still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        badgeText.contentsScale = NSScreen.screens.map(\.backingScaleFactor).max() ?? 2
        badge.opacity = action == .typing ? 1 : 0

        // Typing with no earlier point: the center of the primary display.
        let target = point ?? (shown ? nil : CGPoint(x: primary.midX, y: primary.midY))
        if let target {
            let origin = Self.panelOrigin(for: target, primaryHeight: primary.height)
            let glides = shown && panel.isVisible && !still
            NSAnimationContext.runAnimationGroup { context in
                // A duration of 0 also stops a glide that runs.
                context.duration = glides ? Self.glideTime : 0
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().setFrame(CGRect(origin: origin, size: Self.size), display: true)
            }
            shown = true
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0
            panel.animator().alphaValue = 1
        }
        // It does not make the helper active, and it does not move the focus.
        panel.orderFrontRegardless()
        if action == .click, !still { playRipple() }

        DispatchQueue.main.asyncAfter(deadline: .now() + Self.idleTime) { [self] in
            MainActor.assumeIsolated { if turn == current { fade(current, still: still) } }
        }
    }

    private func playRipple() {
        let scale = CABasicAnimation(keyPath: "transform.scale")
        scale.fromValue = 0.2
        scale.toValue = 1
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 1
        fade.toValue = 0
        let group = CAAnimationGroup()
        group.animations = [scale, fade]
        group.duration = Self.rippleTime
        group.beginTime = ripple.convertTime(CACurrentMediaTime(), from: nil) + Self.glideTime
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        ripple.add(group, forKey: "ripple")
    }

    private func fade(_ current: Int, still: Bool) {
        NSAnimationContext.runAnimationGroup { context in
            context.duration = still ? 0 : Self.fadeTime
            panel.animator().alphaValue = 0
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.fadeTime) { [self] in
            MainActor.assumeIsolated { if turn == current { panel.orderOut(nil) } }
        }
    }
}

/// Lets one call through in each interval. Thread safe.
final class CursorThrottle: @unchecked Sendable {
    private let interval: TimeInterval
    private let lock = NSLock()
    private var last = -TimeInterval.infinity

    init(interval: TimeInterval) { self.interval = interval }

    func pass(now: TimeInterval) -> Bool {
        lock.withLock {
            guard now - last >= interval else { return false }
            last = now
            return true
        }
    }
}
