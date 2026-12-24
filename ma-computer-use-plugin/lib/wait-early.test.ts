/**
 * Tests of the early end of `wait`: when nothing changes for 5 s, more waiting
 * does not help. The helper and the clock are fakes.
 *
 * @module lib/wait-early.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { executeBatch, executeWait, type WaitOutcome } from "./batch.ts"
import type { DaemonResponse, SocketFetch } from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"

type Body = Record<string, unknown>
type Done = Extract<WaitOutcome, { kind: "done" }>

const SAFARI = "com.apple.Safari"
const OLD = "Bloomberg - Business News"
const PAGE: Body = { for: "element", role: "AXWebArea", title: "Rates", windowId: 7 }
const NOT_FOUND: Body = { error: "app not found" }
const NO_ANSWER: Body = { code: "app_no_answer", error: "the app did not answer" }

const BUSY: DaemonResponse = { status: 500, body: { error: "helper busy" } }

const windows = (...titles: (string | null)[]): Body => ({
  app: { pid: 70, bundleId: SAFARI, name: "Safari" },
  windows: titles.map((title, i) => ({ windowId: 7 + i, title })),
})

interface World {
  /** The `windows` answer at a time. */
  windows: (t: number) => Body
  /** True when `find` has a match at a time. Default: never. */
  match?: (t: number) => boolean
  /** The `find` answer at a time, in place of `match`. */
  find?: (t: number) => DaemonResponse | undefined
  /** The time that one `find` and one `windows` take. Default: 0. */
  findMs?: number
  windowsMs?: number
}

function fake(world: World) {
  let t = 0
  const routes: string[] = []
  const socketFetch: SocketFetch = async (route): Promise<DaemonResponse> => {
    routes.push(route)
    const answer = (body: Body): DaemonResponse => ({ status: 200, body })
    if (route === "windows") {
      t += world.windowsMs ?? 0
      return answer(world.windows(t))
    }
    if (route === "targets") return answer({ windows: [{ windowId: 7, pid: 70 }] })
    if (route === "apps")
      return answer({ apps: [{ name: "Safari" }, { name: "Rex", frontmost: true }] })
    if (route !== "find") return answer({ ok: true })
    t += world.findMs ?? 0
    const given = world.find?.(t)
    if (given) return given
    const hit = world.match?.(t) ?? false
    return answer({ matches: hit ? [{ el: "e1" }] : [], count: hit ? 1 : 0 })
  }
  const deps = {
    socketFetch,
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
  }
  return { deps, routes }
}

async function wait(body: Body, world: World): Promise<Done & { routes: string[] }> {
  const { deps, routes } = fake(world)
  const r = await executeWait(body, deps)
  if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
  return { ...r, routes }
}

const waited = (r: Done): number => Number(r.body.waitedMs)

/** The slack is 3 poll gaps: in the first read, before the read that ends it, and in that read. */
function expectEarly(r: Done, slackMs = 3 * 150): string {
  expect(r.isError).toBe(true)
  expect(r.body.code).toBe("no_change")
  expect(waited(r)).toBeGreaterThanOrEqual(5000)
  expect(waited(r)).toBeLessThanOrEqual(5000 + slackMs)
  return String(r.body.error)
}

function expectFull(r: Done, timeoutMs: number): void {
  expect(r.isError).toBe(true)
  expect(r.body.code).toBeUndefined()
  expect(String(r.body.error)).toContain("timed out")
  expect(waited(r)).toBe(timeoutMs)
}

describe("wait: a match", () => {
  test("a match at once returns at once, with one request", async () => {
    const r = await wait(
      { ...PAGE, timeoutMs: 12_000 },
      { windows: () => windows(OLD), match: () => true },
    )
    expect(r.isError).toBe(false)
    expect(waited(r)).toBe(0)
    expect(r.routes).toEqual(["find"])
  })

  test("a late match before 5 s is a success", async () => {
    const r = await wait(
      { ...PAGE, timeoutMs: 12_000 },
      { windows: () => windows(OLD), match: (t) => t >= 4500 },
    )
    expect(r.isError).toBe(false)
    expect(waited(r)).toBe(4500)
  })

  test("a match before the early end is never lost, also in the last poll gap", async () => {
    let early = 0
    for (const findMs of [0, 30]) {
      for (let at = 4500; at <= 5600; at += 50) {
        const world: World = { windows: () => windows(OLD), match: (t) => t >= at, findMs }
        const r = await wait({ ...PAGE, timeoutMs: 20_000 }, world)
        if (!r.isError) continue
        early += 1
        expect(at).toBeGreaterThan(waited(r))
      }
    }
    expect(early).toBeGreaterThan(0)
  })

  test("a match during a slow read that succeeds is a success", async () => {
    const slow: World = { windows: () => windows(OLD), windowsMs: 900 }
    const none = await wait({ ...PAGE, timeoutMs: 20_000 }, slow)
    expectEarly(none, 900 + 900 + 3 * 150)
    const at = waited(none) - 500
    const r = await wait({ ...PAGE, timeoutMs: 20_000 }, { ...slow, match: (t) => t >= at })
    expect(r.isError).toBe(false)
  })
})

describe("wait: nothing changes for 5 s", () => {
  test("real case 2: the old page stays, so the wait ends and gives the title", async () => {
    const text = expectEarly(
      await wait({ ...PAGE, timeoutMs: 12_000 }, { windows: () => windows(OLD) }),
    )
    expect(text).toContain(OLD)
    expect(text).toContain('Front app: "Rex"')
    expect(text).toEndWith("use timeoutMs 30000: it waits the full time.")
    expect(text).not.toContain("timed out")
  })

  test("real case 1: the app runs with no window", async () => {
    const r = await wait(
      { for: "element", bundleId: SAFARI, role: "AXWindow", timeoutMs: 10_000 },
      { windows: () => windows() },
    )
    const text = expectEarly(r)
    expect(text).toContain("Safari showed no window")
    expect(text).toEndWith("use `open`.")
  })

  test("the app does not run", async () => {
    for (const body of [
      { for: "title", title: "x" },
      { for: "element", role: "AXButton" },
    ]) {
      const r = await wait(
        { ...body, bundleId: SAFARI, timeoutMs: 20_000 },
        { windows: () => NOT_FOUND, find: () => ({ status: 200, body: NOT_FOUND }) },
      )
      const text = expectEarly(r)
      expect(text).toContain(`${SAFARI} did not run`)
      expect(text).toContain("use `open`.")
      expect(text).toEndWith("Last error: app not found")
    }
  })

  test("a title wait gives the present titles", async () => {
    const r = await wait(
      { for: "title", title: "Rates", pid: 70, timeoutMs: 20_000 },
      { windows: () => windows(OLD, "Second") },
    )
    expect(expectEarly(r)).toContain(`"${OLD}", "Second"`)
  })

  test("a window with no title", async () => {
    const r = await wait(
      { for: "title", title: "Rates", pid: 70, timeoutMs: 20_000 },
      { windows: () => windows(null, "Second") },
    )
    expect(expectEarly(r)).toContain('stayed (no title), "Second"')
  })

  test("a windowId that the app does not have", async () => {
    for (const code of ["target_gone", "window_not_found"]) {
      const r = await wait(
        { ...PAGE, windowId: 99, pid: 70, timeoutMs: 20_000 },
        {
          windows: () => windows(OLD),
          find: () => ({ status: 404, body: { error: "gone", code } }),
        },
      )
      const text = expectEarly(r)
      expect(text).toContain("no window with windowId 99")
      expect(text).toContain("use `windows` or `targets`.")
      expect(text).not.toContain("30000")
      expect(text).toEndWith("Last error: gone")
    }
  })

  test("an error before the last poll is in the result", async () => {
    const r = await wait(
      { ...PAGE, timeoutMs: 12_000 },
      { windows: () => windows(OLD), find: (t) => (t < 1000 ? BUSY : undefined) },
    )
    expect(expectEarly(r)).toEndWith("Last error: helper busy")
  })
})

describe("wait: a change starts the 5 s again", () => {
  test("a slow page that changes at 4 s and matches at 8 s is a success", async () => {
    const r = await wait(
      { ...PAGE, timeoutMs: 12_000 },
      { windows: (t) => windows(t < 4000 ? OLD : "Loading"), match: (t) => t >= 8000 },
    )
    expect(r.isError).toBe(false)
    expect(waited(r)).toBeGreaterThanOrEqual(8000)
  })

  test("known limit: a page that is quiet for more than 5 s needs timeoutMs 30000", async () => {
    const slow: World = {
      windows: (t) => windows(t < 8000 ? OLD : "Rates"),
      match: (t) => t >= 8000,
    }
    expectEarly(await wait({ ...PAGE, timeoutMs: 12_000 }, slow))
    const full = await wait({ ...PAGE, timeoutMs: 30_000 }, slow)
    expect(full.isError).toBe(false)
    expect(full.routes).not.toContain("windows")
  })

  test("an app that starts slowly: no app, no answer, no window, then a match", async () => {
    const r = await wait(
      { for: "element", bundleId: SAFARI, role: "AXWindow", timeoutMs: 20_000 },
      {
        windows: (t) => (t < 3000 ? NOT_FOUND : t < 9000 ? NO_ANSWER : windows()),
        match: (t) => t >= 13_000,
      },
    )
    expect(r.isError).toBe(false)
    expect(waited(r)).toBeGreaterThanOrEqual(13_000)
  })

  test("an app that never answers is not proof", async () => {
    const r = await wait(
      { for: "element", bundleId: SAFARI, role: "AXWindow", timeoutMs: 10_000 },
      { windows: () => NO_ANSWER },
    )
    expectFull(r, 10_000)
  })

  test("windows with no known id are not proof that a windowId is absent", async () => {
    const r = await wait(
      { ...PAGE, windowId: 99, pid: 70, timeoutMs: 10_000 },
      { windows: () => ({ app: { name: "Safari", pid: 70 }, windows: [{ title: OLD }] }) },
    )
    expectFull(r, 10_000)
  })
})

describe("wait: the full time stays", () => {
  test("polls that fail do not prove that nothing changed", async () => {
    const r = await wait(
      { ...PAGE, timeoutMs: 12_000 },
      { windows: () => windows(OLD), find: () => BUSY },
    )
    expectFull(r, 12_000)
    expect(String(r.body.error)).toEndWith("Last error: helper busy")
  })

  test("Finder and Dock with no window, which have elements outside a window", async () => {
    for (const bundleId of ["com.apple.finder", "com.apple.dock"]) {
      const world: World = {
        windows: () => ({ app: { pid: 80, bundleId, name: "x" }, windows: [] }),
      }
      const body = { for: "element", pid: 80, title: "Report", timeoutMs: 9000 }
      expectFull(await wait(body, world), 9000)
      expectEarly(await wait({ ...body, windowId: 99 }, world))
    }
  })

  test("gone and focused, because long work also looks stable", async () => {
    const gone = { for: "gone", role: "AXProgressIndicator", windowId: 7, timeoutMs: 10_000 }
    const still: World = { windows: () => windows(OLD), match: () => true }
    const r = await wait(gone, still)
    expectFull(r, 10_000)
    expect(new Set(r.routes)).toEqual(new Set(["find"]))
    expectFull(
      await wait({ for: "focused", role: "AXTextField", timeoutMs: 10_000 }, still),
      10_000,
    )
  })

  test("an element in an open window, which can come after long work with one title", async () => {
    for (const extra of [{ role: "AXButton" }, { role: "AXWebArea", valueContains: "done" }]) {
      const r = await wait(
        { for: "element", title: "Done", windowId: 7, ...extra, timeoutMs: 10_000 },
        { windows: () => windows(OLD) },
      )
      expectFull(r, 10_000)
    }
  })

  test("an el target and a menu of an app with no window", async () => {
    const world: World = { windows: () => windows() }
    expectFull(
      await wait({ for: "element", el: "e4", role: "AXButton", timeoutMs: 9000 }, world),
      9000,
    )
    expectFull(
      await wait({ for: "element", pid: 70, role: "AXMenuItem", timeoutMs: 9000 }, world),
      9000,
    )
  })

  test("the default time, with no more requests than before", async () => {
    const r = await wait(PAGE, { windows: () => windows(OLD) })
    expectFull(r, 5000)
    expect(new Set(r.routes)).toEqual(new Set(["find"]))
  })
})

describe("wait: other rules", () => {
  test("in a batch it stops the next steps, and the step error has the title", async () => {
    const sequence = [
      { action: "wait", ...PAGE, timeoutMs: 12_000 },
      { action: "perform", el: "e1", axAction: "AXPress" },
    ]
    for (const stopOnError of [true, false]) {
      const { deps, routes } = fake({ windows: () => windows(OLD) })
      const r = await executeBatch(
        { sequence, stopOnError },
        {
          ...deps,
          socketFetch: withFakeInputSession(deps.socketFetch),
          endInputSession: async () => {},
        },
      )
      if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
      expect(r.isError).toBe(true)
      expect(r.body.completed).toBe(stopOnError ? 1 : 2)
      expect(routes.includes("perform")).toBe(!stopOnError)
      expect(r.body.results[0]?.error).toContain(OLD)
    }
  })

  test("a state read that fails does not end the wait and is not its error", async () => {
    const { deps } = fake({ windows: () => windows(OLD), match: (t) => t >= 7000 })
    const socketFetch: SocketFetch = async (route, body, opts) => {
      if (route !== "find") throw new Error("ECONNREFUSED")
      return deps.socketFetch(route, body, opts)
    }
    const r = await executeWait({ ...PAGE, timeoutMs: 12_000 }, { ...deps, socketFetch })
    expect(r.kind === "done" && r.isError).toBe(false)
  })

  test("a slow state read does not make the wait longer than its limit", async () => {
    let extra = 0
    const { deps } = fake({ windows: () => windows(OLD) })
    const now = (): number => deps.now() + extra
    const socketFetch: SocketFetch = async (route, body, opts) => {
      if (route !== "find") {
        extra += opts?.timeoutMs ?? 30_000
        throw new Error("no answer")
      }
      return deps.socketFetch(route, body, opts)
    }
    const r = await executeWait({ ...PAGE, timeoutMs: 6000 }, { ...deps, now, socketFetch })
    if (r.kind !== "done") throw new Error(`unexpected kind ${r.kind}`)
    expect(String(r.body.error)).toContain("timed out")
    expect(waited(r)).toBeLessThanOrEqual(6000 + 150)
  })

  test("an abort wins over the early end", async () => {
    const ac = new AbortController()
    const { deps } = fake({ windows: () => windows(OLD) })
    const sleep = async (ms: number): Promise<void> => {
      await deps.sleep(ms)
      if (deps.now() < 5000) return
      ac.abort()
      throw new Error("aborted")
    }
    const r = await executeWait(
      { ...PAGE, timeoutMs: 12_000 },
      { ...deps, sleep, signal: ac.signal },
    )
    expect(r.kind).toBe("aborted")
  })
})
