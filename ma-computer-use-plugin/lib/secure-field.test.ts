/**
 * Tests of H-06: a secure (password) field. The first part tests the `wait`
 * rules with a fake daemon. The second part reads the Swift source and finds a
 * read path that a merge disconnected from the rules in `SecureField.swift`.
 * No helper runs.
 *
 * @module lib/secure-field.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { executeWait, type WaitOutcome } from "./batch.ts"

const SOURCES = join(import.meta.dir, "..", "native", "Sources")
const swift = (name: string): string => readFileSync(join(SOURCES, name), "utf8")

async function wait(
  body: Record<string, unknown>,
  answer: Record<string, unknown>,
): Promise<Extract<WaitOutcome, { kind: "done" }>> {
  let t = 0
  const r = await executeWait(
    { timeoutMs: 300, pollMs: 100, ...body },
    {
      now: () => t,
      sleep: async (ms) => {
        t += ms
      },
      socketFetch: async () => ({ status: 200, body: answer }),
    },
  )
  if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
  return r
}

describe("H-06: wait and a secure field", () => {
  test("wait focused: valueContains does not match the redaction text", async () => {
    const element = { el: "e1", role: "AXTextField", value: "[redacted]" }
    for (const valueContains of ["redacted", "[redacted]", "RED"]) {
      expect((await wait({ for: "focused", valueContains }, { element })).isError).toBe(true)
    }
    expect((await wait({ for: "focused", role: "AXTextField" }, { element })).isError).toBe(false)
  })

  test("wait focused: valueContains matches a plain value", async () => {
    const element = { el: "e1", value: "text that was redacted" }
    expect((await wait({ for: "focused", valueContains: "redacted" }, { element })).isError).toBe(
      false,
    )
  })

  test("wait gone: 0 matches with truncated is no success", async () => {
    const body = { for: "gone", valueContains: "Loading" }
    const none = { matches: [], count: 0 }
    expect((await wait(body, { ...none, truncated: true })).isError).toBe(true)
    expect((await wait(body, { ...none, truncated: false })).isError).toBe(false)
  })
})

/** The text of one `static func` of a Swift enum, without its comments. */
function funcBody(source: string, name: string): string {
  const start = source.indexOf(`    static func ${name}(`)
  const end = source.indexOf("\n    }\n", start)
  if (start < 0 || end < 0) throw new Error(`static func ${name} not found`)
  return source.slice(start, end).replace(/\/\/.*$/gm, "")
}

/** Expect that `parts` are all in `text`, in this sequence. */
function expectOrder(text: string, parts: string[]): void {
  let from = 0
  for (const part of parts) {
    const at = text.indexOf(part, from)
    expect(at, `"${part}" is missing or too late`).toBeGreaterThanOrEqual(0)
    from = at + part.length
  }
}

describe("H-06: each Swift read path uses the secure rules", () => {
  const ax = swift("AXService.swift")

  test("the verdict comes before the first text read", () => {
    expectOrder(funcBody(ax, "snapshot"), ["= el.ownKind()", "label(el.title)"])
    // No argument: `find` must read the subrole of each element, also of a
    // container, because an app can put the secure subrole on it.
    expectOrder(funcBody(ax, "find"), ["= el.ownKind()", "= label(checked(el.rawText("])
    expectOrder(funcBody(ax, "describeElement"), ["= el.secureKind()", "label(el.title)"])
    expectOrder(funcBody(ax, "getValue"), [
      "el.secureKind()",
      "SecureField.shown(el.rawValueString",
      "String(describing: v)",
    ])
    expectOrder(funcBody(ax, "setValue"), [
      "SecureField.setValueError(el.secureKind().verdict)",
      "return blocked",
      "el.set(",
    ])
  })

  test("each text that can hold the value goes through a rule", () => {
    for (const name of ["snapshot", "find", "describeElement"]) {
      const body = funcBody(ax, name)
      const bare = body
        .replace(/\blabel\(el\.(title|axDescription|help)\)/g, "")
        .replace(/\bfixedLabel\(el\.(identifier|roleDescription)\)/g, "")
        .replace(/\blabel\(checked\(el\.rawText\(kAX(Title|Description|Help)Attribute\)\)\)/g, "")
        .replace(/\bfixedLabel\(checked\(el\.rawText\(kAXIdentifierAttribute\)\)\)/g, "")
      expect(bare, name).not.toMatch(/\brawText\b/)
      expect(bare, name).not.toMatch(
        /\bel\.(title|axDescription|help|identifier|roleDescription)\b/,
      )
      expect(body, name).toContain(
        name === "find"
          ? "SecureField.shown(checked(el.rawValueRead()), sec)"
          : "SecureField.shown(el.rawValueString, sec)",
      )
      expect(body, name).toContain('["unreadable"] = true')
    }
  })

  test("the raw value is read only through a rule", () => {
    // The compact snapshot has one raw read. The walk is its only caller, and
    // only for an element that is not secure.
    const source =
      "func value(_ e: AXUIElement) -> String? { AXService.reading(e) { $0.rawValueString } }"
    expect(ax.split(source)).toHaveLength(2)
    expect(
      ax
        .replace(source, "")
        .replace(/SecureField\.shown\(el\.rawValueString/g, "")
        .replace("SecureField.shown(checked(el.rawValueRead())", ""),
    ).not.toMatch(/rawValue(String|Read)/)
    const walk = swift("SnapshotWalk.swift")
    expect(walk).toContain("if !kind.secure { n.value = ask { source.value(e) } }")
    expect(walk.match(/source\.value\(/g)).toHaveLength(1)
    // `getValue` has the one raw fallback. `setValue` has the attribute name.
    expect(ax.match(/kAXValueAttribute/g)?.length).toBe(2)
    for (const file of readdirSync(SOURCES).filter((f) => f.endsWith(".swift"))) {
      expect(swift(file), file).not.toMatch(/\bvalueString\b/)
      if (file === "AXService.swift" || file === "AXElement.swift") continue
      expect(swift(file), file).not.toMatch(/kAXValueAttribute|\brawValue(String|Read)\b|"AXValue"/)
    }
  })

  test("the compact snapshot filters each label and does not walk into a secure field", () => {
    const walk = swift("SnapshotWalk.swift")
    expectOrder(walk, [
      "kind.secure ? ask { source.secret(e) } ?? .failed : .absent",
      "SecureField.label(ask(read), secret: secret, kind.secure ? .secure : .plain)",
      "n.title = text { source.title(e) }",
      "n.description = text { source.description(e) }",
      "n.help = text { source.help(e) }",
      "if !kind.secure {\n                let answer = ask { source.children(e) }",
    ])
    for (const read of ["title", "description", "help", "secret", "children"])
      expect(walk.split(`source.${read}(`), read).toHaveLength(2)
    expectOrder(ax, [
      "struct AXSource: SnapshotSource",
      "AXService.reading(e) { $0.ownKind() }",
      "k.verdict != .unreadable",
      "{ $0.secretForCompare() }",
      "secureKind().verdict",
    ])
    expect(funcBody(ax, "snapshotText")).toContain("checkRoot: windowRoot != nil")
  })

  test("the compact snapshot leaves its short timeout on no element", () => {
    const from = ax.indexOf("struct AXSource: SnapshotSource {")
    const source = ax.slice(from, ax.indexOf("\n}\n", from))
    // Each use of an element is in `reading`, which resets the timeout.
    const bare = source
      .replaceAll("AXService.reading(e) {", "")
      .replace("CFEqual(a, b)", "")
      .replace("Registry.shared.put(e)", "")
    expect(source.match(/AXService\.reading\(e\)/g)).toHaveLength(11)
    expect(bare).not.toMatch(/\be\.|\(e\)|\btimed\b|SetMessagingTimeout/)
    expectOrder(ax, ["static func reading<T>(", "defer { untimed(el) }", "return body(timed(el))"])
    for (const name of ["snapshotText", "find"])
      expect(funcBody(ax, name), name).not.toContain("SetMessagingTimeout")
  })

  test("each walk stops when the client is gone, at the client limit, or when the app is stuck", () => {
    expectOrder(funcBody(ax, "snapshotText"), [
      "shortWalkEnd(endsAt: endsAt,",
      "func stopped() -> Bool {",
      "stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd",
      "stopped() ? nil : appEl.value(",
      "AXSource(onStuck: { stuck = true })",
      "expired: stopped)",
    ])
    expectOrder(ax, ["struct AXSource: SnapshotSource", "AXService.appIsStuck(", "{ onStuck() }"])
    const route = swift("Router.swift")
    const reads = route.match(/AXService\.(snapshot|snapshotText|find)\([\s\S]*?\)\)\n/g) ?? []
    expect(reads).toHaveLength(3)
    for (const read of reads) expect(read).toContain("clientGone: clientGone, endsAt: endsAt")
  })

  test("a snapshot request with no format gets the JSON of an old helper", () => {
    const route = swift("Router.swift")
    expectOrder(route, [
      "switch snapshotFormat(body) {",
      "case .json:",
      "AXService.snapshot(",
      "case .compact(let mode):",
      "AXService.snapshotText(",
    ])
    expect(route).toContain('guard body.any("format") != nil else { return .json }')
  })

  test("find filters each text of the title test and uses the rules of FindSearch", () => {
    expectOrder(funcBody(ax, "find"), [
      "lazy var ownTitle = label(checked(el.rawText(kAXTitleAttribute)))",
      "lazy var ownDescription = label(checked(el.rawText(kAXDescriptionAttribute)))",
      "lazy var ownHelp = label(checked(el.rawText(kAXHelpAttribute)))",
      "lazy var ownValue = SecureField.shown(checked(el.rawValueRead()), sec)",
      "field(holding: title, title: ownTitle, description: ownDescription, help: ownHelp)",
      "fixedLabel(checked(el.rawText(kAXIdentifierAttribute))) == identifier",
      "SecureField.matches(ownValue, contains: valueContains, sec)",
      "search.hasPlace(field)",
      "Registry.shared.put(el)",
      "search.add(m, field)",
      "return search.result",
    ])
  })

  test("a filter read with no answer makes the find result truncated (W-A)", () => {
    expectOrder(funcBody(ax, "find"), [
      "func checked(",
      "guard search.hasTime() else { return nil }",
      "if filterReadFailed(error) { search.missedPart() }",
      "SecureField.titleTestIsBlind(title, othersMatch: ok, secret: secret) { search.missedPart() }",
      "FindSearch.field(",
    ])
  })

  test("find has a deadline, and a timeout for each element that it resets", () => {
    expectOrder(funcBody(ax, "find"), [
      "shortWalkEnd(endsAt: endsAt,",
      "stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd",
      "reading(walkRoot) { $0.role }",
      "FindSearch(limit: min(max(1, limit), 500), expired: stopped)",
      "guard search.enter(depth: depth) else { return }",
      "defer { untimed(el) }",
      "_ = timed(el)",
      "= el.ownKind()",
      "appIsStuck(",
      "guard search.hasTime() else { return }",
      "guard search.hasTime() else { return }",
      "el.rawRead(kAXChildrenAttribute",
      "guard search.hasRoom() else { break }",
    ])
  })

  test("find reads the secret one time, before each label", () => {
    const find = funcBody(ax, "find")
    expectOrder(find, [
      "sec == .secure ? el.secretForCompare() : .absent",
      "SecureField.label(s, secret: secret, sec)",
      "label(checked(el.rawText(kAXTitleAttribute)))",
    ])
    expect(find.match(/secretForCompare/g)).toHaveLength(1)
    // One read of each text, for the filter and for the match.
    for (const name of ["Title", "Description", "Help"])
      expect(find.split(`kAX${name}Attribute`), name).toHaveLength(2)
    expect(find.match(/rawValueRead/g)).toHaveLength(1)
  })

  test("a walk stops at a secure field, and find keeps its children error", () => {
    expectOrder(funcBody(ax, "snapshot"), ["SecureField.walksChildren(sec)", "el.children"])
    expectOrder(funcBody(ax, "find"), [
      "SecureField.valueTestIsBlind(",
      "SecureField.matches(",
      "guard SecureField.walksChildren(sec) else { return }",
      "el.rawRead(kAXChildrenAttribute",
      "childrenReadFailed(err)",
    ])
  })

  test("the action log gets only the redacted body and private modes", () => {
    const log = swift("Safety.swift")
    expect(log).toContain('record["body"] = SecureField.logBody(body)')
    expect(log.match(/\bbody\b(?!:)/g)?.length).toBe(2)
    expectOrder(log, [
      "Paths.makePrivateDir(dir, owned: Paths.ownsDir(dir))",
      "Paths.appendPrivate(",
    ])
    expect(swift("HTTPServer.swift")).toContain(
      "try Paths.makePrivateDir(dir, owned: Paths.ownsDir(dir))",
    )
    expect(swift("ScreenshotService.swift")).toContain(
      "try Paths.makePrivateDir(req.outputDir, owned: Paths.ownsDir(req.outputDir))",
    )
  })

  test("the self-test runs the secure and the mode checks", () => {
    const self = swift("SelfTest.swift")
    for (const name of [
      "secureFieldChecks",
      "snapshotRequestChecks",
      "findChecks",
      "logBodyChecks",
      "privateModeChecks",
      "privateFilesOnDisk",
    ]) {
      expect(self.match(new RegExp(`\\b${name}\\(\\)`, "g"))?.length, name).toBe(2)
    }
    expect(self).toContain("SnapshotFormatTests.run()")
  })
})
