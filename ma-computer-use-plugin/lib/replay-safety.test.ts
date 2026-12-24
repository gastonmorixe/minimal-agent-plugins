/**
 * Replay safety (H-03). After a mutating request goes to the daemon, no path
 * can run the same tool input again: not a plugin timeout, not an abort, and
 * not the timeout of core. All daemons here are fakes.
 *
 * @module lib/replay-safety.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import {
  type DispatchLifecycleInput,
  dispatchHandlerWithLifecycle,
} from "../../node_modules/@minimal-agent/core/src/plugins/loader/dispatch-lifecycle.ts"
import {
  dispose,
  type HandlerDeps,
  recoverWithDeps,
  resetConsecutiveTimeouts,
  runWithDeps,
} from "../handlers/computer.ts"

import {
  HELPER_PROTOCOL,
  HELPER_VERSION,
  HelperTimeoutError,
  makeBunSocketFetch,
  type SocketFetch,
} from "./client.ts"
import { withFakeInputSession } from "./fake-input-session.ts"
import type { ToolRecoveryContext, TUIContext, TUIResult } from "./types.ts"

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-replay-"))
  dispose()
  resetConsecutiveTimeouts()
})
afterEach(() => {
  dispose()
  resetConsecutiveTimeouts()
  rmSync(dir, { recursive: true, force: true })
})

type Input = Record<string, unknown>
type ToolResult = Extract<TUIResult, { kind: "tool_result" }>

const CLICK: Input = { action: "mouse", op: "click", x: 1, y: 2 }

const MUTATING: Input[] = [
  { action: "perform", el: "e1", axAction: "AXPress" },
  { action: "setValue", el: "e1", value: "x" },
  CLICK,
  { action: "type", text: "hello" },
  { action: "key", combo: "cmd+v" },
  { action: "keypress", combo: "cmd+v" },
  { action: "activate", bundleId: "com.apple.Safari" },
  { action: "perms", prompt: true },
]

function makeCtx(input: Input, abort?: AbortSignal): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
    env: {},
    abort: abort ?? new AbortController().signal,
  } as unknown as TUIContext
}

function deps(socketFetch: SocketFetch, more: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    extract: () => ({ ok: true, path: "/bin/helper" }),
    ensure: async () => ({ ok: true }),
    lease: false,
    env: { CUD_DIR: dir },
    socketFetch: withFakeInputSession(socketFetch),
    ...more,
  }
}

async function run(input: Input, d: HandlerDeps, abort?: AbortSignal): Promise<ToolResult> {
  const r = await runWithDeps(makeCtx(input, abort), d)
  if (r.kind !== "tool_result") throw new Error(`unexpected kind ${r.kind}`)
  return r
}

const timeoutFetch: SocketFetch = async (route) => {
  throw new HelperTimeoutError(route, 30_000)
}

function expectUnsafeToRepeat(r: ToolResult): void {
  expect(r.is_error).toBe(true)
  expect(r.infraError).toBeUndefined()
  expect(r.content).toContain("possibly ran")
  expect(r.content).toContain("Read the state")
}

describe("focusUnknown of type and key goes to the agent", () => {
  const text = "the helper could not check for a password field"
  const answer: SocketFetch = async (route) => ({
    status: 200,
    body:
      route === "snapshot"
        ? { tree: "x".repeat(40_000) }
        : { ok: true, typed: 5, focusUnknown: true, focusWarning: text },
  })
  const steps: Input[] = [
    { action: "type", text: "hello" },
    { action: "key", combo: "cmd+v" },
  ]

  test("in a single call", async () => {
    for (const input of steps) {
      expect(JSON.parse((await run(input, deps(answer))).content)).toMatchObject({
        focusUnknown: true,
        focusWarning: text,
      })
    }
  })

  test("in each step of a batch, also when the result is cut", async () => {
    const sequence = [...steps, { action: "snapshot" }]
    const r = await run({ action: "batch", sequence }, deps(answer))
    expect(r.content).toContain("more chars truncated")
    expect(r.content.match(/"focusUnknown": true/g)).toHaveLength(2)
    expect(r.content.split(text)).toHaveLength(3)
  })

  test("a step with no such field stays the same", async () => {
    const plain = deps(async () => ({ status: 200, body: { ok: true, typed: 5, extra: 1 } }))
    const r = await run({ action: "batch", sequence: steps }, plain)
    expect((JSON.parse(r.content) as { results: unknown }).results).toEqual([
      { index: 0, action: "type", ok: true, summary: "typed 5 chars" },
      { index: 1, action: "key", ok: true, summary: "ok" },
    ])
  })
})

describe("H-03: a mutating request never gives a recoverable infraError", () => {
  for (const input of MUTATING) {
    test(`${String(input.action)}: helper timeout, alone and in a batch`, async () => {
      expectUnsafeToRepeat(await run(input, deps(timeoutFetch)))
      expectUnsafeToRepeat(await run({ action: "batch", sequence: [input] }, deps(timeoutFetch)))
    })
  }

  describe("a `type` with no answer says that part of the text can be in the field", () => {
    const TYPE: Input = { action: "type", text: "hello" }
    const PARTIAL =
      "Part of the text can already be typed. Read the field before you try again, and send only the text that is missing."
    const failures = {
      "a client timeout": () => new HelperTimeoutError("type", 30_000),
      "a lost connection": () => new Error("The socket connection was closed unexpectedly"),
    }
    for (const [name, failure] of Object.entries(failures)) {
      const fails: SocketFetch = async (route) => {
        if (route === "type") throw failure()
        return { status: 200, body: { ok: true } }
      }
      test(`${name}, in a single call`, async () => {
        const r = await run(TYPE, deps(fails))
        expectUnsafeToRepeat(r)
        expect(r.content).toContain(PARTIAL)
      })
      test(`${name}, in a batch step`, async () => {
        const r = await run({ action: "batch", sequence: [CLICK, TYPE] }, deps(fails))
        expectUnsafeToRepeat(r)
        expect(r.content).toContain(PARTIAL)
      })
    }

    test("not for a different action, and not after a `type` that has an answer", async () => {
      const clickFails: SocketFetch = async (route) => {
        if (route === "mouse") throw new HelperTimeoutError(route, 30_000)
        return { status: 200, body: { ok: true, typed: 5 } }
      }
      for (const input of [CLICK, { action: "batch", sequence: [TYPE, CLICK] }]) {
        const r = await run(input, deps(clickFails))
        expectUnsafeToRepeat(r)
        expect(r.content).not.toContain("Part of the text")
      }
    })
  })

  test("a mutating request with a malformed 200 answer possibly ran", async () => {
    const malformed = makeBunSocketFetch(
      "/x.sock",
      async () => new Response("{not-json", { status: 200 }),
    )
    for (const input of [CLICK, { action: "batch", sequence: [CLICK] }]) {
      const r = await run(input, deps(malformed))
      expectUnsafeToRepeat(r)
      expect(r.content).toContain("malformed JSON response from helper")
    }
  })

  test("a capture_timeout after a click in a batch keeps the step summaries", async () => {
    const r = await run(
      { action: "batch", sequence: [CLICK, { action: "screenshot" }] },
      deps(async (route) =>
        route === "screenshot"
          ? { status: 200, body: { code: "capture_timeout", error: "capture timed out" } }
          : { status: 200, body: { ok: true } },
      ),
    )
    expectUnsafeToRepeat(r)
    const body = JSON.parse(r.content) as { total: number; results: Array<Input> }
    expect(body.total).toBe(2)
    expect(body.results[0]).toMatchObject({ index: 0, action: "mouse", ok: true })
    expect(body.results[1]).toMatchObject({ index: 1, action: "screenshot", ok: false })
  })

  test("a TimeoutError abort after a click gives no infraError, alone and in a batch", async () => {
    for (const input of [CLICK, { action: "batch", sequence: [CLICK, { action: "apps" }] }]) {
      const ctrl = new AbortController()
      const r = await run(
        input,
        deps(async () => {
          ctrl.abort(new DOMException("timed out", "TimeoutError"))
          throw ctrl.signal.reason
        }),
        ctrl.signal,
      )
      expectUnsafeToRepeat(r)
    }
  })

  test("a read-only action and a read-only batch still recover", async () => {
    for (const input of [
      { action: "snapshot" },
      { action: "perms" },
      { action: "batch", sequence: [{ action: "snapshot" }] },
    ]) {
      expect((await run(input, deps(timeoutFetch))).infraError).toBe("helper_timeout")
    }
  })
})

describe("H-03: the 35 s budget starts at handler entry", () => {
  test("a budget that ensure() used up sends nothing", async () => {
    for (const input of [CLICK, { action: "apps" }, { action: "batch", sequence: [CLICK] }]) {
      let t = 0
      let sent = 0
      const r = await run(
        input,
        deps(
          async () => {
            sent += 1
            return { status: 200, body: { ok: true } }
          },
          {
            now: () => t,
            ensure: async () => {
              t += 35_000
              return { ok: true }
            },
          },
        ),
      )
      expect(sent).toBe(0)
      expect(r.is_error).toBe(true)
      expect(r.infraError).toBeUndefined()
      expect(r.content).toContain("Nothing was sent")
    }
  })

  test("the budget stops an ensure() that does not finish", async () => {
    let sent = 0
    const r = await run(
      CLICK,
      deps(
        async () => {
          sent += 1
          return { status: 200, body: { ok: true } }
        },
        {
          budgetMs: 10,
          ensure: async (d) => {
            await new Promise<void>((resolve) => {
              const guard = setTimeout(resolve, 200)
              d.signal?.addEventListener("abort", () => {
                clearTimeout(guard)
                resolve()
              })
            })
            return d.signal?.aborted
              ? { ok: false, header: "canceled", error: "canceled" }
              : { ok: true }
          },
        },
      ),
    )
    expect(sent).toBe(0)
    expect(r.is_error).toBe(true)
    expect(r.infraError).toBeUndefined()
    expect(r.content).toContain("Nothing was sent")
  })

  test("a request gets only the time that is left", async () => {
    let t = 0
    const limits: Array<number | undefined> = []
    await run(
      { action: "batch", sequence: [CLICK, CLICK] },
      deps(
        async (_route, _body, opts) => {
          limits.push(opts?.timeoutMs)
          t += 20_000
          return { status: 200, body: { ok: true } }
        },
        { now: () => t },
      ),
    )
    expect(limits).toEqual([undefined, 15_000])
  })

  test("a read timeout that the budget made short does not recycle the daemon", async () => {
    let t = 0
    const r = await run(
      { action: "snapshot" },
      deps(
        async (route, _body, opts) => {
          throw new HelperTimeoutError(route, opts?.timeoutMs ?? 30_000)
        },
        {
          now: () => t,
          ensure: async () => {
            t += 33_000
            return { ok: true }
          },
        },
      ),
    )
    expect(r.is_error).toBe(true)
    expect(r.infraError).toBeUndefined()
    expect(r.content).toContain("did not answer in 2 s")
  })

  test("a batch stops before the next step and gives the completed steps", async () => {
    let t = 0
    let sent = 0
    const r = await run(
      { action: "batch", sequence: [CLICK, CLICK, CLICK] },
      deps(
        async () => {
          sent += 1
          t += 20_000
          return { status: 200, body: { ok: true } }
        },
        { now: () => t },
      ),
    )
    expect(sent).toBe(2)
    expectUnsafeToRepeat(r)
    const body = JSON.parse(r.content) as { completed: number; total: number }
    expect(body).toMatchObject({ completed: 2, total: 3 })
  })

  test("a wait in a batch cannot run past the budget", async () => {
    let t = 0
    await run(
      { action: "batch", sequence: [CLICK, { action: "wait", for: "title", timeoutMs: 30_000 }] },
      deps(
        async (route) => {
          if (route === "mouse") t += 20_000
          return { status: 200, body: { ok: true, windows: [] } }
        },
        {
          now: () => t,
          sleep: async (ms) => {
            t += ms
          },
        },
      ),
    )
    expect(t).toBe(35_000)
  })
})

/** Run `input` through the real core dispatch, with a recover() that always can succeed. */
async function viaCore(
  input: Input,
  socketFetch: SocketFetch,
): Promise<{ result: ToolResult; recovered: boolean[] }> {
  const recovered: boolean[] = []
  const result = await dispatchHandlerWithLifecycle({
    handler: {
      definition: { trigger: { type: "tool", tool: { name: "Computer" } }, timeoutMs: 60 },
      invoke: (ctx: unknown) => runWithDeps(ctx as TUIContext, deps(socketFetch)),
      recover: async (ctx: ToolRecoveryContext) => {
        const r = await recoverWithDeps(ctx, {
          env: { CUD_DIR: dir },
          extract: () => ({ ok: true, path: "/bin/helper" }),
          lease: false,
          failedPid: 111,
          kill: () => {
            throw new Error("must not signal a process")
          },
          spawnDaemon: () => {
            throw new Error("must not start a process")
          },
          probe: async () => ({
            kind: "answer",
            info: { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION, pid: 222 },
          }),
        })
        recovered.push(r.recovered)
        return r
      },
    },
    trigger: { type: "tool", name: "Computer", input, tool_use_id: "t1" },
    agentCwd: "/work",
    pluginId: "ma-computer-use",
    packageDir: "/pkg",
    defaultTimeoutMs: 60,
    contextDeps: { identity: {} },
    syntheticText: () => ({ resolve: () => "handler error" }),
    relay: { emit: () => {} },
    infraFailures: new Map<string, number>(),
  } as unknown as DispatchLifecycleInput)
  return { result: result as ToolResult, recovered }
}

describe("H-03 d: the real core dispatch when core itself times out", () => {
  /** A daemon that never answers and ignores the abort, so core makes the timeout result. */
  function hung(): { socketFetch: SocketFetch; sent: string[] } {
    const sent: string[] = []
    return {
      sent,
      socketFetch: (route) => {
        sent.push(route)
        return new Promise(() => {})
      },
    }
  }

  test("a click runs one time only: recover() gets the same trigger and refuses", async () => {
    const h = hung()
    const { result, recovered } = await viaCore(CLICK, h.socketFetch)
    expect(h.sent).toEqual(["mouse"])
    expect(recovered).toEqual([false])
    expect(result.infraError).toBe("timeout")
  })

  test("a batch with a click runs one time only", async () => {
    const h = hung()
    const { recovered } = await viaCore({ action: "batch", sequence: [CLICK] }, h.socketFetch)
    expect(h.sent).toEqual(["mouse"])
    expect(recovered).toEqual([false])
  })

  test("a read-only action still recovers and runs again", async () => {
    const h = hung()
    const { recovered } = await viaCore({ action: "snapshot" }, h.socketFetch)
    expect(h.sent).toEqual(["snapshot", "snapshot"])
    expect(recovered).toEqual([true])
  })

  test("a helper timeout after a click does not reach recover()", async () => {
    const sent: string[] = []
    const { recovered } = await viaCore(CLICK, async (route) => {
      sent.push(route)
      throw new HelperTimeoutError(route, 30_000)
    })
    expect(sent).toEqual(["mouse"])
    expect(recovered).toEqual([])
  })
})
