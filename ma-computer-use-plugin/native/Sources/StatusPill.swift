import AppKit
import CoreText
import QuartzCore

// What the status icon draws: the pill, and the sign and the label of each state.

/// What the pill is made of.
enum PillMaterial: Equatable {
    /// `NSGlassEffectView`, macOS 26 or newer.
    case regular, tinted, clear
    /// `NSVisualEffectView`, for an older macOS. All styles look the same there.
    case effect
    /// An opaque violet, for Reduce Transparency and Increase Contrast.
    case solid

    /// The helper has glass: a macOS with it, and an SDK with it at the build.
    static var hasGlass: Bool {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) { return true }
        #endif
        return false
    }

    /// Readable text comes before the style of the user.
    init(_ style: BadgeStyle, solid: Bool, glass: Bool) {
        switch style {
        case _ where solid: self = .solid
        case _ where !glass: self = .effect
        case .regular: self = .regular
        case .tinted: self = .tinted
        case .clear: self = .clear
        }
    }

    /// The opacity of the dark layer between the glass and the text. Without it, the
    /// white text is not readable over a white window.
    var dim: CGFloat {
        switch self {
        case .regular: return 0.37
        case .tinted: return 0.55
        case .clear: return 0.48
        case .effect: return 0.32
        case .solid: return 0
        }
    }

    /// The color of that layer. In a window that is not key, macOS shows almost nothing
    /// of `tintColor`.
    var film: CGColor {
        self == .tinted ? StatusLabel.rgb(0.33, 0.16, 0.67, dim) : StatusLabel.rgb(0.07, 0.05, 0.12, dim)
    }

    /// Make the pill, with `content` in it. A change of its frame changes the frame of
    /// `content` too.
    @MainActor func makePill(height: CGFloat, contrast: Bool, content: NSView) -> NSView {
        let pill = makeGlass(height: height, content: content)
            ?? (self == .solid ? Self.makeSolid(height: height, contrast: contrast) : Self.makeEffect(height: height))
        content.layer?.backgroundColor = film
        content.frame = pill.bounds
        content.autoresizingMask = [.width, .height]
        pill.addSubview(content)
        pill.wantsLayer = true
        pill.setAccessibilityElement(false)
        return pill
    }

    @MainActor private func makeGlass(height: CGFloat, content: NSView) -> NSView? {
        // An older SDK does not have the class.
        #if compiler(>=6.2)
        guard #available(macOS 26.0, *), [.regular, .tinted, .clear].contains(self) else { return nil }
        let glass = NSGlassEffectView()
        glass.style = self == .clear ? .clear : .regular
        // Larger than half the height: a true capsule.
        glass.cornerRadius = 999
        if self == .tinted { glass.tintColor = NSColor(srgbRed: 0.42, green: 0.22, blue: 0.86, alpha: 0.30) }
        glass.contentView = NSView()
        // The end of the glass is not a half circle, so a true capsule cuts it. The thin
        // border replaces the light on the edge that the cut removes.
        let clip = NSView(frame: CGRect(x: 0, y: 0, width: 100, height: height))
        clip.wantsLayer = true
        clip.layer?.cornerRadius = height / 2
        clip.layer?.masksToBounds = true
        clip.layer?.borderWidth = 1
        clip.layer?.borderColor = StatusLabel.rgb(1, 1, 1, self == .clear ? 0.34 : 0.22)
        glass.frame = clip.bounds.insetBy(dx: -3, dy: -3)
        glass.autoresizingMask = [.width, .height]
        clip.addSubview(glass)
        return clip
        #else
        return nil
        #endif
    }

    @MainActor private static func makeSolid(height: CGFloat, contrast: Bool) -> NSView {
        let view = NSView()
        view.wantsLayer = true
        view.layer?.backgroundColor = StatusLabel.rgb(0.10, 0.07, 0.17)
        view.layer?.cornerRadius = height / 2
        view.layer?.borderWidth = contrast ? 3 : 1
        view.layer?.borderColor = StatusLabel.rgb(1, 1, 1, contrast ? 1 : 0.18)
        return view
    }

    @MainActor private static func makeEffect(height: CGFloat) -> NSView {
        let view = NSVisualEffectView()
        view.material = .hudWindow
        view.blendingMode = .behindWindow
        // Not the state of the window: the panel is never active.
        view.state = .active
        view.appearance = NSAppearance(named: .vibrantDark)
        let r = height / 2
        let mask = NSImage(size: CGSize(width: height + 1, height: height), flipped: false) { rect in
            NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
            return true
        }
        mask.capInsets = NSEdgeInsets(top: r - 0.5, left: r, bottom: r - 0.5, right: r)
        mask.resizingMode = .stretch
        view.maskImage = mask
        return view
    }
}

/// The content of one state: the round sign and the label, as one picture that is drawn
/// for the pixels of the screen.
final class StatusLabel: NSView {
    // The pill is a capsule. The center of the sign is the center of its left end, so the
    // gap is the same at the top, at the bottom and at the left.
    static let height: CGFloat = 56, gap: CGFloat = 8
    static let center = CGPoint(x: height / 2, y: height / 2)
    static let signRadius = height / 2 - gap
    static let textGap: CGFloat = 12, rightGap: CGFloat = 22
    /// The pixels in one point of the picture of a symbol.
    private static let zoom: CGFloat = 16

    let width: CGFloat
    private let picture = CALayer()
    private let state: StatusState
    private let line: CTLine
    private let capHeight: CGFloat
    /// The bounds of the drawn pixels of the label, from its origin.
    private let ink: CGRect
    private let symbol: (picture: CGImage, offset: CGPoint)?
    /// For each scale. A second show then only selects.
    private var pictures: [CGFloat: CGImage] = [:]

    init(_ state: StatusState) {
        self.state = state
        let base = NSFont.systemFont(ofSize: 21, weight: .semibold)
        let font = base.fontDescriptor.withDesign(.rounded).flatMap { NSFont(descriptor: $0, size: 21) } ?? base
        line = CTLineCreateWithAttributedString(NSAttributedString(string: state.label, attributes: [
            .font: font, .foregroundColor: NSColor.white,
        ]))
        ink = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        capHeight = font.capHeight
        let image = NSImage(systemSymbolName: state.symbol, accessibilityDescription: nil)?
            .withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize: 19, weight: .semibold)
                .applying(NSImage.SymbolConfiguration(paletteColors: [Self.colors(state).symbol])))
        symbol = image.flatMap(Self.symbolPicture)
        width = ceil(Self.height - Self.gap + Self.textGap + ink.width + Self.rightGap)
        super.init(frame: CGRect(x: 0, y: 0, width: width, height: Self.height))
        wantsLayer = true
        setAccessibilityElement(false)
        picture.anchorPoint = .zero
        layer?.addSublayer(picture)
    }

    required init?(coder: NSCoder) { nil }

    static func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor {
        CGColor(srgbRed: r, green: g, blue: b, alpha: a)
    }

    /// The top and the bottom color of the round sign, and its symbol color.
    private static func colors(_ state: StatusState) -> (top: CGColor, bottom: CGColor, symbol: NSColor) {
        switch state {
        // The violet of `AgentCursor`.
        case .engaged: return (rgb(0.64, 0.42, 1), rgb(0.42, 0.17, 0.92), .white)
        case .hidden, .ready: return (rgb(0.42, 0.36, 0.60), rgb(0.30, 0.25, 0.46), .white)
        case .paused: return (rgb(1, 0.80, 0.40), rgb(0.97, 0.62, 0.18), NSColor(srgbRed: 0.18, green: 0.10, blue: 0.02, alpha: 1))
        case .inputOff: return (rgb(0.46, 0.44, 0.50), rgb(0.33, 0.31, 0.37), .white)
        }
    }

    private static func context(_ w: Int, _ h: Int) -> CGContext? {
        CGColorSpace(name: CGColorSpace.sRGB).flatMap {
            CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: $0,
                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        }
    }

    /// The picture of a symbol, and the center of its drawn pixels from the center of
    /// the picture. The margins of an SF Symbol are not equal.
    private static func symbolPicture(_ image: NSImage) -> (CGImage, CGPoint)? {
        let size = image.size, w = Int(size.width * zoom), h = Int(size.height * zoom)
        guard let context = context(w, h), let data = context.data else { return nil }
        context.scaleBy(x: zoom, y: zoom)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        image.draw(in: CGRect(origin: .zero, size: size))
        NSGraphicsContext.restoreGraphicsState()
        var x0 = w, x1 = -1, y0 = h, y1 = -1
        for y in 0..<h {
            for x in 0..<w where data.load(fromByteOffset: y * context.bytesPerRow + x * 4 + 3, as: UInt8.self) > 127 {
                x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y)
            }
        }
        guard x1 >= 0, let picture = context.makeImage() else { return nil }
        // The first row of the data is the top of the image.
        return (picture, CGPoint(x: CGFloat(x0 + x1 + 1) / 2 / zoom - size.width / 2,
                                 y: size.height / 2 - CGFloat(y0 + y1 + 1) / 2 / zoom))
    }

    /// Draw for `scale`, the pixels in one point of the large form. It shows nothing, and
    /// it does nothing the second time.
    func prepare(_ scale: CGFloat) {
        guard pictures[scale] == nil,
              let context = Self.context(Int(ceil(width * scale)), Int(ceil(Self.height * scale))),
              let space = CGColorSpace(name: CGColorSpace.sRGB) else { return }
        context.scaleBy(x: scale, y: scale)
        let look = Self.colors(state), c = Self.center, r = Self.signRadius
        context.saveGState()
        context.addEllipse(in: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r))
        context.clip()
        if let gradient = CGGradient(colorsSpace: space, colors: [look.top, look.bottom] as CFArray, locations: nil) {
            context.drawLinearGradient(gradient, start: CGPoint(x: c.x, y: c.y + r), end: CGPoint(x: c.x, y: c.y - r), options: [])
        }
        context.restoreGState()
        if let symbol {
            let size = CGSize(width: CGFloat(symbol.picture.width) / Self.zoom, height: CGFloat(symbol.picture.height) / Self.zoom)
            context.interpolationQuality = .high
            context.draw(symbol.picture, in: CGRect(x: c.x - symbol.offset.x - size.width / 2, y: c.y - symbol.offset.y - size.height / 2,
                                                    width: size.width, height: size.height))
        }
        // The middle of a capital letter is on the line of the sign. The base line is on a
        // full pixel, for a sharp text.
        let base = ((c.y - capHeight / 2) * scale).rounded() / scale
        context.textPosition = CGPoint(x: Self.height - Self.gap + Self.textGap - ink.minX, y: base)
        CTLineDraw(line, context)
        pictures[scale] = context.makeImage()
    }

    func isPrepared(_ scale: CGFloat) -> Bool { pictures[scale] != nil }

    /// Show the picture for `scale`. The caller turns off the implicit animations.
    func use(_ scale: CGFloat) {
        prepare(scale)
        guard let image = pictures[scale] else { return }
        picture.contentsScale = scale
        picture.bounds = CGRect(x: 0, y: 0, width: CGFloat(image.width) / scale, height: CGFloat(image.height) / scale)
        picture.contents = image
    }

    /// For the self-test: the scale of the visible picture.
    var scale: CGFloat { picture.contentsScale }
}
