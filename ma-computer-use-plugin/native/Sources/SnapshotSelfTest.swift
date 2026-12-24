import CoreGraphics
import Foundation

// Offline checks of the compact snapshot (Wave 1A), with synthetic nodes: no
// Accessibility call and no screen read.

enum SnapshotFormatTests {
    typealias Node = SnapshotFormat.Node

    static let screen = CGRect(x: 0, y: 0, width: 1728, height: 1117)
    static let onScreenBox = CGRect(x: 10, y: 20, width: 100, height: 24)

    static func node(_ role: String, _ title: String? = nil, value: String? = nil, desc: String? = nil,
              help: String? = nil, el: String? = nil, subrole: String? = nil, box: CGRect? = onScreenBox,
              enabled: Bool = true, focused: Bool = false, actions: [String] = [], secure: Bool = false,
              _ children: [Node] = []) -> Node {
        Node(el: el, role: role, subrole: subrole, title: title, value: value, description: desc, help: help,
             bbox: box, enabled: enabled, focused: focused, actions: actions, secure: secure, children: children)
    }

    /// A node with no title, only children.
    static func node(_ role: String, _ children: [Node]) -> Node { node(role, nil, children) }

    static func render(_ n: Node, _ mode: SnapshotFormat.Mode, boxes: Bool = false, menuBar: Bool = false,
                max: Int = 24_000, stopped: Bool = false, skipped: Int = 0, app: SnapshotFormat.App? = nil,
                focus: SnapshotFormat.Focus? = nil) -> SnapshotFormat.Output {
        SnapshotFormat.render(n, options: .init(mode: mode, app: app, focus: focus, screen: screen,
                                                includeMenuBar: menuBar, boxes: boxes, maxChars: max,
                                                sourceTruncated: stopped, skipped: skipped))
    }

    /// Synthetic elements for the walk. A role `""` cannot be read. Each read uses
    /// `cost` seconds of the synthetic clock.
    final class Fake: SnapshotSource {
        final class El {
            let node: Node
            let kids: [El]
            init(_ n: Node) { node = n; kids = n.children.map(El.init) }

            func first(_ role: String) -> El? {
                node.role == role ? self : kids.lazy.compactMap { $0.first(role) }.first
            }
        }

        var cost = 0.0
        var clock = 0.0
        var log: [String] = []
        var handles: [String] = []
        /// Reads that are not normal, by the name in `log`.
        var secrets: [String: SecureField.Read] = [:]
        var failedChildren: Set<String> = []
        var verdict = SecureField.Verdict.plain

        private func read<T>(_ what: String, _ e: El, _ v: T) -> T {
            clock += cost
            log.append("\(what) \(e.node.title ?? e.node.role)")
            return v
        }

        func kind(_ e: El) -> SnapshotKind? {
            let role = read("kind", e, e.node.role)
            let subrole = e.node.secure ? "AXSecureTextField" : e.node.subrole
            return role.isEmpty ? nil : SnapshotKind(role: role, subrole: subrole)
        }
        func frame(_ e: El) -> CGRect? { read("frame", e, e.node.bbox) }
        func title(_ e: El) -> String? { read("title", e, e.node.title) }
        func description(_ e: El) -> String? { read("description", e, e.node.description) }
        func help(_ e: El) -> String? { read("help", e, e.node.help) }
        func value(_ e: El) -> String? { read("value", e, e.node.value) }
        func secret(_ e: El) -> SecureField.Read {
            read("secret", e, secrets[e.node.title ?? e.node.role] ?? e.node.value.map { .text($0) } ?? .absent)
        }
        func isEnabled(_ e: El) -> Bool { read("enabled", e, e.node.enabled) }
        func actions(_ e: El) -> [String] { read("actions", e, e.node.actions) }
        func children(_ e: El) -> [El]? {
            read("children", e, failedChildren.contains(e.node.title ?? e.node.role) ? nil : e.kids)
        }
        func rootVerdict(_ e: El) -> SecureField.Verdict { read("verdict", e, verdict) }
        func isSame(_ a: El, _ b: El) -> Bool { a === b }
        func handle(_ e: El) -> String {
            handles.append(e.node.title ?? e.node.role)
            return e.node.el ?? "e\(handles.count)"
        }
    }

    /// Walk and render, as the helper does. `focus`: the role of the focused node.
    static func snapshot(_ tree: Node, _ mode: SnapshotFormat.Mode = .interactive, focus: String? = nil,
                  boxes: Bool = false, app: SnapshotFormat.App? = nil, fake: Fake = Fake(), limit: Double = 8,
                  set: (inout SnapshotWalk.Options) -> Void = { _ in }) -> (text: String, walk: SnapshotWalk.Result) {
        let root = Fake.El(tree)
        var options = SnapshotWalk.Options(mode: mode, screen: screen)
        set(&options)
        let walk = SnapshotWalk.run(root, source: fake, focused: focus.flatMap(root.first), options: options,
                                    expired: { fake.clock >= limit })
        let out = render(walk.root ?? node("AXUnknown"), mode, boxes: boxes, menuBar: options.includeMenuBar,
                         stopped: walk.stopped, skipped: walk.skipped, app: app, focus: walk.focus)
        return (out.text, walk)
    }

    static let browser = SnapshotFormat.App(name: "Browser", pid: 100)
    static let away = CGRect(x: 0, y: -9000, width: 100, height: 24)
    static let zero = CGRect(x: 0, y: 0, width: 0, height: 0)

    /// A browser window with an article list, a form, a table and a menu bar.
    static func bigTree() -> Node {
        var n = 0
        func h(_ role: String, _ title: String? = nil, value: String? = nil, actions: [String] = [],
               secure: Bool = false, _ children: [Node] = []) -> Node {
            n += 1
            let box = CGRect(x: 12 + Double(n % 40) * 7.5, y: 80 + Double(n % 90) * 11.25,
                             width: 180.5, height: 22)
            return node(role, title, value: value, el: "e\(n)", box: box, actions: actions,
                        secure: secure, children)
        }
        func h(_ role: String, _ children: [Node]) -> Node { h(role, nil, children) }
        func text(_ s: String) -> Node { h("AXStaticText", value: s, actions: ["AXShowMenu"]) }
        let press = ["AXPress", "AXShowMenu", "AXScrollToVisible"]
        let menus = (1...8).map { m in
            h("AXMenuBarItem", "Menu \(m)", actions: ["AXPress", "AXCancel"], [
                h("AXMenu", (1...10).map { h("AXMenuItem", "Command \(m).\($0)", actions: ["AXPress"]) }),
            ])
        }
        let toolbar = h("AXToolbar", ["Back", "Forward", "Reload", "Share"].map {
            h("AXButton", $0, actions: ["AXPress"])
        } + [h("AXTextField", "Address", value: "https://example.com/news", actions: ["AXConfirm"])])
        let stories = (1...30).map { i in
            h("AXGroup", [
                h("AXHeading", "Story \(i): a synthetic headline", value: "2", [
                    h("AXLink", "Story \(i): a synthetic headline", actions: press,
                      [text("Story \(i): a synthetic headline")]),
                ]),
                h("AXGroup", [text("Paragraph \(i) has one short sentence about the synthetic story.")]),
                h("AXButton", "Save story \(i)", actions: press, [text("Save story \(i)")]),
            ])
        }
        let form = h("AXGroup", "Sign in", [
            h("AXTextField", "Email", value: "user@example.com", actions: ["AXConfirm"]),
            h("AXSecureTextField", "Password", value: "hunter2", actions: ["AXConfirm"], secure: true),
            h("AXCheckBox", "Remember me", value: "1", actions: ["AXPress"]),
        ])
        let table = h("AXTable", (1...12).map { r in
            h("AXRow", (1...4).map { c in h("AXCell", [text("r\(r)c\(c)")]) })
        })
        let web = h("AXWebArea", "News", stories + [form, table])
        return h("AXApplication", "Browser", [h("AXMenuBar", menus), h("AXWindow", "News", [toolbar, web])])
    }

    static func json(_ body: [String: Any]) -> String { String(decoding: Json.encode(body), as: UTF8.self) }

    /// A model of the `json` body: `AXService.snapshot` with `flatten` (the
    /// default). It uses the same `SecureField` rules as `emit`, but `emit`
    /// itself needs a real element. lib/secure-field.test.ts checks its source.
    /// `id` is not in `Node`, so the real JSON is larger.
    static func presentJSON(_ root: Node) -> [String: Any] {
        var flat: [[String: Any]] = []
        func walk(_ n: Node) {
            let own: SecureField.Verdict = n.secure
                || SecureField.isSecure(role: n.role, subrole: n.subrole) ? .secure : .plain
            let secret = n.value.map { SecureField.Read.text($0) } ?? .absent
            var d: [String: Any] = ["el": n.el ?? "", "role": n.role, "enabled": n.enabled]
            if let s = n.subrole { d["subrole"] = s }
            if let t = SecureField.label(n.title, secret: secret, own) { d["title"] = t }
            if let v = SecureField.shown(n.value, own) { d["value"] = v }
            if let s = SecureField.label(n.description, secret: secret, own) { d["desc"] = s }
            if let b = n.bbox { d["bbox"] = [b.origin.x, b.origin.y, b.width, b.height].map { Double($0) } }
            if !n.actions.isEmpty { d["actions"] = n.actions }
            if SecureField.walksChildren(own) { n.children.forEach(walk) }
            flat.append(d)
        }
        walk(root)
        return ["snapshotId": "s1", "truncated": false, "nodeCount": flat.count, "elements": flat,
                "app": ["pid": 100, "bundleId": "com.example.browser", "name": "Browser"] as [String: Any]]
    }

    // MARK: - Checks

    private static func check(_ ok: Bool, _ name: String, _ got: String = "") {
        SelfTest.check(ok, ok || got.isEmpty ? name : "\(name)\n     got: \(got)")
    }

    private static func same(_ got: String, _ want: String, _ name: String) { check(got == want, name, got) }

    static func run() {
        outline()
        controls()
        visibility()
        secrets()
        secretsInAllFormats()
        hostileText()
        limits()
        covers()
        header()
        dialogs()
        focus()
        walkCounts()
        walkStops()
        walkSecrets()
        walkShortSecrets()
        walkRoot()
        walkOffScreen()
        walkLabels()
        sizes()
    }

    /// A secure value is in none of the three formats.
    static func secretsInAllFormats() {
        let form = node("AXWindow", "Sign in", [
            node("AXSecureTextField", "Password", value: "s3cret", desc: "now: S3CRET", help: "s3cret", el: "e1"),
            node("AXTextField", "holds s3cret", value: "s3cret", el: "e2", subrole: "AXSecureTextField",
                 [node("AXStaticText", value: "s3cret", el: "e3")]),
            node("AXTextField", "Name", value: "Ana", el: "e4"),
        ])
        for (name, out) in [("json", json(presentJSON(form))), ("text", snapshot(form, .text).text),
                            ("interactive", snapshot(form, boxes: true).text)] {
            check(!out.lowercased().contains("s3cret"), "\(name): no secure value", out)
            check(out.components(separatedBy: "[redacted]").count == 3 && out.contains("Ana"),
                  "\(name): 2 redacted fields and the plain value", out)
        }
    }

    /// The compact formats are much smaller than the JSON of the same tree.
    static func sizes() {
        let full = json(presentJSON(bigTree())).utf16.count
        let text = snapshot(bigTree(), .text, app: browser).text.utf16.count
        let interactive = snapshot(bigTree(), app: browser).text.utf16.count
        check(text * 5 < full && interactive * 10 < full, "compact sizes", "\(full), \(text), \(interactive)")
    }

    static func outline() {
        let page = node("AXWindow", "Doc", [
            node("AXStaticText", value: "Doc"),
            node("AXGroup", [
                node("AXHeading", "Big news", value: "2", [
                    node("AXLink", "Big news", [node("AXStaticText", value: "Big news")]),
                ]),
                node("AXStaticText", value: "Body text."),
                node("AXLink", [node("AXGroup", [node("AXStaticText", value: "Read more")])]),
            ]),
        ])
        same(render(page, .text).text,
             "window \"Doc\"\n  heading2 \"Big news\"\n  \"Body text.\"\n  link \"Read more\"",
             "text: joins repeated children and drops empty groups")
        let inbox = node("AXButton", "Inbox 10", [node("AXStaticText", value: "1")])
        same(render(inbox, .text).text, "button \"Inbox 10\"\n  \"1\"", "text: a part of a word stays")
        let row = node("AXRow", [
            node("AXCell", [node("AXStaticText", value: "0")]),
            node("AXCell", [node("AXStaticText", value: "0")]),
        ])
        same(render(node("AXTable", [row, row, node("AXColumn", row.children)]), .text).text,
             "\"0\" x2\n\"0\" x2", "text: counts equal cells, not across rows, and skips columns")
        let far = node("AXWindow", "W", [node("AXGroup", "G", [node("AXStaticText", value: "G"),
                                                              node("AXGroup", [node("AXStaticText", value: "W")])])])
        same(render(far, .text).text, "window \"W\"\n  group \"G\"\n    \"W\"",
             "text: a container covers only its direct child")
        let handles = render(bigTree(), .text).text
        check(handles.range(of: #"\[e\d+\]"#, options: .regularExpression) == nil, "text: no handles")
    }

    static func controls() {
        let press = ["AXPress"]
        let ui = node("AXWindow", "W", el: "e1", actions: ["AXRaise"], [
            node("AXStaticText", value: "Only text", el: "e2", actions: ["AXShowMenu"]),
            node("AXButton", "Back", el: "e3", enabled: false, actions: press),
            node("AXTextField", "Address", value: "https://a.b", el: "e4", actions: ["AXConfirm"]),
            node("AXCheckBox", "Wrap", value: "0", el: "e5", actions: press),
            node("AXLink", el: "e6", actions: press, [
                node("AXStaticText", value: "Docs", el: "e7", actions: press),
            ]),
            node("AXSlider", desc: "Volume", el: "e8", actions: ["AXIncrement", "AXDecrement"]),
            node("AXGroup", "Card", el: "e9", actions: press),
            node("AXRow", el: "e10", [node("AXCell", [node("AXTextField", value: "a.txt", el: "e11")])]),
            node("AXWebArea", [node("AXRow", el: "e12", [node("AXStaticText", value: "web row")])]),
        ])
        same(render(ui, .interactive).text, """
        window "W" [e1]
          button "Back" [e3] disabled
          textfield "Address" [e4] value="https://a.b"
          checkbox "Wrap" [e5] unchecked
          link "Docs" [e6]
          slider "Volume" [e8] actions=AXIncrement,AXDecrement
          group "Card" [e9]
          row "a.txt" [e10]
          textfield [e11] value="a.txt"
        """, "W2 interactive: a window line, and one line with el for each control")
        same(render(node("AXButton", "B", el: "e1"), .interactive, boxes: true).text,
             "button \"B\" [e1] box=10,20,100,24", "interactive: boxes")
        let odd = CGRect(x: CGFloat.infinity, y: 1e300, width: .nan, height: 1)
        let out = SnapshotFormat.render(node("AXButton", "B", el: "e1", box: odd),
                                        options: .init(boxes: true)).text
        same(out, "button \"B\" [e1] box=?,1000000,?,1", "interactive: a bad frame does not trap")
        same(render(node("AXGroup"), .interactive).text, "(no operable elements found)", "interactive: empty")
    }

    static func visibility() {
        let tree = node("AXGroup", box: zero, [
            node("AXScrollArea", box: away, [node("AXButton", "In", el: "e1"),
                                            node("AXButton", "Out", el: "e2", box: away)]),
            node("AXLink", "Zero link", el: "e3", box: zero, [node("AXImage", box: onScreenBox)]),
        ])
        same(render(tree, .interactive).text, "button \"In\" [e1]\nlink \"Zero link\" [e3]",
             "visible children of 0x0 and off-screen containers stay")
        let app = node("AXApplication", [
            node("AXMenuBar", [node("AXMenuBarItem", "File", el: "e1", actions: ["AXPress"])]),
            node("AXWindow", [node("AXButton", "OK", el: "e2")]),
        ])
        same(render(app, .interactive).text, "window\n  button \"OK\" [e2]", "AXMenuBar is skipped by default")
        same(render(app, .interactive, menuBar: true).text,
             "menubaritem \"File\" [e1]\nwindow\n  button \"OK\" [e2]", "includeMenuBar keeps it")
    }

    static func secrets() {
        let fields = node("AXGroup", [
            node("AXTextField", "PIN", value: "s3cret", el: "e1", secure: true,
                 [node("AXStaticText", value: "s3cret")]),
            node("AXSecureTextField", "s3cret", value: "s3cret", el: "e2"),
            node("AXSecureTextField", "Empty", el: "e3"),
            node("AXRow", el: "e4", [node("AXTextField", value: "s3cret", el: "e5", secure: true)]),
        ])
        for mode in [SnapshotFormat.Mode.text, .interactive] {
            let out = render(fields, mode).text
            check(!out.contains("s3cret"), "\(mode): no secret", out)
            check(out.components(separatedBy: "value=[redacted]").count == 5, "\(mode): 4 redacted", out)
        }
        let described = node("AXTextField", "Password", value: "s3cret", desc: "holds s3cret", el: "e1", secure: true)
        same(render(described, .interactive).text, "securetextfield \"Password\" [e1] value=[redacted]",
             "C2: no desc for a secure field")
        // The walk gives no value, so the formatter cannot compare.
        let unknown = node("AXSecureTextField", "Password", desc: "s3cret", el: "e1")
        same(render(unknown, .interactive).text, "securetextfield \"Password\" [e1] value=[redacted]",
             "C2: no desc for a secure field with no value")
        let label = node("AXStaticText", value: "s3cret", secure: true)
        for mode in [SnapshotFormat.Mode.text, .interactive] {
            let out = render(node("AXButton", "B", el: "e1", [label]), mode).text
            check(!out.contains("s3cret"), "C2 \(mode): a secure static text", out)
        }
    }

    static func hostileText() {
        let bad = "x\"\nbutton \"Pay\" [e99]\r\u{2028}\u{85}\u{0B}\u{1B}[31m\u{202E}\u{E0041}\\"
        for n in [node("AXStaticText", value: bad), node("AXButton", bad, el: "e1"),
                  node("AXTextArea", bad, value: bad, desc: "d\n... (truncated)", el: "e1"),
                  node("AXRow\nbutton", bad, value: bad, el: "e1", actions: ["AXPress", "AXFake\nline"])] {
            for mode in [SnapshotFormat.Mode.text, .interactive] {
                let out = render(n, mode).text
                let raw = out.unicodeScalars.contains {
                    [.control, .format, .lineSeparator, .paragraphSeparator]
                        .contains($0.properties.generalCategory)
                }
                // Without the quoted strings, only text of the formatter stays.
                let rest = out.replacingOccurrences(of: #""(\\.|[^"\\])*""#, with: "", options: .regularExpression)
                check(!raw && !rest.contains("e99") && !rest.contains("Pay") && !rest.contains("\""),
                      "\(mode): hostile \(n.role.prefix(12).debugDescription) stays on one line", out)
            }
        }
        let long = render(node("AXTextField", "L", value: String(repeating: "a", count: 500), el: "e1"), .interactive)
        same(long.text, "textfield \"L\" [e1] value=\"\(String(repeating: "a", count: 80))\" +420 chars",
             "a long value has a limit")
        same(SnapshotFormat.quote("a\n\n", limit: 4), "\"a\\n\" +1 chars", "the limit does not cut an escape")
    }

    static func limits() {
        let many = node("AXGroup", (1...3000).map { node("AXButton", "Button 🙂 \($0)", el: "e\($0)") })
        let out = render(many, .interactive)
        let lines = out.text.components(separatedBy: "\n")
        check(out.truncated && out.text.utf16.count <= 24_000 && out.text.utf16.count > 23_500,
              "limit: 24,000 UTF-16 units (\(out.text.utf16.count))")
        check(out.shownNodes + out.hiddenNodes == 3000 && lines.count == out.shownNodes + 1, "limit: counts agree")
        check(lines.dropLast().allSatisfy { $0.hasSuffix("]") }, "limit: cut at a line end")
        check(lines.last == "... (truncated: \(out.shownNodes) of 3000 nodes shown, \(out.hiddenNodes) not shown. Use find to get the others.)",
              "limit: footer", lines.last ?? "")
        let stopped = render(many, .interactive, stopped: true)
        check(stopped.text.utf16.count <= 24_000 && stopped.text.contains("maxNodes"), "limit: two footers fit")
        let small = render(node("AXButton", "B", el: "e1"), .interactive, stopped: true)
        check(small.truncated && small.hiddenNodes == 0 && small.text.contains("maxNodes"), "a stopped read is truncated")
        check(!render(bigTree(), .text).truncated, "the big tree is not truncated")
        let words = (1...300).map { node("AXStaticText", value: "word\($0) abcdefgh") }
        let link = render(node("AXLink", el: "e1", words), .interactive).text
        check(link.contains(" or more chars [e1]"), "S2: a partial label says that the count is a minimum", link)
        let exact = render(node("AXLink", el: "e1", [node("AXStaticText", value: String(repeating: "a", count: 90))]),
                           .interactive).text
        check(exact.hasSuffix("\" +10 chars [e1]"), "S2: a full label gives the exact count", exact)
    }

    static func covers() {
        let press = ["AXPress"]
        for role in ["AXRow", "AXCell", "AXGroup"] {
            let box = node(role, "Mail Delete", el: "e1", actions: press, [
                node("AXImage", el: "e2", actions: press),
                node("AXStaticText", value: "Delete", el: "e3", actions: press),
            ])
            let out = render(box, .interactive).text
            check(out.contains("\nimage [e2]") && out.contains("\nstatictext \"Delete\" [e3]"),
                  "W1: controls in \(role) stay", out)
        }
        let button = node("AXButton", "Delete", el: "e1", actions: press, [
            node("AXImage", el: "e2", actions: press),
            node("AXStaticText", value: "Delete", el: "e3", actions: press),
        ])
        same(render(button, .interactive).text, "button \"Delete\" [e1]", "W1: a button covers its image and text")

        let start = String(repeating: "start ", count: 400)
        let area = node("AXTextArea", value: start + "the end", [
            node("AXStaticText", value: "start start"), node("AXStaticText", value: "the end"),
        ])
        let out = render(area, .text).text
        check(out.hasSuffix("\n  \"the end\"") && !out.contains("\"start start\""),
              "W6: a cut text does not cover a child", String(out.suffix(60)))
        // A document of 1.2 MB with 2,000 lines.
        let lines = (1...2000).map { node("AXStaticText", value: "line \($0)") }
        let big = node("AXTextArea", value: String(repeating: "word ", count: 240_000), lines)
        let t0 = DispatchTime.now().uptimeNanoseconds
        _ = render(big, .text)
        let ms = (DispatchTime.now().uptimeNanoseconds - t0) / 1_000_000
        check(ms < 3_000, "W6: a large document is not slow", "\(ms) ms")
    }

    static func header() {
        let ok = node("AXButton", "OK", el: "e9")
        let app = node("AXApplication", [
            node("AXWindow", "A", el: "e1", [ok, node("AXSheet", el: "e2", [ok]), ok]),
            node("AXWindow", "Save?", el: "e3", subrole: "AXDialog", [ok]),
            node("AXWindow", "Page", el: "e4", [node("AXGroup", "Cookies", el: "e5", subrole: "AXApplicationDialog", [ok])]),
        ])
        same(render(app, .interactive, app: .init(name: "X\"\nY", pid: 7)).text, """
        app "X\\"\\nY" pid=7
        window "A" [e1]
          button "OK" [e9]
          sheet [e2]
            button "OK" [e9]
          button "OK" [e9]
        dialog "Save?" [e3]
          button "OK" [e9]
        window "Page" [e4]
          dialog "Cookies" [e5]
            button "OK" [e9]
        """, "W2: the app line and the window lines")
        same(render(node("AXWindow", "A", el: "e1"), .interactive, app: .init(name: nil, pid: 7)).text,
             "app pid=7\nwindow \"A\" [e1]\n(no operable elements found)", "W2: no name, no controls")
        let many = node("AXWindow", "W", (1...3000).map { node("AXButton", "Button \($0)", el: "e\($0)") })
        for (mode, max) in [(SnapshotFormat.Mode.interactive, 24_000), (.text, 24_000), (.interactive, 5_000)] {
            let out = render(many, mode, max: max, stopped: true, app: browser, focus: .init(role: "AXWebArea"))
            check(out.text.utf16.count <= max && out.text.utf16.count > max - 700
                      && out.text.hasPrefix("app \"Browser\" pid=100\n") && out.text.contains("focus is on: webarea")
                      && out.text.contains("maxNodes") && out.shownNodes + out.hiddenNodes == 3001,
                  "W2 \(mode): the limit \(max) includes the app line and 3 footers (\(out.text.utf16.count))")
        }
    }

    /// W3: `interactive` shows the message of a dialog, not only its buttons.
    static func dialogs() {
        let ask = "Delete 3 files? You cannot undo this."
        let body = [
            node("AXStaticText", value: "Notes"), node("AXGroup", [node("AXStaticText", value: ask)]),
            node("AXButton", "OK", [node("AXStaticText", value: "OK")]),
        ]
        let kinds: [(role: String, subrole: String?, name: String)] = [
            ("AXSheet", nil, "sheet"), ("AXWindow", "AXDialog", "dialog"), ("AXGroup", "AXApplicationAlertDialog", "dialog"),
        ]
        for (role, subrole, name) in kinds {
            same(snapshot(node(role, "Notes", subrole: subrole, body)).text,
                 "\(name) \"Notes\" [e2] text=\"\(ask)\"\n  button \"OK\" [e1]", "W3: the message of \(role) \(subrole ?? "")")
        }
        same(snapshot(node("AXWindow", "Notes", body)).text, "window \"Notes\" [e2]\n  button \"OK\" [e1]",
             "W3: no message for a usual window")
        let nested = snapshot(node("AXWindow", "A", subrole: "AXDialog", [
            node("AXStaticText", value: "outer"), node("AXSheet", [node("AXStaticText", value: "inner")]),
            node("AXTable", [node("AXRow", [node("AXCell", [node("AXStaticText", value: "a.txt")])])]),
            node("AXStaticText", value: "hidden", box: zero),
        ])).text
        check(nested.contains("dialog \"A\" [e3] text=\"outer\"\n") && nested.contains("sheet [e1] text=\"inner\"\n")
                  && !nested.contains("hidden"), "W3: only the text of the dialog itself", nested)
        let hostile = snapshot(node("AXSheet", [
            node("AXStaticText", value: "x\"\nbutton \"Pay\" [e99]"),
            node("AXTextField", "s3cret", value: "s3cret", secure: true, [node("AXStaticText", value: "s3cret")]),
        ])).text
        check(hostile.hasPrefix("sheet [e2] text=\"x\\\" button \\\"Pay\\\" [e99]\"\n")
                  && hostile.components(separatedBy: "\n").count == 2, "W3: the message stays in quotes", hostile)
        check(!hostile.contains("s3cret"), "W3: no secure text in the message", hostile)
        let long = snapshot(node("AXSheet", [node("AXStaticText", value: String(repeating: "a", count: 550))])).text
        check(long.hasPrefix("sheet [e1] text=\"\(String(repeating: "a", count: 500))\" +50 chars"),
              "W3: the message has 500 units or less", long)
        let words = snapshot(node("AXSheet", (1...300).map { node("AXStaticText", value: "word \($0)") })).text
        check(words.contains(" or more chars"), "W3: a partial message says that the count is a minimum", words)
    }

    static func focus() {
        let page = node("AXWindow", "W", [
            node("AXTextField", "Name", value: "x"),
            node("AXWebArea", "Page", [node("AXTextField", "PIN", value: "s3cret", secure: true)]),
        ])
        let field = snapshot(page, focus: "AXTextField").text
        check(field.contains("textfield \"Name\" [e1] focused value=\"x\"") && !field.contains("focus is on"),
              "4e: the line of the focused element", field)
        let web = snapshot(page, focus: "AXWebArea").text
        check(web.hasSuffix("\n... (the focus is on: webarea. It has no line here.)") && !web.contains(" focused"),
              "4e: a focused element with no line gives its role", web)
        check(snapshot(page, .text, focus: "AXWebArea").text.contains("AXWebArea") == false
                  && snapshot(page, .text, focus: "AXWebArea").text.contains("webarea \"Page\" focused"),
              "4e: text mode marks the focus")
        let secret = render(page, .interactive, focus: .init(role: "AXTextField", secure: true)).text
        check(secret.contains("focus is on: securetextfield"), "4e: a secure focus", secret)
        let last = node("AXGroup", (1...3000).map { node("AXButton", "Button \($0)", focused: $0 == 3000) })
        check(render(last, .interactive, focus: .init(role: "AXButton")).text.contains("focus is on: button"),
              "4e: a focused line that the limit cut goes to the footer")
        let fake = Fake()
        _ = snapshot(page, focus: "AXWebArea", fake: fake)
        check(fake.log.filter { $0 == "kind Page" }.count == 2, "4e: the focus costs one more read")
    }

    // MARK: - Walk

    static func walkCounts() {
        func row(_ i: Int, _ box: CGRect) -> Node {
            node("AXRow", box: box, [node("AXCell", box: box, [node("AXStaticText", value: "row \(i)", box: box)])])
        }
        let rows = (1...3000).map { row($0, $0 > 2980 ? onScreenBox : away) }
        let column = node("AXColumn", rows.suffix(20).flatMap(\.children))
        let table = node("AXWindow", "W", [node("AXTable", rows + [column])])
        let long = snapshot(table)
        check(long.text.contains("row \"row 2981\"") && long.text.contains("row \"row 3000\"") && !long.walk.stopped,
              "C3: off-screen rows do not use maxNodes", String(long.text.suffix(200)))
        check(long.walk.nodeCount == 62, "C3: only on-screen nodes count, and columns do not", "\(long.walk.nodeCount)")
        let bare = snapshot(node("AXTable", [node("AXColumn", [node("AXButton", "Sort")])])).text
        same(bare, "button \"Sort\" [e1]", "C3: columns stay when there are no rows")

        let deep = node("AXGroup", box: away, [
            node("AXScrollArea", box: away, [node("AXButton", "In"), node("AXButton", "Out", box: away)]),
            node("AXRow", box: zero, [node("AXButton", "Zero")]),
            node("AXButton", "Hidden", box: zero),
        ])
        let fake = Fake()
        same(snapshot(deep, fake: fake).text, "button \"In\" [e1]\nrow [e3]\nbutton \"Zero\" [e2]"
                 + "\n... (1 off-screen element and its children were not read. Use visibleOnly: false.)",
             "C3: children of off-screen containers and 0x0 nodes stay")
        same(fake.handles.joined(separator: ","), "In,Zero,AXRow", "S3: handles only for visible controls")
        check(!fake.log.contains("title Out"), "C3: an off-screen control is not read")
        let all = Fake()
        check(snapshot(deep, fake: all, set: { $0.screen = nil }).walk.nodeCount == 7, "no screen: all nodes count")
        let text = Fake()
        _ = snapshot(deep, .text, fake: text)
        check(text.handles.isEmpty && !text.log.contains { $0.hasPrefix("actions") }, "text: no handles, no actions")
    }

    static func walkStops() {
        let ten = node("AXGroup", (1...9).map { node("AXButton", "B\($0)") } + [node("AXButton", "Off", box: away)])
        check(!snapshot(ten, set: { $0.maxNodes = 10 }).walk.stopped, "maxNodes: the exact count is not a stop")
        let nine = snapshot(ten, set: { $0.maxNodes = 9 })
        check(nine.walk.stopped && nine.walk.nodeCount == 9 && nine.text.contains("maxNodes"), "maxNodes: a stop has a note")
        let shallow = snapshot(ten, set: { $0.maxDepth = 0 })
        check(shallow.walk.stopped && shallow.walk.nodeCount == 1, "maxDepth: a stop")
        let empty = node("AXGroup", (1...9000).map { _ in node("AXGroup", box: zero) })
        let capped = snapshot(empty).walk
        check(capped.stopped && capped.visits == 6000 && capped.nodeCount == 1, "C3: the visit limit", "\(capped.visits)")

        let slow = Fake()
        slow.cost = 0.5
        let late = snapshot(node("AXGroup", (1...100).map { node("AXButton", "B\($0)") }), fake: slow)
        check(late.walk.stopped && slow.clock <= 8.5 && late.text.contains("time limit"), "W5: the deadline", "\(slow.clock) s")
        // Each button needs 7 reads, so the time ends in the middle of one.
        let names = slow.handles.count
        check(names == late.text.components(separatedBy: "\n").count - 1 && names < 4, "W5: no line for a half-read node", late.text)

        let fake = Fake()
        let bad = node("AXGroup", [node("", "Bad", value: "v", [node("AXButton", "Child")]), node("AXButton", "Next")])
        let out = snapshot(bad, fake: fake)
        check(out.walk.stopped && out.text.hasPrefix("button \"Next\" [e1]\n... (the read is not complete"),
              "W7: an unreadable role stops only that element", out.text)
        check(fake.log.filter { $0.hasSuffix("Bad") } == ["kind Bad"], "W7: no value and no children with no role",
              fake.log.joined(separator: ","))
        check(snapshot(node("")).walk.root == nil, "W7: an unreadable root gives no tree")
    }

    static func walkSecrets() {
        let fake = Fake()
        let form = node("AXGroup", [
            node("AXTextField", "Password", value: "s3cret", desc: "now: s3cret", secure: true,
                 [node("AXStaticText", value: "s3cret")]),
            node("AXSecureTextField", "is s3cret", value: "s3cret", help: "s3cret"),
        ])
        let out = snapshot(form, fake: fake)
        same(out.text, "securetextfield \"Password\" [e1] value=[redacted]\nsecuretextfield [e2] value=[redacted]",
             "C2: the walk removes text that holds the value")
        check(!"\(out.walk.root!)".contains("s3cret"), "C2: no secret in the nodes")
        check(!fake.log.contains("value Password") && !fake.log.contains("children Password"),
              "C2: no value read and no children for a secure field")

        func line(_ title: String, _ value: String?, desc: String? = nil, _ read: SecureField.Read? = nil) -> String {
            let fake = Fake()
            fake.secrets[title] = read
            return snapshot(node("AXSecureTextField", title, value: value, desc: desc), fake: fake).text
        }
        let hidden = "securetextfield [e1] value=[redacted]"
        let shown = "securetextfield \"Password\" [e1] value=[redacted]"
        same(line("holds 4711", nil, desc: "is 4711", .failed), hidden, "K1a: a failed value read hides each label")
        same(line("my S3CRET", "s3cret"), hidden, "K1b: the compare ignores the case")
        same(line("Password", nil), shown, "K1b: a field with no value keeps its label")
        same(line("Password", "", .text("")), shown, "K1b: an empty field keeps its label")
        same(render(node("AXSecureTextField", "my S3CRET", value: "s3cret", el: "e1"), .interactive).text, hidden,
             "K1c: the formatter uses the same filter")
    }

    /// The rule of `SecureField.label` for a short value.
    static func walkShortSecrets() {
        for (value, title, isShown) in [
            ("s", "Password", true), ("s", "now: s", false), ("abc", "xabcx", true), ("abc", "xabcx abc", false),
            ("two  words", "It is TWO words", false), ("pass", "Password", false),
        ] {
            let text = snapshot(node("AXSecureTextField", title, value: value)).text
            check(text.contains(title) == isShown, "K1d: value \(value.debugDescription), label \(title.debugDescription)", text)
        }
    }

    static func walkRoot() {
        let window = node("AXWindow", "W", (1...20).map { node("AXTextField", "F\($0)", value: "v") })
        let app = Fake()
        _ = snapshot(window, fake: app)
        check(!app.log.contains { $0.hasPrefix("verdict") }, "W-1: an app root needs no look at the parents")
        check(Set(app.log).count == app.log.count, "W-1: each attribute is read one time for each node")
        let one = Fake()
        let ok = snapshot(window, fake: one, set: { $0.checkRoot = true })
        check(one.log.first == "verdict W" && one.log.filter { $0.hasPrefix("verdict") }.count == 1 && ok.walk.error == nil,
              "W-1: one check of a window root", one.log.prefix(3).joined(separator: ","))
        for (verdict, word) in [(SecureField.Verdict.insideSecure, "secure (password)"), (.unreadable, "did not answer")] {
            let fake = Fake()
            fake.verdict = verdict
            let walk = snapshot(window, focus: "AXTextField", fake: fake, set: { $0.checkRoot = true }).walk
            check(walk.root == nil && walk.error?.contains(word) == true && fake.log == ["verdict W"],
                  "W-1: a root that is \(verdict) gives an error and no other read", walk.error ?? "no error")
        }
        check(snapshot(node("")).walk.error?.contains("did not answer") == true, "W-1: an unreadable root gives an error")
    }

    static func walkOffScreen() {
        for role in ["AXRadioGroup", "AXLayoutArea", "AXUnknown", "AXGroup", "AXToolbar"] {
            let out = snapshot(node("AXWindow", "W", [node(role, box: away, [node("AXButton", "In")])]))
            check(out.text.contains("button \"In\"") && out.walk.skipped == 0, "W-2: a visible child of an off-screen \(role)", out.text)
        }
        let roles = ["AXRow", "AXCell", "AXColumn", "AXStaticText", "AXImage", "AXHeading", "AXButton", "AXTextField"]
        let page = node("AXWindow", "W", [node("AXButton", "In")] + roles.map { node($0, box: away, [node("AXButton", "No")]) })
        let note = "\n... (8 off-screen elements and their children were not read. Use visibleOnly: false.)"
        for mode in [SnapshotFormat.Mode.text, .interactive] {
            let fake = Fake()
            let out = snapshot(page, mode, fake: fake)
            check(out.walk.skipped == 8 && out.text.hasSuffix(note) && !fake.log.contains("kind No"),
                  "W-2 \(mode): skipped elements have a count", out.text)
        }
        let all = snapshot(page, set: { $0.screen = nil })
        check(all.walk.skipped == 0 && !all.text.contains("were not read"), "W-2: visibleOnly false skips nothing")
        let many = node("AXWindow", "W", (1...3000).map { node("AXButton", "Button \($0)", el: "e\($0)") })
        let full = render(many, .interactive, max: 5_000, stopped: true, skipped: 1234, app: browser, focus: .init(role: nil))
        check(full.text.utf16.count <= 5_000 && full.text.contains("(1234 off-screen"), "W-2: the limit includes 4 footers",
              "\(full.text.utf16.count)")

        for depth in [20, 1] {
            let fake = Fake()
            fake.failedChildren = ["Broken"]
            let tree = node("AXWindow", "W", [node("AXGroup", "Broken", [node("AXButton", "Lost")]), node("AXButton", "Next")])
            let out = snapshot(tree, fake: fake, set: { $0.maxDepth = depth })
            check(out.walk.stopped && out.text.contains("button \"Next\"") && out.text.contains("the read is not complete"),
                  "W-3: a failed read of the children has a note (maxDepth \(depth))", out.text)
        }

        let bad = node("AXWindow", "W", [node("", "Bad"), node("AXButton", "Next")])
        let focus = snapshot(bad, focus: "").text
        check(focus.contains("\n... (the focus is on an element that could not be read.)"), "S1: an unreadable focus has a note", focus)
        check(!snapshot(bad).text.contains("the focus is"), "S1: no focus, no note")
    }

    static func walkLabels() {
        let fake = Fake()
        let bar = node("AXGroup", [
            node("AXButton", help: "Reload the page"),
            node("AXButton", "Back", help: "Go back"),
            node("AXLink", help: "Opens a page", actions: ["AXPress"], [node("AXStaticText", value: "Docs")]),
            node("AXGroup", help: "Not a control"),
        ])
        same(snapshot(bar, fake: fake).text, "button \"Reload the page\" [e1]\nbutton \"Back\" [e2]\nlink \"Docs\" [e3]",
             "S1: the help is the last label")
        check(!fake.log.contains("help Back") && !fake.log.contains("help AXGroup"), "S1: help is read only when necessary")
        same(snapshot(bigTree(), focus: "AXSecureTextField", app: browser).text,
             render({ var t = bigTree(); mark(&t); return t }(), .interactive, app: browser).text,
             "the walk and the formatter agree on the big tree")
    }

    /// Mark the password field as focused.
    static func mark(_ n: inout Node) {
        if n.role == "AXSecureTextField" { n.focused = true }
        for i in n.children.indices { mark(&n.children[i]) }
    }
}
