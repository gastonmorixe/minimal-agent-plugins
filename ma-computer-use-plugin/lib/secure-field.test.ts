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
    expectOrder(funcBody(ax, "find"), ["= el.ownKind()", "label(el.title)"])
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
      expect(bare, name).not.toMatch(
        /\bel\.(title|axDescription|help|identifier|roleDescription)\b/,
      )
      expect(body, name).toContain("SecureField.shown(el.rawValueString, sec)")
      expect(body, name).toContain('["unreadable"] = true')
    }
  })

  test("the raw value is read only through a rule", () => {
    expect(ax.replace(/SecureField\.(shown|matches)\(el\.rawValueString/g, "")).not.toContain(
      "rawValueString",
    )
    // `getValue` has the one raw fallback. `setValue` has the attribute name.
    expect(ax.match(/kAXValueAttribute/g)?.length).toBe(2)
    for (const file of readdirSync(SOURCES).filter((f) => f.endsWith(".swift"))) {
      expect(swift(file), file).not.toMatch(/\bvalueString\b/)
      if (file === "AXService.swift" || file === "AXElement.swift") continue
      expect(swift(file), file).not.toMatch(/kAXValueAttribute|\brawValueString\b|"AXValue"/)
    }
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
      "logBodyChecks",
      "privateModeChecks",
      "privateFilesOnDisk",
    ]) {
      expect(self.match(new RegExp(`\\b${name}\\(\\)`, "g"))?.length, name).toBe(2)
    }
  })
})
