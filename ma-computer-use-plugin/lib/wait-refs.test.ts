/**
 * Tests of the `wait` error rules (H-04), the `wait` target rules, and the
 * batch ref rules (H-01). The daemon and the clock are fakes.
 *
 * @module lib/wait-refs.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import {
  executeBatch,
  executeWait,
  type OrchestratorDeps,
  resolveStepRefs,
  type WaitOutcome,
} from "./batch.ts"
import { type DaemonResponse, HelperTimeoutError, type SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import { validateToolInput } from "./routes.ts"
import type { TUIContext } from "./types.ts"

type Body = Record<string, unknown>
type Done = Extract<WaitOutcome, { kind: "done" }>

function clock(): Pick<Required<OrchestratorDeps>, "now" | "sleep"> {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
  }
}

const ok = (body: Body): DaemonResponse => ({ status: 200, body })

async function wait(body: Body, socketFetch: SocketFetch): Promise<Done> {
  const r = await executeWait({ timeoutMs: 500, pollMs: 100, ...body }, { ...clock(), socketFetch })
  if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
  return r
}

describe("H-04: wait errors", () => {
  for (const status of [400, 403]) {
    test(`status ${status} stops at once with that error`, async () => {
      for (const cond of ["element", "gone", "title", "focused"]) {
        let calls = 0
        const r = await wait({ for: cond, role: "AXButton" }, async () => {
          calls += 1
          return { status, body: { error: "Accessibility permission not granted" } }
        })
        expect(calls).toBe(1)
        expect(r.isError).toBe(true)
        expect(String(r.body.error)).toContain("Accessibility permission not granted")
        expect(String(r.body.error)).not.toContain("timed out")
      }
    })
  }

  test("a transient error continues, and a later match is a success", async () => {
    let calls = 0
    const r = await wait({ for: "element", role: "AXButton" }, async () => {
      calls += 1
      if (calls === 1) return { status: 500, body: { error: "busy" } }
      if (calls === 2) throw new Error("ECONNREFUSED")
      return ok({ matches: [{ el: "e5" }], count: 1 })
    })
    expect(calls).toBe(3)
    expect(r.isError).toBe(false)
    expect(r.body.el).toBe("e5")
  })

  test("the timeout error includes the last transient error", async () => {
    let calls = 0
    const r = await wait({ for: "element", role: "AXButton" }, async () => {
      calls += 1
      return ok({ error: `app not found ${calls}` })
    })
    expect(r.isError).toBe(true)
    expect(String(r.body.error)).toContain("timed out")
    expect(String(r.body.error)).toContain(`app not found ${calls}`)
  })

  test("a poll timeout is a wait timeout, never helper_timeout", async () => {
    const limits: Array<number | undefined> = []
    const { now, sleep } = clock()
    let extra = 0
    const r = await runWithDeps(
      {
        trigger: {
          type: "tool",
          name: "Computer",
          input: { action: "wait", for: "element", role: "AXButton", timeoutMs: 500 },
        },
        packageDir: "/pkg",
        cwd: "/work",
      } as unknown as TUIContext,
      {
        extract: () => ({ ok: true, path: "/bin/helper" }),
        ensure: async () => ({ ok: true }),
        lease: false,
        now: () => now() + extra,
        sleep,
        socketFetch: async (route, _body, opts) => {
          limits.push(opts?.timeoutMs)
          extra += opts?.timeoutMs ?? 30_000
          throw new HelperTimeoutError(route, opts?.timeoutMs ?? 30_000)
        },
      },
    )
    if (r.kind !== "tool_result") throw new Error("unexpected kind")
    expect(limits).toEqual([500])
    expect(r.is_error).toBe(true)
    expect(r.infraError).toBeUndefined()
    expect(r.content).toContain("wait timed out")
    expect(r.content).toContain("did not answer")
  })
})

describe("wait targets", () => {
  test("title with a windowId of a background app finds the owner pid one time", async () => {
    const seen: Array<{ route: string; body: Body }> = []
    let polls = 0
    const r = await wait({ for: "title", windowId: 77, title: "Done" }, async (route, body) => {
      seen.push({ route, body: body ?? {} })
      if (route === "targets") {
        return ok({
          windows: [
            { windowId: 5, pid: 50 },
            { windowId: 77, pid: 4242 },
          ],
        })
      }
      if (body?.pid !== 4242) return ok({ windows: [{ windowId: 5, title: "Front app" }] })
      polls += 1
      return ok({ windows: [{ windowId: 77, title: polls < 3 ? "Load" : "Done", el: "e9" }] })
    })
    expect(r.isError).toBe(false)
    expect(r.body.windowId).toBe(77)
    expect(seen.map((s) => s.route)).toEqual(["targets", "windows", "windows", "windows"])
    expect(seen[0]?.body.visibleOnly).toBe(false)
  })

  test("title with a pid or bundleId does no lookup", async () => {
    for (const target of [{ pid: 7 }, { bundleId: "com.apple.Safari" }]) {
      const routes: string[] = []
      const r = await wait({ for: "title", windowId: 77, title: "x", ...target }, async (route) => {
        routes.push(route)
        return ok({ windows: [{ windowId: 77, title: "x" }] })
      })
      expect(r.isError).toBe(false)
      expect(routes).toEqual(["windows"])
    }
  })

  test("title with an unknown windowId stops with a clear error", async () => {
    const routes: string[] = []
    const r = await wait({ for: "title", windowId: 77 }, async (route) => {
      routes.push(route)
      return ok({ windows: [] })
    })
    expect(routes).toEqual(["targets"])
    expect(r.isError).toBe(true)
    expect(String(r.body.error)).toContain("windowId 77")
  })

  test("title rejects el and names windowId", () => {
    const v = validateToolInput({ action: "wait", for: "title", el: "e4" })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.error).toContain("windowId")
    expect(validateToolInput({ action: "wait", for: "gone", role: "x", el: "e4" }).ok).toBe(true)
  })

  test("gone: code target_gone is a success", async () => {
    let calls = 0
    const r = await wait({ for: "gone", role: "AXSheet", windowId: 77 }, async () => {
      calls += 1
      return { status: 404, body: { error: "windowId not found", code: "target_gone" } }
    })
    expect(calls).toBe(1)
    expect(r.isError).toBe(false)
    expect(r.body).toMatchObject({ ok: true, for: "gone", count: 0 })
  })

  test("gone: 0 matches of a truncated search are not a success (W3)", async () => {
    const cut = await wait({ for: "gone", role: "AXSheet" }, async () =>
      ok({ matches: [], count: 0, truncated: true }),
    )
    expect(cut.isError).toBe(true)
    expect(String(cut.body.error)).toContain("truncated")
    expect(String(cut.body.error)).not.toContain("or el")

    let calls = 0
    const later = await wait({ for: "gone", role: "AXSheet" }, async () => {
      calls += 1
      return ok({ matches: [], count: 0, truncated: calls < 3 })
    })
    expect(calls).toBe(3)
    expect(later.isError).toBe(false)
  })

  test("gone: an unreadable search root is not a success (W3)", async () => {
    const r = await wait({ for: "gone", role: "AXSheet", windowId: 77 }, async () =>
      ok({ error: "the search root could not be read" }),
    )
    expect(r.isError).toBe(true)
  })

  test("gone: a 404 with no code is not a success, and element ignores target_gone", async () => {
    const plain = await wait({ for: "gone", role: "AXSheet" }, async () => ({
      status: 404,
      body: { error: "windowId not found in the window list" },
    }))
    expect(plain.isError).toBe(true)
    expect(String(plain.body.error)).toContain("windowId not found")

    const element = await wait({ for: "element", role: "AXSheet" }, async () => ({
      status: 404,
      body: { error: "gone", code: "target_gone" },
    }))
    expect(element.isError).toBe(true)
  })
})

describe("H-01: batch refs", () => {
  const prior = [
    { matches: [{ el: "e1", title: "T", bbox: [10, 20, 30, 40] }], count: 1 },
    { element: { el: "e2", pid: 9 } },
  ]

  test("text with a dollar sign stays the same", async () => {
    const seen: Body[] = []
    const texts = ["$0.99", "$100", "$1", "cost: $0.matches[0].el", "$prev.element.el"]
    const r = await executeBatch(
      {
        sequence: [
          { action: "find", role: "AXTextField" },
          ...texts.map((text) => ({ action: "type", text })),
          { action: "setValue", el: "e1", value: "$0.99" },
          { action: "find", title: "$100" },
        ],
      },
      {
        ...clock(),
        endInputSession: async () => {},
        socketFetch: withFakeInputSession(async (route, body) => {
          seen.push(body ?? {})
          return ok(route === "find" ? { matches: [{ el: "e1" }], count: 1 } : { ok: true })
        }),
      },
    )
    expect(r.kind === "done" && r.isError).toBe(false)
    expect(seen.slice(1, 6).map((b) => b.text)).toEqual(texts)
    expect(seen[6]?.value).toBe("$0.99")
    expect(seen[7]?.title).toBe("$100")
  })

  test("a full ref token resolves in the ref fields only", () => {
    const r = resolveStepRefs(
      {
        action: "mouse",
        el: "$0.matches[0].el",
        pid: "$1.element.pid",
        windowId: "$0.count",
        x: "$0.matches[0].bbox[0]",
        y: "$0.matches[0].bbox[1]",
        toX: "$0.matches[0].bbox[2]",
        toY: "$0.matches[0].bbox[3]",
        title: "$0.matches[0].title",
        modifiers: ["$0.count"],
      },
      prior,
    )
    expect(r).toEqual({
      ok: true,
      resolved: {
        action: "mouse",
        el: "e1",
        pid: 9,
        windowId: 1,
        x: 10,
        y: 20,
        toX: 30,
        toY: 40,
        title: "$0.matches[0].title",
        modifiers: ["$0.count"],
      },
    })
  })

  test("a ref field with a bad ref is an error, not a literal handle", () => {
    for (const el of ["$prev", "$0", "$prev.el extra", "$9.el"]) {
      expect(resolveStepRefs({ action: "perform", el }, prior).ok).toBe(false)
    }
  })

  test("$prev.el and $N.el work directly after find, focused and wait", async () => {
    const seen: unknown[] = []
    const r = await executeBatch(
      {
        sequence: [
          { action: "find", role: "AXButton" },
          { action: "perform", el: "$prev.el", axAction: "AXPress" },
          { action: "focused" },
          { action: "perform", ref: "$prev.el", axAction: "AXPress" },
          { action: "wait", for: "element", role: "AXButton" },
          { action: "perform", el: "$prev.el", axAction: "AXPress" },
          { action: "perform", el: "$0.el", axAction: "AXPress" },
        ],
      },
      {
        ...clock(),
        endInputSession: async () => {},
        socketFetch: withFakeInputSession(async (route, body) => {
          if (route === "find") return ok({ matches: [{ el: "e1" }], count: 1 })
          if (route === "focused") return ok({ element: { el: "e2" } })
          seen.push(body?.el)
          return ok({ ok: true })
        }),
      },
    )
    expect(r.kind === "done" && r.isError).toBe(false)
    expect(seen).toEqual(["e1", "e2", "e1", "e1"])
  })
})
