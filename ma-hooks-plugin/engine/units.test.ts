import { join } from "node:path"

import { afterEach, describe, expect, test } from "bun:test"

import { nativeAdapter } from "../native/adapter.ts"

import { AsyncHookQueue } from "./async-queue.ts"
import { loadHooksConfig, parseHooksConfig } from "./config.ts"
import { hookOrigin } from "./engine.ts"
import { mergeResults } from "./merge.ts"
import { capText } from "./output-cap.ts"
import { DIALECT_ADAPTERS, selectAdapters } from "./registry.ts"
import { makeSandbox, type Sandbox } from "./test-support.ts"
import type { HookDialectAdapter } from "./types.ts"

let sb: Sandbox | undefined
afterEach(() => {
  sb?.cleanup()
  sb = undefined
})

describe("config", () => {
  test("defaults: on, claude adapter on, caps", () => {
    const c = parseHooksConfig({})
    expect(c).toEqual({
      enabled: true,
      adapters: { claude: true },
      adapterOrder: ["claude"],
      stopBlockCap: 8,
      maxAsync: 8,
      outputCapChars: 10_000,
    })
  })

  test("reads plugins.hooks from a temp HOME config.jsonc", () => {
    sb = makeSandbox()
    sb.write(
      join(sb.agentHome, "config.jsonc"),
      '{ // x\n "plugins": { "hooks": { "adapters": { "claude": false }, "maxAsync": 3 } } }',
    )
    const c = loadHooksConfig({ HOME: sb.home })
    expect(c.adapters.claude).toBe(false)
    expect(c.maxAsync).toBe(3)
  })

  test("MINIMAL_AGENT_CONFIG wins, a broken file gives defaults", () => {
    sb = makeSandbox()
    const p = sb.write("cfg.json", "{ broken")
    expect(loadHooksConfig({ HOME: sb.home, MINIMAL_AGENT_CONFIG: p }).enabled).toBe(true)
  })
})

describe("registry", () => {
  const stub = (id: string): HookDialectAdapter => ({ ...nativeAdapter, id, authoritative: false })

  test("native is always first, then enabled adapters in order", () => {
    const cfg = { ...parseHooksConfig({}), adapterOrder: ["b", "a"] }
    expect(selectAdapters(cfg, [stub("a"), stub("b")]).map((a) => a.id)).toEqual([
      "native",
      "b",
      "a",
    ])
  })

  test("an adapter switched off is left out", () => {
    const cfg = { ...parseHooksConfig({}), adapters: { claude: false } }
    expect(selectAdapters(cfg, [stub("claude")]).map((a) => a.id)).toEqual(["native"])
  })

  test("the shipped registry holds no adapter that imports native as its own id", () => {
    expect(DIALECT_ADAPTERS.every((a) => a.id !== "native")).toBe(true)
  })
})

describe("merge", () => {
  test("deny > ask > allow, reasons of the winner", () => {
    const m = mergeResults([
      { decision: "allow", context: ["a"] },
      { decision: "ask", reason: "q", context: [] },
      { decision: "deny", reason: "d", context: ["b"] },
    ])
    expect(m.decision).toBe("deny")
    expect(m.reasons).toEqual(["d"])
    expect(m.context).toEqual(["a", "b"])
  })

  test("each context entry keeps the label of the hook that wrote it", () => {
    const m = mergeResults([
      { decision: "none", context: ["a"], origin: "hooks · user · ~/hooks.json · x.sh" },
      { decision: "none", context: ["b"] },
    ])
    expect(m.context).toEqual(["a", "b"])
    expect(m.contextOrigin).toEqual(["hooks · user · ~/hooks.json · x.sh", ""])
  })
})

describe("hook origin label", () => {
  test("names the scope, a home-relative config and the hook", () => {
    const hook = {
      source: { id: "user", path: "/h/.minimal-agent/hooks.json", scope: "user", precedence: 0 },
      handler: { type: "command", command: "bash /h/.minimal-agent/hooks/timestamp.sh" },
    } as unknown as Parameters<typeof hookOrigin>[0]
    expect(hookOrigin(hook, "/h", "/h/.minimal-agent")).toBe(
      "hooks · user · ~/hooks.json · timestamp.sh",
    )
  })
})

describe("async queue", () => {
  test("never exceeds max", async () => {
    const q = new AsyncHookQueue(3)
    for (let i = 0; i < 10; i++) {
      q.push(async () => {
        await Bun.sleep(10)
        return [`r${i}`]
      })
    }
    await q.idle()
    expect(q.peak).toBe(3)
    expect(q.drain().length).toBe(10)
    expect(q.drain()).toEqual([])
  })

  test("a new lane is kept when every other lane is busy: order and abort still work", async () => {
    const q = new AsyncHookQueue(4, 3)
    const gate = Promise.withResolvers<void>()
    for (const key of ["a", "b", "c"]) {
      q.push(async () => {
        await gate.promise
        return []
      }, key)
    }
    const seen: string[] = []
    let signal: AbortSignal | undefined
    q.observe(
      async () => {
        await Bun.sleep(10)
        seen.push("old")
      },
      "new",
      "hook",
    )
    const second = Promise.withResolvers<void>()
    q.observe(
      async () => {
        seen.push("new")
        second.resolve()
      },
      "new",
      "hook",
    )
    await second.promise
    expect(seen).toEqual(["old", "new"])
    q.observe(
      async (s) => {
        signal = s
        await gate.promise
      },
      "new",
      // Another series, so it starts now and not after the one that just ends.
      "other hook",
    )
    q.abort("new")
    expect(signal?.aborted).toBe(true)
    gate.resolve()
    await q.idle()
  })
})

describe("output cap", () => {
  test("short text unchanged, long text gets a preview", () => {
    expect(capText("abc", 10)).toBe("abc")
    const c = capText("x".repeat(5000), 1000)
    expect(c.startsWith("x".repeat(2000))).toBe(true)
    expect(c).toContain("5000 chars, not saved")
  })
})
