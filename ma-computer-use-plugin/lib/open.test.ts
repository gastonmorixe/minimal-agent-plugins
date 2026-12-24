/**
 * Tests of the `open` action on the plugin side: the input rules, its place in a
 * `batch`, and the source rules of the Swift part. No app starts here.
 *
 * @module lib/open.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import { type BatchDeps, executeBatch, resolveRefPath } from "./batch.ts"
import type { DaemonResponse } from "./client.ts"
import { summarize } from "./render.ts"
import { isInputRequest, isMutatingRequest, isReadCall, validateToolInput } from "./routes.ts"

type Body = Record<string, unknown>

const SAFARI = "com.apple.Safari"
const PAGE = "https://example.com/markets?q=1"

/** The body that the helper gives for a good `open`. */
const OPENED: Body = {
  ok: true,
  pid: 501,
  bundleId: SAFARI,
  app: "Safari",
  started: true,
  front: true,
  waitedMs: 900,
  el: "e1",
  title: "Markets",
  bbox: [100, 50, 800, 600],
  windowId: 77,
}

const errorOf = (input: Body): string => {
  const r = validateToolInput(input)
  return r.ok ? "" : r.error
}

describe("the input of open", () => {
  test("accepts bundleId, url, or both", () => {
    for (const params of [
      { bundleId: SAFARI },
      { url: PAGE },
      { bundleId: SAFARI, url: PAGE },
      { bundleId: SAFARI, timeoutMs: 1000 },
      { url: "HTTP://127.0.0.1:8080/a", timeoutMs: 20_000 },
      { url: "https://es.wikipedia.org/wiki/España" },
    ])
      expect([params, errorOf({ action: "open", ...params })]).toEqual([params, ""])
  })

  test("needs an app or a page, and refuses fields that it cannot use", () => {
    expect(errorOf({ action: "open" })).toContain("bundleId or url")
    for (const field of ["pid", "windowId"])
      expect(errorOf({ action: "open", bundleId: SAFARI, [field]: 5 })).toContain(field)
    expect(errorOf({ action: "open", bundleId: SAFARI, el: "e1" })).toContain("el")
    for (const timeoutMs of [999, 20_001, 1500.5, "5000"])
      expect(errorOf({ action: "open", bundleId: SAFARI, timeoutMs })).toContain("1000 to 20000")
  })

  test("permits only http and https, and does not repeat the URL in the error", () => {
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)//secret",
      "slack://open?token=secret",
      "x-apple.systempreferences:secret",
      "data:text/html,secret",
      "about:blank",
      "example.com/secret",
      "https:secret",
      "https://",
      "http:///secret",
      " https://example.com/secret",
      "https://example.com/a secret",
      "https://example.com\\secret",
      "https://example.com/\nsecret",
      "",
      5,
    ]) {
      const error = errorOf({ action: "open", url })
      expect([url, error]).toEqual([url, expect.stringContaining("http:// or https://")])
      expect(error).not.toContain("secret")
    }
  })

  test("is an input action: it is never sent two times, and an old helper does not get it", () => {
    expect(isInputRequest("open")).toBe(true)
    expect(isMutatingRequest("open", {})).toBe(true)
    expect(isReadCall("open", { bundleId: SAFARI })).toBe(false)
  })
})

/** A batch with a fake helper. `sent` has each request but the session requests. */
async function run(sequence: Body[], answers: Record<string, DaemonResponse> = {}, stop = true) {
  const sent: Array<[string, Body]> = []
  const deps: BatchDeps = {
    socketFetch: async (route, body) => {
      if (route === "inputSession") {
        return { status: 200, body: { ok: true, session: "s1", humanSeen: false } }
      }
      sent.push([route, { ...(body as Body) }])
      const ready: Record<string, DaemonResponse> = {
        open: { status: 200, body: OPENED },
        windows: {
          status: 200,
          body: { windows: [{ el: "e2", windowId: 77, title: "Markets" }] },
        },
        find: { status: 200, body: { count: 1, matches: [{ el: "e9", bbox: [10, 10, 20, 20] }] } },
        snapshot: { status: 200, body: { format: "text", content: "10 Year 5.03%" } },
      }
      return answers[route] ?? ready[route] ?? { status: 200, body: { ok: true } }
    },
    endInputSession: async () => {},
    sleep: async () => {},
  }
  const out = await executeBatch({ sequence, stopOnError: stop }, deps)
  if (out.kind !== "done") throw new Error(`the batch ended with ${out.kind}`)
  return { out, sent }
}

const SCROLL: Body = {
  action: "mouse",
  op: "scroll",
  dy: -20,
  windowId: "$0.windowId",
  x: "$0.center[0]",
  y: "$0.center[1]",
}

describe("open in a batch", () => {
  test("open a page, wait, scroll 3 times and read, with the window of open", async () => {
    const { out, sent } = await run([
      { action: "open", bundleId: SAFARI, url: PAGE },
      { action: "wait", for: "title", title: "Markets", pid: "$0.pid", windowId: "$0.windowId" },
      SCROLL,
      SCROLL,
      SCROLL,
      { action: "snapshot", format: "text", windowId: "$0.windowId" },
    ])
    expect(out.body.results.map((r) => r.error)).toEqual(new Array(6).fill(undefined))
    expect(out.body.ok).toBe(true)
    expect(sent.map(([route]) => route)).toEqual([
      "open",
      "windows",
      "mouse",
      "mouse",
      "mouse",
      "snapshot",
    ])
    expect(sent[0]?.[1]).toEqual({ bundleId: SAFARI, url: PAGE, inputSession: "s1" })
    expect(sent[1]?.[1].pid).toBe(501)
    for (const i of [2, 3, 4])
      expect(sent[i]?.[1]).toMatchObject({ windowId: 77, x: 500, y: 350, dy: -20 })
    expect(sent[5]?.[1]).toMatchObject({ windowId: 77, format: "text" })
  })

  test("the pid and the window of open work in each later action that takes them", async () => {
    const target = { pid: "$0.pid", windowId: "$0.windowId" }
    const { out, sent } = await run([
      { action: "open", bundleId: SAFARI },
      { action: "wait", for: "element", role: "AXButton", ...target },
      { action: "find", role: "AXButton", ...target },
      { action: "screenshot", mode: "window", ...target },
      { action: "activate", ...target },
      { action: "key", key: "end", ...target },
      { action: "type", text: "a", ...target },
      { action: "perform", el: "$2.el", axAction: "AXPress" },
      { action: "windows", pid: "$0.pid" },
    ])
    // The fake helper gives no image, and that is only a warning.
    expect(out.body.results.map((r) => r.error)).toEqual(new Array(9).fill(undefined))
    for (const i of [1, 2, 3, 4, 5, 6])
      expect(sent[i]?.[1], sent[i]?.[0]).toMatchObject({ pid: 501, windowId: 77 })
  })

  test("a scroll does not move a window, but it moves an element", async () => {
    const { out } = await run(
      [
        { action: "open", bundleId: SAFARI },
        { action: "find", role: "AXButton" },
        SCROLL,
        SCROLL,
        { action: "mouse", op: "click", x: "$1.center[0]", y: "$1.center[1]" },
      ],
      {},
      false,
    )
    expect(out.body.results.map((r) => r.ok)).toEqual([true, true, true, true, false])
    expect(out.body.results[4]?.error).toContain("possibly moved the UI")
  })

  test("each other input can move the window, so its center is then not valid", async () => {
    for (const step of [
      { action: "key", combo: "cmd+w" },
      { action: "mouse", op: "click", x: 1, y: 1 },
      { action: "perform", el: "e5", axAction: "AXPress" },
    ]) {
      const { out } = await run(
        [{ action: "open", bundleId: SAFARI }, step, SCROLL, SCROLL],
        {},
        false,
      )
      expect([step.action, out.body.results.map((r) => r.ok)]).toEqual([
        step.action,
        [true, true, false, false],
      ])
    }
  })

  test("a caller that does not know if the window moved gets the strict rule", () => {
    const r = resolveRefPath([OPENED], "$0.center[0]", { index: 1, action: "mouse" })
    expect(r.ok).toBe(false)
  })

  test("a stop by the user in open stops the batch, also with stopOnError false", async () => {
    const { out, sent } = await run(
      [{ action: "open", bundleId: SAFARI }, SCROLL],
      {
        open: {
          status: 409,
          body: { ok: false, code: "yielded_to_human", error: "the user is active", opened: true },
        },
      },
      false,
    )
    expect(out.isError).toBe(true)
    expect(sent.map(([route]) => route)).toEqual(["open"])
  })
})

describe("the summary of open", () => {
  test("names the app, the window and the warning, because a batch step has no body", () => {
    expect(summarize("open", OPENED)).toBe('started Safari, window 77 "Markets"')
    expect(
      summarize("open", {
        ...OPENED,
        started: false,
        title: null,
        warning: "possibly the old page",
      }),
    ).toBe("showed Safari, window 77 (possibly the old page)")
    expect(summarize("open", { ...OPENED, page: "not_confirmed" })).toBe(
      'started Safari, window 77 "Markets", page not_confirmed',
    )
    expect(summarize("open", { ...OPENED, windowId: undefined })).toBe(
      'started Safari, window ? "Markets"',
    )
  })
})

describe("the tool text", () => {
  const props = JSON.parse(readFileSync(join(import.meta.dir, "../manifest.json"), "utf8")).headless
    .tools[0].trigger.tool.input_schema.properties

  test("the batch example is correct and runs, with the scroll step 3 times", async () => {
    const text: string = props.url.description
    expect(text).toContain("with the `scroll` step 3 times")
    const steps = JSON.parse(`[${/`(\{.*\})`/.exec(text)?.[1]}]`) as Body[]
    expect(steps.map((s) => s.op ?? s.action)).toEqual(["open", "wait", "scroll", "snapshot"])
    const [first, wait, scroll, read] = steps as [Body, Body, Body, Body]
    const { out, sent } = await run([first, wait, scroll, scroll, scroll, read], {
      windows: { status: 200, body: { windows: [{ windowId: 77, title: "News" }] } },
    })
    expect(out.body.results.map((r) => r.error)).toEqual(new Array(6).fill(undefined))
    for (const [route, body] of sent.slice(2)) expect([route, body.windowId]).toEqual([route, 77])
  })

  test("has the facts of open that the model must have", () => {
    expect(props.action.description).toContain("- `open`: start or show an app, or open a page.")
    expect(props.action.description).toContain("Use it for each new page.")
    expect(props.url.description).toContain('`page:"not_confirmed"`')
    expect(props.timeoutMs.description).toContain("For `open`: 1000 to 20000 (default 10000).")
  })
})

describe("the Swift source", () => {
  const swift = (name: string): string =>
    readFileSync(join(import.meta.dir, "..", "native", "Sources", name), "utf8")
  const code = (name: string): string => swift(name).replace(/\/\/.*$/gm, "")

  test("open starts an app only with the system API, in the background and with no dialog", () => {
    const open = code("OpenApp.swift")
    expect(open).toContain(".openApplication(at:")
    expect(open).toContain("withApplicationAt:")
    expect(open).toContain("activates = false")
    expect(open).toContain("promptsUserIfNeeded = false")
    expect(open).not.toMatch(/Process\(\)|posix_spawn|NSAppleScript|\.post\(/)
  })

  test("windows keeps the error of the read", () => {
    const ax = code("AXService.swift")
    const windows = ax.slice(
      ax.indexOf("static func windows(pid:"),
      ax.indexOf("struct SnapshotOptions"),
    )
    expect(windows).toContain("WindowsRead.of(appEl)")
    expect(windows).not.toContain("appEl.windows")
  })
})
