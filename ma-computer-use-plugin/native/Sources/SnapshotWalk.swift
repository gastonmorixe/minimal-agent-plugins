import CoreGraphics
import Foundation

/// What an element is. Read this first: it decides what else can be read.
struct SnapshotKind {
    var role: String
    var subrole: String?

    var secure: Bool { SecureField.isSecure(role: role, subrole: subrole) }
}

/// The reads of a `snapshot`. The helper reads Accessibility. The tests read
/// synthetic nodes.
protocol SnapshotSource {
    associatedtype Element
    /// nil: the role could not be read, or the app did not answer for the
    /// subrole. Then nobody knows if the element is secure.
    func kind(_ e: Element) -> SnapshotKind?
    func frame(_ e: Element) -> CGRect?
    func title(_ e: Element) -> String?
    func description(_ e: Element) -> String?
    func help(_ e: Element) -> String?
    /// The walk never calls this for a secure element.
    func value(_ e: Element) -> String?
    /// The raw value of a secure element, only for the compare in
    /// `SecureField.label`. A read that is not certain must give `failed`.
    func secret(_ e: Element) -> SecureField.Read
    func isEnabled(_ e: Element) -> Bool
    func actions(_ e: Element) -> [String]
    /// nil: the read failed, so a part of the tree is not known.
    func children(_ e: Element) -> [Element]?
    /// The verdict with the parents. It costs many reads, so the walk calls it
    /// one time at most, for the root.
    func rootVerdict(_ e: Element) -> SecureField.Verdict
    func isSame(_ a: Element, _ b: Element) -> Bool
    /// Make a Registry handle.
    func handle(_ e: Element) -> String
}

/// The rules of the tree walk of a compact `snapshot` (Wave 1A): what to read,
/// what to count and when to stop. All reads go through `SnapshotSource`.
enum SnapshotWalk {
    struct Options {
        var mode: SnapshotFormat.Mode = .interactive
        /// The screen area. nil: read the nodes out of it too.
        var screen: CGRect?
        var includeMenuBar = false
        /// The limit of on-screen nodes.
        var maxNodes = 2_000
        var maxDepth = 20
        /// The limit of all elements, on the screen or not.
        var maxVisits = 6_000
        /// The root is not the app, so it can be inside a secure element.
        var checkRoot = false
    }

    struct Result {
        /// nil: there is no tree, and `error` gives the reason.
        var root: SnapshotFormat.Node?
        var error: String?
        /// The nodes that count for `maxNodes`.
        var nodeCount: Int
        var visits: Int
        /// The tree is not complete.
        var stopped: Bool
        /// Off-screen elements that were not read, and their children too.
        var skipped: Int
        var focus: SnapshotFormat.Focus?
    }

    /// - Parameters:
    ///   - focused: The focused element of the app, read one time by the caller.
    ///   - expired: True when the time is used. The walk asks before each read.
    static func run<S: SnapshotSource>(_ root: S.Element, source: S, focused: S.Element?,
                                       options: Options, expired: @escaping () -> Bool) -> Result {
        let walker = Walker(source: source, focused: focused, options: options, expired: expired)
        let verdict = options.checkRoot ? walker.ask { source.rootVerdict(root) } ?? .unreadable : .plain
        let error = rootError(verdict)
        // A focused element with an unreadable kind has a focus with no role.
        let focus = error != nil ? nil : focused.map { f in
            let kind = walker.ask { source.kind(f) }
            return SnapshotFormat.Focus(role: kind?.role, secure: kind?.secure ?? false)
        }
        let node = error != nil ? nil
            : walker.enter(root).flatMap { walker.read(root, $0, depth: 0, inWeb: false) }
        return Result(root: node, error: node == nil ? error ?? rootError(.unreadable) : nil,
                      nodeCount: walker.nodeCount, visits: walker.visits, stopped: walker.stopped,
                      skipped: walker.skipped, focus: focus)
    }

    /// The error for a root that must not be read, else nil. A secure root is
    /// permitted: its line shows `[redacted]`, and its children are not read.
    private static func rootError(_ verdict: SecureField.Verdict) -> String? {
        switch verdict {
        case .plain, .secure: return nil
        case .insideSecure: return "the target is inside a secure (password) field, so there is no snapshot."
        case .unreadable: return "the app did not answer, so there is no snapshot. Try again."
        }
    }

    /// Off-screen content that is not read, for example the rows of a long
    /// table. Single controls are not read either. All other roles are read,
    /// because an off-screen parent can have children on the screen.
    private static let skippedRoles: Set<String> = [
        "AXRow", "AXCell", "AXColumn", "AXStaticText", "AXImage", "AXHeading",
    ]

    private static func isSkippedOffScreen(_ role: String) -> Bool {
        skippedRoles.contains(role) || SnapshotFormat.isOperable(role: role, actions: [], inWeb: true)
    }

    private final class Walker<S: SnapshotSource> {
        let source: S
        let focused: S.Element?
        let options: Options
        let expired: () -> Bool
        var nodeCount = 0
        var visits = 0
        var stopped = false
        var skipped = 0
        /// A limit is reached: no more reads.
        private var halted = false

        init(source: S, focused: S.Element?, options: Options, expired: @escaping () -> Bool) {
            self.source = source
            self.focused = focused
            self.options = options
            self.expired = expired
        }

        private func halt() {
            halted = true
            stopped = true
        }

        /// One read, or nil when the time is used. So a slow app can be late
        /// by one read only.
        func ask<T>(_ read: () -> T?) -> T? {
            if !halted && expired() { halt() }
            return halted ? nil : read()
        }

        /// Visit an element. With no role, nothing else of it is read.
        func enter(_ e: S.Element) -> SnapshotKind? {
            if halted { return nil }
            guard visits < options.maxVisits else { halt(); return nil }
            visits += 1
            let kind = ask { source.kind(e) }
            if kind == nil { stopped = true }
            return kind
        }

        func read(_ e: S.Element, _ kind: SnapshotKind, depth: Int, inWeb: Bool) -> SnapshotFormat.Node? {
            if SnapshotFormat.isChrome(kind.role, mode: options.mode, includeMenuBar: options.includeMenuBar) {
                return nil
            }
            let box = ask { source.frame(e) }
            if let box, let screen = options.screen, !SnapshotFormat.isOnScreen(box, screen) {
                let hasArea = box.width > 0 && box.height > 0
                if depth > 0 && hasArea && SnapshotWalk.isSkippedOffScreen(kind.role) {
                    skipped += 1
                    return nil
                }
            } else {
                guard nodeCount < options.maxNodes else { halt(); return nil }
                nodeCount += 1
            }

            var n = SnapshotFormat.Node(role: kind.role, subrole: kind.subrole, bbox: box, secure: kind.secure)
            let interactive = options.mode == .interactive
            if interactive { n.actions = ask { source.actions(e) } ?? [] }
            let operable = SnapshotFormat.isOperable(role: n.role, actions: n.actions, inWeb: inWeb)
            let secret: SecureField.Read = kind.secure ? ask { source.secret(e) } ?? .failed : .absent
            func text(_ read: () -> String?) -> String? {
                SecureField.label(ask(read), secret: secret, kind.secure ? .secure : .plain)
            }
            n.title = text { source.title(e) }
            n.description = text { source.description(e) }
            if operable, (n.title ?? "").isEmpty, (n.description ?? "").isEmpty {
                n.help = text { source.help(e) }
            }
            if !kind.secure { n.value = ask { source.value(e) } }
            if interactive && operable { n.enabled = ask { source.isEnabled(e) } ?? true }
            n.focused = focused.map { source.isSame($0, e) } ?? false
            // The time ended in this node: its line could be wrong.
            if halted { return nil }

            if !kind.secure {
                let answer = ask { source.children(e) }
                if answer == nil { stopped = true }
                let kids = answer ?? []
                if depth < options.maxDepth {
                    n.children = read(kids, of: kind.role, depth: depth + 1, inWeb: inWeb || kind.role == "AXWebArea")
                } else if !kids.isEmpty {
                    stopped = true
                }
            }
            // Only a node that can get a line uses a place in the Registry.
            if interactive, operable || SnapshotFormat.isWindow(n),
               SnapshotFormat.isVisible(n, screen: options.screen) {
                n.el = source.handle(e)
            }
            return n
        }

        private func read(_ kids: [S.Element], of parent: String, depth: Int, inWeb: Bool) -> [SnapshotFormat.Node] {
            var nodes: [SnapshotFormat.Node] = []
            // A table gives its cells two times: in the rows and in the columns.
            let isTable = parent == "AXTable" || parent == "AXOutline"
            var hasRow = false
            var columns: [(S.Element, SnapshotKind)] = []
            for kid in kids {
                if halted { break }
                guard let kind = enter(kid) else { continue }
                if isTable && kind.role == "AXColumn" { columns.append((kid, kind)); continue }
                if kind.role == "AXRow" { hasRow = true }
                if let n = read(kid, kind, depth: depth, inWeb: inWeb) { nodes.append(n) }
            }
            if !hasRow {
                nodes += columns.compactMap { halted ? nil : read($0.0, $0.1, depth: depth, inWeb: inWeb) }
            }
            return nodes
        }
    }
}
