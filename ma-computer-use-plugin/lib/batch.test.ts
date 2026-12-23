/**
 * Unit tests for P0-3: universal `batch` (multi-step execution, `$prev`/`$N`
 * ref chaining, screenshot attachment forwarding, compact output) and
 * TS-polled `wait` (`element`, `gone`, `title`, `focused`, timeout, abort),
 * plus `windowId`/`el`/`snapshot format`/`includeMenuBar` route validation.
 *
 * @module lib/batch.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { dispose, resetConsecutiveTimeouts, runWithDeps } from "../handlers/computer.ts"

import { executeBatch, executeWait, resolveRefPath, resolveStepRefs } from "./batch.ts"
import { HelperTimeoutError } from "./client.ts"
import { renderContent, summarize } from "./render.ts"
import { MAX_BATCH_STEPS, validateToolInput } from "./routes.ts"
import type { TUIContext } from "./types.ts"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02])
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64")

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-batch-"))
  dispose()
  resetConsecutiveTimeouts()
})
afterEach(() => {
  dispose()
  resetConsecutiveTimeouts()
  rmSync(dir, { recursive: true, force: true })
})

function makeCtx(input: Record<string, unknown>, abort?: AbortSignal): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
    env: {},
    abort: abort ?? new AbortController().signal,
  } as unknown as TUIContext
}

function makeFakeClock(): {
  now: () => number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
} {
  let t = 1_000
  return {
    now: () => t,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error("aborted")
      t += ms
    },
  }
}

describe("route validation for windowId, el, snapshot format, wait and batch", () => {
  test("accepts windowId, el, format and includeMenuBar on targeted actions", () => {
    const snap = validateToolInput({
      action: "snapshot",
      windowId: 1234,
      el: "e1",
      format: "text",
      includeMenuBar: false,
    })
    expect(snap.ok).toBe(true)

    const act = validateToolInput({ action: "activate", windowId: 55, el: "e2" })
    expect(act.ok).toBe(true)

    const badFormat = validateToolInput({ action: "snapshot", format: "path" })
    expect(badFormat.ok).toBe(false)

    const badShotFormat = validateToolInput({ action: "screenshot", format: "text" })
    expect(badShotFormat.ok).toBe(false)

    const badWindow = validateToolInput({ action: "find", windowId: 0 })
    expect(badWindow.ok).toBe(false)

    const badMenu = validateToolInput({ action: "find", includeMenuBar: "yes" })
    expect(badMenu.ok).toBe(false)
  })

  test("validates wait parameters and filter requirements", () => {
    expect(validateToolInput({ action: "wait" }).ok).toBe(false)
    expect(validateToolInput({ action: "wait", for: "load" }).ok).toBe(false)
    expect(validateToolInput({ action: "wait", for: "element" }).ok).toBe(false)
    expect(validateToolInput({ action: "wait", for: "element", role: "AXButton" }).ok).toBe(true)
    expect(validateToolInput({ action: "wait", for: "gone", title: "Loading" }).ok).toBe(true)
    expect(validateToolInput({ action: "wait", for: "title" }).ok).toBe(true)
    expect(validateToolInput({ action: "wait", for: "focused" }).ok).toBe(true)
    expect(validateToolInput({ action: "wait", for: "title", timeoutMs: 10 }).ok).toBe(false)
    expect(validateToolInput({ action: "wait", for: "title", pollMs: 5 }).ok).toBe(false)
  })

  test("validates batch sequence length, nesting and step actions", () => {
    expect(validateToolInput({ action: "batch" }).ok).toBe(false)
    expect(validateToolInput({ action: "batch", sequence: [] }).ok).toBe(false)
    expect(
      validateToolInput({
        action: "batch",
        sequence: Array.from({ length: MAX_BATCH_STEPS + 1 }, () => ({ action: "ping" })),
      }).ok,
    ).toBe(false)
    expect(
      validateToolInput({
        action: "batch",
        sequence: [{ action: "batch", sequence: [{ action: "ping" }] }],
      }).ok,
    ).toBe(false)
    expect(validateToolInput({ action: "batch", sequence: [{ action: "nope" }] }).ok).toBe(false)

    // Also accepts `steps` alias when an array is passed.
    const alias = validateToolInput({
      action: "batch",
      steps: [{ action: "ping" }],
    })
    expect(alias.ok).toBe(true)
    if (alias.ok) {
      expect(Array.isArray(alias.body.sequence)).toBe(true)
      expect(alias.body.steps).toBeUndefined()
    }
  })
})

describe("ref chaining (resolveRefPath and resolveStepRefs)", () => {
  const results = [
    { windows: [{ el: "w1", windowId: 777, title: "Bloomberg" }] },
    { matches: [{ el: "e42", role: "AXLink", bbox: [10, 20, 30, 40] }], count: 1 },
  ]

  test("resolves $prev and $N paths while preserving scalar types", () => {
    expect(resolveRefPath(results, "$0.windows[0].windowId")).toEqual({ ok: true, value: 777 })
    expect(resolveRefPath(results, "$prev.matches[0].el")).toEqual({ ok: true, value: "e42" })
    expect(resolveRefPath(results, "$1.matches[0].bbox[1]")).toEqual({ ok: true, value: 20 })
  })

  test("resolves the shorthand ref field and keeps an embedded ref as literal text", () => {
    const r = resolveStepRefs(
      {
        action: "perform",
        ref: "$prev.matches[0].el",
        windowId: "$0.windows[0].windowId",
        note: "title=$0.windows[0].title",
        axAction: "AXPress",
      },
      results,
    )
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.resolved.el).toBe("e42")
      expect(r.resolved.ref).toBeUndefined()
      expect(r.resolved.windowId).toBe(777)
      expect(r.resolved.note).toContain(".windows[0].title")
      expect(r.resolved.note).not.toContain("Bloomberg")
    }
  })

  test("rejects out-of-bounds, missing keys and prototype-chain keys", () => {
    expect(resolveRefPath([], "$prev.el").ok).toBe(false)
    expect(resolveRefPath(results, "$9.el").ok).toBe(false)
    expect(resolveRefPath(results, "$0.windows[5].el").ok).toBe(false)
    expect(resolveRefPath(results, "$0.__proto__").ok).toBe(false)
    expect(resolveRefPath(results, "$0.constructor").ok).toBe(false)
  })
})

describe("executeWait", () => {
  test("element polls find until match appears and exposes top-level el", async () => {
    const clock = makeFakeClock()
    let calls = 0
    const res = await executeWait(
      { for: "element", role: "AXButton", title: "Submit", timeoutMs: 1000, pollMs: 100 },
      {
        ...clock,
        socketFetch: async (route) => {
          expect(route).toBe("find")
          calls += 1
          if (calls < 3) return { status: 200, body: { matches: [], count: 0 } }
          return { status: 200, body: { matches: [{ el: "e9", title: "Submit" }], count: 1 } }
        },
      },
    )
    expect(res.kind).toBe("done")
    if (res.kind !== "done") return
    expect(res.isError).toBe(false)
    expect(res.body.el).toBe("e9")
    expect(res.body.polls).toBe(3)
    expect(res.body.waitedMs).toBe(200)
  })

  test("gone polls find until count drops to zero", async () => {
    const clock = makeFakeClock()
    let calls = 0
    const res = await executeWait(
      { for: "gone", title: "Spinner", timeoutMs: 1000, pollMs: 100 },
      {
        ...clock,
        socketFetch: async () => {
          calls += 1
          return calls === 1
            ? { status: 200, body: { matches: [{ el: "e1" }], count: 1 } }
            : { status: 200, body: { matches: [], count: 0 } }
        },
      },
    )
    expect(res.kind).toBe("done")
    if (res.kind !== "done") return
    expect(res.isError).toBe(false)
    expect(res.body.polls).toBe(2)
  })

  test("title matches substring or waits for title change when omitted", async () => {
    const clock = makeFakeClock()
    let calls = 0
    const sub = await executeWait(
      { for: "title", title: "bloomberg", windowId: 77, timeoutMs: 1000, pollMs: 100 },
      {
        ...clock,
        socketFetch: async () => {
          calls += 1
          return {
            status: 200,
            body: {
              windows: [
                {
                  el: "w77",
                  windowId: 77,
                  pid: 70, // the owner lookup reads it from `targets`
                  title: calls < 2 ? "Start Page" : "Bloomberg Markets",
                },
              ],
            },
          }
        },
      },
    )
    expect(sub.kind).toBe("done")
    if (sub.kind === "done") {
      expect(sub.isError).toBe(false)
      expect(sub.body.title).toBe("Bloomberg Markets")
    }

    let changeCalls = 0
    const changed = await executeWait(
      { for: "title", timeoutMs: 1000, pollMs: 100 },
      {
        ...makeFakeClock(),
        socketFetch: async () => {
          changeCalls += 1
          return {
            status: 200,
            body: {
              windows: [{ el: "w1", windowId: 1, title: changeCalls === 1 ? "Old" : "New" }],
            },
          }
        },
      },
    )
    expect(changed.kind).toBe("done")
    if (changed.kind === "done") {
      expect(changed.isError).toBe(false)
      expect(changed.body.title).toBe("New")
    }
  })

  test("focused matches filter and times out cleanly when unmet", async () => {
    const clock = makeFakeClock()
    const res = await executeWait(
      { for: "focused", role: "AXTextField", timeoutMs: 250, pollMs: 100 },
      {
        ...clock,
        socketFetch: async () => ({ status: 200, body: { el: "e1", role: "AXButton" } }),
      },
    )
    expect(res.kind).toBe("done")
    if (res.kind !== "done") return
    expect(res.isError).toBe(true)
    expect(String(res.body.error)).toContain("timed out")
  })

  test("returns aborted immediately when AbortSignal fires", async () => {
    const ac = new AbortController()
    ac.abort()
    const res = await executeWait(
      { for: "title", timeoutMs: 5000, pollMs: 100 },
      {
        signal: ac.signal,
        socketFetch: async () => ({ status: 200, body: { windows: [] } }),
      },
    )
    expect(res.kind).toBe("aborted")
  })
})

describe("executeBatch and runWithDeps integration", () => {
  const baseDeps = () => ({
    extract: () => ({ ok: true as const, path: "/bin/ComputerUseHelper" }),
    ensure: async () => ({ ok: true as const, spawned: false }),
    lease: false as const,
    env: { CUD_DIR: dir },
    ...makeFakeClock(),
  })

  test("collapses find -> AXScrollToVisible -> AXPress -> wait -> screenshot into 1 call with attachments", async () => {
    const shotPath = join(dir, "after.png")
    writeFileSync(shotPath, PNG_BYTES)
    let ensureCalls = 0
    const seen: Array<{ route: string; body: Record<string, unknown> }> = []

    const res = await runWithDeps(
      makeCtx({
        action: "batch",
        sequence: [
          { action: "find", role: "AXLink", title: "Headline" },
          { action: "perform", el: "$prev.matches[0].el", axAction: "AXScrollToVisible" },
          { action: "perform", el: "$0.matches[0].el", axAction: "AXPress" },
          { action: "wait", for: "title", title: "Article", timeoutMs: 1000, pollMs: 100 },
          { action: "screenshot", mode: "window", windowId: "$prev.windowId" },
        ],
      }),
      {
        ...baseDeps(),
        ensure: async () => {
          ensureCalls += 1
          return { ok: true as const, spawned: false }
        },
        socketFetch: async (route, body) => {
          seen.push({ route, body: body ?? {} })
          if (route === "find") {
            return { status: 200, body: { matches: [{ el: "e77", title: "Headline" }], count: 1 } }
          }
          if (route === "perform") {
            return { status: 200, body: { ok: true } }
          }
          if (route === "windows") {
            return {
              status: 200,
              body: { windows: [{ el: "w9", windowId: 900, title: "Article - News" }] },
            }
          }
          if (route === "screenshot") {
            return {
              status: 200,
              body: { mode: "window", windowId: 900, path: shotPath, width: 800, height: 600 },
            }
          }
          return { status: 200, body: { ok: true } }
        },
      },
    )

    // ensureDaemon runs once for the whole batch.
    expect(ensureCalls).toBe(1)
    expect(seen.map((s) => s.route)).toEqual([
      "find",
      "perform",
      "perform",
      "windows",
      "screenshot",
    ])
    expect(seen[1]?.body.el).toBe("e77")
    expect(seen[2]?.body.el).toBe("e77")
    expect(seen[4]?.body.windowId).toBe(900)

    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBe(false)
    expect(res.attachments).toHaveLength(1)
    if (res.attachments?.[0] && "bytes" in res.attachments[0]) {
      expect(res.attachments[0].bytes).toEqual(PNG_BYTES)
    }
    const parsed = JSON.parse(res.content) as {
      ok: boolean
      completed: number
      total: number
      results: unknown[]
      last: { path: string }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.completed).toBe(5)
    expect(parsed.total).toBe(5)
    expect(parsed.last.path).toBe(shotPath)
  })

  test("redacts raw base64 inside batch last body while forwarding attachment", async () => {
    const res = await runWithDeps(
      makeCtx({
        action: "batch",
        sequence: [
          { action: "activate", bundleId: "com.apple.Safari" },
          { action: "screenshot", mode: "screen", format: "base64" },
        ],
      }),
      {
        ...baseDeps(),
        socketFetch: async (route) =>
          route === "screenshot"
            ? { status: 200, body: { mode: "screen", base64: PNG_BASE64, width: 10, height: 10 } }
            : { status: 200, body: { ok: true } },
      },
    )
    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBe(false)
    expect(res.attachments).toHaveLength(1)
    expect(res.content).toContain("base64 chars omitted")
    expect(res.content).not.toContain(PNG_BASE64)
  })

  test("stops on first error by default and continues when stopOnError is false", async () => {
    let calls = 0
    const stopped = await executeBatch(
      {
        sequence: [{ action: "perform", el: "e1", axAction: "AXPress" }, { action: "ping" }],
        stopOnError: true,
      },
      {
        ...makeFakeClock(),
        socketFetch: async () => {
          calls += 1
          return { status: 409, body: { error: "stale handle e1" } }
        },
      },
    )
    expect(calls).toBe(1)
    expect(stopped.kind).toBe("done")
    if (stopped.kind === "done") {
      expect(stopped.isError).toBe(true)
      expect(stopped.body.completed).toBe(1)
      expect(stopped.body.total).toBe(2)
    }

    let contCalls = 0
    const continued = await executeBatch(
      {
        sequence: [{ action: "perform", el: "e1", axAction: "AXPress" }, { action: "ping" }],
        stopOnError: false,
      },
      {
        ...makeFakeClock(),
        socketFetch: async (route) => {
          contCalls += 1
          return route === "perform"
            ? { status: 409, body: { error: "stale handle e1" } }
            : { status: 200, body: { version: "0.1.0" } }
        },
      },
    )
    expect(contCalls).toBe(2)
    expect(continued.kind).toBe("done")
    if (continued.kind === "done") {
      expect(continued.isError).toBe(true)
      expect(continued.body.completed).toBe(2)
    }
  })

  test("propagates capture_timeout and HelperTimeoutError as infraError", async () => {
    const cap = await runWithDeps(
      makeCtx({ action: "batch", sequence: [{ action: "screenshot", mode: "screen" }] }),
      {
        ...baseDeps(),
        socketFetch: async () => ({
          status: 200,
          body: { code: "capture_timeout", error: "capture worker timed out" },
        }),
      },
    )
    expect(cap.kind).toBe("tool_result")
    if (cap.kind === "tool_result") {
      expect(cap.is_error).toBe(true)
      expect(cap.infraError).toBe("capture_timeout")
    }

    const ht = await runWithDeps(makeCtx({ action: "batch", sequence: [{ action: "ping" }] }), {
      ...baseDeps(),
      socketFetch: async () => {
        throw new HelperTimeoutError("ping", 30_000)
      },
    })
    expect(ht.kind).toBe("tool_result")
    if (ht.kind === "tool_result") {
      expect(ht.is_error).toBe(true)
      expect(ht.infraError).toBe("helper_timeout")
    }
  })

  test("summarize and renderContent format wait and batch outputs cleanly", () => {
    expect(summarize("wait", { ok: true, for: "title", waitedMs: 320 })).toBe(
      "title matched in 320ms",
    )
    expect(summarize("batch", { ok: true, completed: 4, total: 4 })).toBe("4/4 step(s)")
    expect(summarize("batch", { ok: false, completed: 2, total: 4 })).toBe("failed at 2/4")
    expect(renderContent({ last: { base64: "abcd".repeat(50) } })).toContain("base64 chars omitted")
  })
})
