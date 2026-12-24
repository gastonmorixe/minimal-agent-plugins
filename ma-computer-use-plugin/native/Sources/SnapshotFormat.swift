import CoreGraphics
import Foundation

/// The compact text of a `snapshot` (Wave 1A). Pure: it makes no AX call and
/// keeps no state, so the self-test can check it with synthetic nodes.
/// `SnapshotWalk` makes the nodes.
///
/// Line rules:
/// 1. One node makes one line. App text is always between `"` characters, with
///    `"`, `\`, newlines and control characters escaped. So app text cannot
///    make a line, a handle such as `[e5]`, a state or the footer.
/// 2. All text that is not between `"` characters comes from this file.
/// 3. The first line names the app. In `interactive`, each window, sheet and
///    dialog has a line, and its controls have an indent below it. The line
///    of a sheet or dialog also has its message, as `text="..."`.
enum SnapshotFormat {
    enum Mode: String {
        /// A readable outline of the content. It gives no handles.
        case text
        /// One line for each element that a user can operate, with its handle.
        case interactive
    }

    struct Node {
        /// The Registry handle. `text` does not use it.
        var el: String?
        var role: String
        var subrole: String?
        var title: String?
        var value: String?
        var description: String?
        /// The tooltip. It is the label only when there is no other one.
        var help: String?
        var bbox: CGRect?
        var enabled = true
        var focused = false
        var actions: [String] = []
        /// The role or the subrole is `AXSecureTextField`.
        var secure = false
        var children: [Node] = []
    }

    struct App {
        var name: String?
        var pid: Int
    }

    /// The element that gets the keys.
    struct Focus {
        /// nil: the element could not be read.
        var role: String?
        var secure = false
    }

    struct Options {
        var mode: Mode = .interactive
        /// The first line. nil: no such line.
        var app: App?
        /// When no line shows the focused node, the footer gives this role.
        var focus: Focus?
        /// The screen area. Nodes out of it get no line. nil: no filter.
        var screen: CGRect?
        var includeMenuBar = false
        /// Add `box=x,y,w,h` to each `interactive` line.
        var boxes = false
        /// The limit of the full output, in UTF-16 units (the JS `length`).
        var maxChars = 24_000
        /// The AX walk did not read the full tree.
        var sourceTruncated = false
        /// Off-screen elements that the walk did not read.
        var skipped = 0
    }

    struct Output {
        var text: String
        var truncated: Bool
        /// Nodes that have a line in `text`.
        var shownNodes: Int
        /// Nodes that lost their line to `maxChars`.
        var hiddenNodes: Int
    }

    static func render(_ root: Node, options: Options = Options()) -> Output {
        var writer = Writer(options: options)
        switch options.mode {
        case .text: writer.text(root, indent: 0, cover: nil)
        case .interactive: writer.interactive(root, indent: 0, cover: nil, inWeb: false)
        }
        return cut(writer.lines, options: options)
    }

    // MARK: - Rules that the walk also uses

    /// True when a user can operate the element. A row is a control in a
    /// native list, but not in a web table.
    static func isOperable(role: String, actions: [String], inWeb: Bool) -> Bool {
        if operableRoles.contains(role) { return true }
        if role == "AXRow" && !inWeb { return true }
        return actions.contains { operableActions.contains($0) }
    }

    /// Elements that get no line, and whose children get none.
    static func isChrome(_ role: String, mode: Mode, includeMenuBar: Bool) -> Bool {
        switch role {
        case "AXMenuBar", "AXMenuBarItem": return !includeMenuBar
        case "AXScrollBar": return true
        case "AXToolbar": return mode == .text
        default: return false
        }
    }

    static func isWindow(_ n: Node) -> Bool { windowName(n) != nil }

    static func isOnScreen(_ box: CGRect, _ screen: CGRect) -> Bool {
        box.width > 0 && box.height > 0 && box.intersects(screen)
    }

    /// A node with an empty or off-screen frame stays when a descendant is on
    /// the screen.
    static func isVisible(_ n: Node, screen: CGRect?) -> Bool {
        guard let screen, let box = n.bbox else { return true }
        return isOnScreen(box, screen) || hasVisibleDescendant(n, screen)
    }

    private static func hasVisibleDescendant(_ n: Node, _ screen: CGRect) -> Bool {
        n.children.contains { c in
            if let box = c.bbox, isOnScreen(box, screen) { return true }
            return hasVisibleDescendant(c, screen)
        }
    }

    // MARK: - Roles

    private static let editableRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSecureTextField", "AXSearchField", "AXComboBox",
    ]
    private static let toggleRoles: Set<String> = [
        "AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle",
    ]
    /// Each of these is one control. A row, a cell or a group is not here: it
    /// can hold other controls.
    private static let operableRoles: Set<String> = editableRoles.union(toggleRoles).union([
        "AXButton", "AXLink", "AXPopUpButton", "AXMenuButton", "AXMenuItem", "AXMenuBarItem",
        "AXSlider", "AXIncrementor", "AXDisclosureTriangle", "AXColorWell", "AXDateField",
        "AXTimeField", "AXDateTimeArea", "AXTab", "AXDockItem",
    ])
    /// `AXShowMenu`, `AXRaise` and `AXScrollToVisible` are not here: almost
    /// each element has them.
    private static let operableActions: Set<String> = [
        "AXPress", "AXOpen", "AXPick", "AXIncrement", "AXDecrement",
    ]
    /// Content that repeats a parent when the parent has the same text.
    private static let repeatableRoles: Set<String> = [
        "AXStaticText", "AXImage", "AXLink", "AXHeading", "AXGroup",
    ]
    /// Content that is never a control of its own in a single control.
    private static let passiveRoles: Set<String> = ["AXStaticText", "AXImage"]
    /// A native dialog is a window, and a web dialog is a group.
    private static let dialogSubroles: Set<String> = [
        "AXDialog", "AXSystemDialog", "AXApplicationDialog", "AXApplicationAlertDialog",
    ]
    /// The short names of common roles. Other roles stay as they are.
    private static let shortNames: Set<String> = operableRoles.union([
        "AXStaticText", "AXImage", "AXHeading", "AXGroup", "AXToolbar", "AXTable", "AXList",
        "AXOutline", "AXRow", "AXCell", "AXTabGroup", "AXWebArea", "AXApplication", "AXMenu",
        "AXMenuBar", "AXScrollArea", "AXSplitGroup",
    ])

    private static func isSecure(_ n: Node) -> Bool { n.secure || n.role == "AXSecureTextField" }

    private static func windowName(_ n: Node) -> String? {
        if let s = n.subrole, dialogSubroles.contains(s) { return "dialog" }
        switch n.role {
        case "AXWindow": return "window"
        case "AXSheet": return "sheet"
        case "AXDialog": return "dialog"
        default: return nil
        }
    }

    // MARK: - Lines

    /// The limit of a text in a `text` line, and of a cover.
    private static let textLimit = 2_000
    /// The limit of the message in the `interactive` line of a dialog.
    private static let messageLimit = 500

    private struct Line {
        var body: String
        var indent: Int
        var nodes = 1
        /// Equal lines one after the other become one line with a count.
        var canMerge = false
        var focused = false
        /// A window line of `interactive`: not a control.
        var isWindow = false

        var text: String {
            String(repeating: "  ", count: indent) + body + (nodes > 1 ? " x\(nodes)" : "")
        }
    }

    /// The text that an ancestor line shows, to find a child that repeats it.
    private struct Cover {
        /// With one space at each end, to compare full words.
        private let text: String
        /// true: the child can repeat a part (a link and its text).
        /// false: only a direct static text child with the same text.
        let parts: Bool

        /// nil when there is no text. Text after `textLimit` is not in the
        /// line, so it does not cover a child.
        init?(_ texts: [String?], parts: Bool) {
            let shown = texts.compactMap { $0.map(Self.shown) }.filter { !$0.isEmpty }
            if shown.isEmpty { return nil }
            text = " \(shown.joined(separator: " ")) "
            self.parts = parts
        }

        func has(_ part: String) -> Bool {
            let p = " \(Self.shown(part)) "
            return parts ? text.contains(p) : text == p
        }

        private static func shown(_ s: String) -> String { normalize(fit(s, limit: textLimit).shown) }
    }

    private struct Writer {
        let options: Options
        var lines: [Line] = []
        private var mergeAllowed = false

        init(options: Options) { self.options = options }

        private mutating func add(_ line: Line) {
            if line.canMerge, mergeAllowed, let last = lines.last, last.canMerge,
               last.indent == line.indent, last.body == line.body {
                lines[lines.count - 1].nodes += 1
                return
            }
            lines.append(line)
            mergeAllowed = true
        }

        private func isSkipped(_ n: Node) -> Bool {
            isChrome(n.role, mode: options.mode, includeMenuBar: options.includeMenuBar)
        }

        mutating func text(_ n: Node, indent: Int, cover: Cover?) {
            if isSkipped(n) { return }
            // Do not join equal cells of two rows.
            if n.role == "AXRow" { mergeAllowed = false }
            var childIndent = indent
            var childCover = cover?.parts == true ? cover : nil

            let isStatic = n.role == "AXStaticText" && !isSecure(n)
            let label = SnapshotFormat.label(n, derive: n.role == "AXHeading" || n.role == "AXLink")
            let value = valuePart(n, label: label, limit: textLimit)
            if isVisible(n, screen: options.screen), label != nil || value != nil {
                let repeats = value == nil && repeatableRoles.contains(n.role)
                    && (isStatic || cover?.parts == true)
                    && label.map { cover?.has($0.text) ?? false } ?? false
                if !repeats {
                    var parts = isStatic ? [] : [name(n)]
                    if let label { parts.append(quote(label, limit: textLimit)) }
                    if let value { parts.append(value) }
                    if let state = toggleState(n) { parts.append(state) }
                    if n.focused { parts.append("focused") }
                    add(Line(body: parts.joined(separator: " "), indent: indent,
                             canMerge: isStatic, focused: n.focused))
                    if !isStatic { childIndent = min(indent + 1, 10) }
                    childCover = Cover([label?.text, editableRoles.contains(n.role) ? n.value : nil],
                                       parts: operableRoles.contains(n.role) || n.role == "AXHeading")
                }
            }
            if isSecure(n) { return }
            for c in contentChildren(n) { text(c, indent: childIndent, cover: childCover) }
        }

        mutating func interactive(_ n: Node, indent: Int, cover: Cover?, inWeb: Bool) {
            if isSkipped(n) { return }
            var childIndent = indent
            var childCover = cover
            let window = isWindow(n)
            if window || isOperable(role: n.role, actions: n.actions, inWeb: inWeb),
               isVisible(n, screen: options.screen) {
                let label = SnapshotFormat.label(n, derive: !window && !editableRoles.contains(n.role))
                // WebKit gives the action of a link also to the text in it.
                let repeats = passiveRoles.contains(n.role)
                    && cover.map { c in label.map { c.has($0.text) } ?? true } ?? false
                let separator = n.role == "AXMenuItem" && label == nil && !n.enabled
                if !repeats && !separator {
                    let message = window ? dialogMessage(n, label: label, screen: options.screen, inWeb: inWeb) : nil
                    add(Line(body: control(n, label: label, message: message), indent: indent,
                             focused: n.focused, isWindow: window))
                    if window { childIndent = min(indent + 1, 10) }
                    // A text or an image in a row or a group can have an
                    // action of its own, so these do not cover it.
                    if operableRoles.contains(n.role) { childCover = Cover([label?.text], parts: true) }
                }
            }
            if isSecure(n) { return }
            for c in contentChildren(n) {
                interactive(c, indent: childIndent, cover: childCover, inWeb: inWeb || n.role == "AXWebArea")
            }
        }

        private func control(_ n: Node, label: Label?, message: Label?) -> String {
            var parts = [name(n)]
            if let label { parts.append(quote(label, limit: 80)) }
            if let el = n.el { parts.append("[\(el)]") }
            if let state = toggleState(n) { parts.append(state) }
            if !n.enabled { parts.append("disabled") }
            if n.focused { parts.append("focused") }
            if let value = valuePart(n, label: label, limit: 80) { parts.append(value) }
            // The description of a secure field can hold its value.
            if !isSecure(n), let d = clean(n.description), let label,
               Cover([label.text], parts: true)?.has(d) != true {
                parts.append("desc=\(quote(d, limit: 80))")
            }
            // `AXPress` is the usual action, so give only the others.
            if !n.actions.contains("AXPress"), !editableRoles.contains(n.role) {
                let names = n.actions.filter { operableActions.contains($0) }
                if !names.isEmpty { parts.append("actions=\(names.joined(separator: ","))") }
            }
            if let message { parts.append("text=\(quote(message, limit: messageLimit))") }
            if options.boxes, let b = n.bbox {
                let numbers = [b.origin.x, b.origin.y, b.width, b.height].map(SnapshotFormat.integer)
                parts.append("box=\(numbers.joined(separator: ","))")
            }
            return parts.joined(separator: " ")
        }
    }

    // MARK: - Parts of a line

    /// The short role name. An app can give any role string, so a role with
    /// other characters than letters and digits is `unknown`.
    private static func name(_ n: Node) -> String {
        if isSecure(n) { return "securetextfield" }
        if let window = windowName(n) { return window }
        if n.role == "AXHeading", let v = n.value, ["1", "2", "3", "4", "5", "6"].contains(v) {
            return "heading\(v)"
        }
        if shortNames.contains(n.role) { return n.role.dropFirst(2).lowercased() }
        let plain = n.role.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0)
        }
        return plain && !n.role.isEmpty && n.role.utf8.count <= 40 ? n.role : "unknown"
    }

    private struct Label {
        var text: String
        /// The node has more text than `text`.
        var partial = false
    }

    /// The label: title, then description. `derive` then uses the text of the
    /// children, because a web link or a list row frequently has no title. The
    /// last one is the help text, for example of an icon button.
    private static func label(_ n: Node, derive: Bool) -> Label? {
        // First, because a secure field can have each role.
        if isSecure(n) {
            let secret = n.value.map { SecureField.Read.text($0) } ?? .absent
            for text in [n.title, n.description, n.help] {
                if let text = clean(SecureField.label(text, secret: secret, .secure)) { return Label(text: normalize(text)) }
            }
            return nil
        }
        if n.role == "AXStaticText" {
            return (clean(n.value) ?? clean(n.title) ?? clean(n.description)).map { Label(text: $0) }
        }
        if let text = clean(n.title) ?? clean(n.description) { return Label(text: normalize(text)) }
        if derive {
            var parts: [String] = []
            // More than `textLimit`, so a partial label always has a cut.
            var budget = textLimit + 100
            collectText(n, into: &parts, budget: &budget)
            if !parts.isEmpty { return Label(text: parts.joined(separator: " "), partial: budget <= 0) }
        }
        return clean(n.help).map { Label(text: normalize($0)) }
    }

    /// Text of the descendants, without the text of other controls in `n`.
    private static func collectText(_ n: Node, into parts: inout [String], budget: inout Int) {
        for c in contentChildren(n) {
            if budget <= 0 { return }
            if isSecure(c) || c.role == "AXMenu" { continue }
            var own: String?
            if passiveRoles.contains(c.role) || c.role == "AXHeading" {
                own = label(c, derive: false)?.text
            } else if editableRoles.contains(c.role) {
                // The file name in a Finder row is a text field.
                own = n.role == "AXRow" || n.role == "AXCell" ? clean(c.value) : nil
                if own == nil { continue }
            } else if isOperable(role: c.role, actions: c.actions, inWeb: true) {
                continue
            }
            guard let own else {
                collectText(c, into: &parts, budget: &budget)
                continue
            }
            let text = normalize(own)
            if text != parts.last { parts.append(text) }
            budget -= text.unicodeScalars.count
        }
    }

    /// The message of a sheet or dialog, or nil: without it, the model can press
    /// "OK" and not know the question. It has no text of a control or of a row,
    /// because these have a line. A clickable text is in the message too: its
    /// own line has a smaller limit.
    private static func dialogMessage(_ n: Node, label title: Label?, screen: CGRect?, inWeb: Bool) -> Label? {
        guard !isSecure(n), windowName(n) != "window" else { return nil }
        var parts: [String] = []
        // More than the limit, so a partial message always has a cut.
        var budget = messageLimit + 100
        func collect(_ n: Node, inWeb: Bool) {
            let inWeb = inWeb || n.role == "AXWebArea"
            for c in contentChildren(n) {
                if budget <= 0 { return }
                if isSecure(c) || isWindow(c) || operableRoles.contains(c.role) || (c.role == "AXRow" && !inWeb)
                    || isChrome(c.role, mode: .interactive, includeMenuBar: false) { continue }
                let isText = c.role == "AXStaticText" || c.role == "AXHeading"
                guard isText, let own = SnapshotFormat.label(c, derive: false) else {
                    collect(c, inWeb: inWeb)
                    continue
                }
                let text = normalize(own.text)
                if !isVisible(c, screen: screen) || text == title?.text || text == parts.last { continue }
                parts.append(text)
                budget -= text.unicodeScalars.count
            }
        }
        collect(n, inWeb: inWeb)
        return parts.isEmpty ? nil : Label(text: parts.joined(separator: " "), partial: budget <= 0)
    }

    /// `value=...`, or nil. A secure field always gives `[redacted]`, also
    /// when the caller forgot to redact the value.
    private static func valuePart(_ n: Node, label: Label?, limit: Int) -> String? {
        if isSecure(n) { return "value=[redacted]" }
        if n.role == "AXStaticText" || n.role == "AXHeading" || toggleState(n) != nil { return nil }
        guard let v = n.value, let shown = clean(v) else { return nil }
        if let label, normalize(shown) == normalize(label.text) { return nil }
        return "value=\(quote(v, limit: limit))"
    }

    private static func toggleState(_ n: Node) -> String? {
        let isTriangle = n.role == "AXDisclosureTriangle"
        guard !isSecure(n), isTriangle || toggleRoles.contains(n.role) else { return nil }
        switch n.value {
        case "1": return isTriangle ? "expanded" : "checked"
        case "0": return isTriangle ? "collapsed" : "unchecked"
        case "2": return "mixed"
        default: return nil
        }
    }

    /// A table gives its cells two times: in the rows and in the columns.
    private static func contentChildren(_ n: Node) -> [Node] {
        guard n.role == "AXTable" || n.role == "AXOutline",
              n.children.contains(where: { $0.role == "AXRow" }) else { return n.children }
        return n.children.filter { $0.role != "AXColumn" }
    }

    /// An app can give an infinite or very large frame, and `Int` would trap.
    private static func integer(_ v: CGFloat) -> String {
        v.isFinite ? String(Int(max(-1_000_000, min(1_000_000, v)).rounded())) : "?"
    }

    // MARK: - App text

    /// U+FFFC is the placeholder of an image in text.
    private static let blank = CharacterSet.whitespacesAndNewlines
        .union(CharacterSet(charactersIn: "\u{FFFC}"))

    private static func clean(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: blank), !t.isEmpty else { return nil }
        return t
    }

    private static func normalize(_ s: String) -> String {
        s.components(separatedBy: blank).filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// `s` between `"` characters, on one line, with `limit` UTF-16 units or
    /// less after the escapes. The count of cut characters comes after the
    /// last `"`, so app text cannot copy it.
    static func quote(_ s: String, limit: Int) -> String {
        quote(Label(text: s), limit: limit)
    }

    private static func quote(_ label: Label, limit: Int) -> String {
        let (_, escaped, cut) = fit(label.text, limit: limit)
        let more = label.partial ? " or more" : ""
        return "\"\(escaped)\"" + (cut > 0 ? " +\(cut)\(more) chars" : "")
    }

    /// The part of `s` that `quote` shows, the same part with escapes, and the
    /// count of the characters after it.
    private static func fit(_ s: String, limit: Int) -> (shown: String, escaped: String, cut: Int) {
        var shown = String.UnicodeScalarView()
        var escaped = ""
        var used = 0
        var cut = 0
        for u in s.unicodeScalars {
            if cut > 0 { cut += 1; continue }
            let piece = escape(u)
            let size = piece.utf16.count
            if used + size > limit { cut = 1; continue }
            shown.append(u)
            escaped += piece
            used += size
        }
        return (String(shown), escaped, cut)
    }

    private static func escape(_ u: Unicode.Scalar) -> String {
        switch u {
        case "\"": return "\\\""
        case "\\": return "\\\\"
        case "\n": return "\\n"
        case "\r": return "\\r"
        case "\t": return "\\t"
        // Joiners that emoji and some scripts need.
        case "\u{200C}", "\u{200D}": return String(u)
        default: break
        }
        switch u.properties.generalCategory {
        case .spaceSeparator: return " "
        // Format characters can hide text or change its direction.
        case .control, .format, .lineSeparator, .paragraphSeparator:
            return "\\u{\(String(u.value, radix: 16, uppercase: true))}"
        default: return String(u)
        }
    }

    // MARK: - Header, footer and limit

    private static let stoppedNote = "... (the read is not complete: it stopped at maxNodes, maxDepth, "
        + "the visit limit or the time limit, or an element did not answer. Use find.)"

    private static func header(_ app: App) -> String {
        let name = clean(app.name).map { quote($0, limit: 80) + " " } ?? ""
        return "app \(name)pid=\(app.pid)"
    }

    /// Join the lines. Cut only at a line end, and keep space for the footer.
    private static func cut(_ lines: [Line], options: Options) -> Output {
        let head = options.app.map { [header($0)] } ?? []
        let texts = lines.map(\.text)
        let total = lines.reduce(0) { $0 + $1.nodes }

        func notes(focusShown: Bool) -> [String] {
            var out: [String] = []
            if lines.allSatisfy(\.isWindow) {
                out.append(options.mode == .text ? "(no text found)" : "(no operable elements found)")
            }
            if let f = options.focus, !focusShown {
                let what = f.role.map { "on: \(name(Node(role: $0, secure: f.secure))). It has no line here." }
                out.append("... (the focus is \(what ?? "on an element that could not be read."))")
            }
            if options.skipped > 0 {
                let what = options.skipped == 1 ? "element and its" : "elements and their"
                out.append("... (\(options.skipped) off-screen \(what) children were not read. "
                    + "Use visibleOnly: false.)")
            }
            if options.sourceTruncated { out.append(stoppedNote) }
            return out
        }

        let full = (head + texts + notes(focusShown: lines.contains(where: \.focused))).joined(separator: "\n")
        if full.utf16.count <= options.maxChars {
            return Output(text: full, truncated: options.sourceTruncated,
                          shownNodes: total, hiddenNodes: 0)
        }

        func size(_ parts: [String]) -> Int { parts.reduce(0) { $0 + $1.utf16.count + 1 } }
        let space = options.maxChars - 160 - size(notes(focusShown: false))
        var used = size(head)
        var kept = 0
        for text in texts {
            let next = used + text.utf16.count + 1
            if next > space { break }
            used = next
            kept += 1
        }
        let shown = lines.prefix(kept).reduce(0) { $0 + $1.nodes }
        let footer = "... (truncated: \(shown) of \(total) nodes shown, \(total - shown) not shown. "
            + "Use find to get the others.)"
        let tail = [footer] + notes(focusShown: lines.prefix(kept).contains(where: \.focused))
        return Output(text: (head + texts.prefix(kept) + tail).joined(separator: "\n"), truncated: true,
                      shownNodes: shown, hiddenNodes: total - shown)
    }
}
