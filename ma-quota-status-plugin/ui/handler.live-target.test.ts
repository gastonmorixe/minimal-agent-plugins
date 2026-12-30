/**
 * The footer follows a target switch during the session (`/model`,
 * `/effort`, `/provider`). The host writes the live target to the env
 * (cli `startup/live-target.ts`) and sends `target.didSwitch`. the owner saw
 * the footer keep the boot effort ("haiku-5.5:low" while the session ran at
 * effort high) and the boot model until the next response.
 */

import { readFileSync } from "node:fs"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "bun:test"

import handle, { footerPartsV1 } from "./handler.ts"
import type { LiveAreaHandlerContext } from "./host-types.ts"

const KEYS = [
  "MINIMAL_AGENT_MODEL",
  "MINIMAL_AGENT_PROVIDER",
  "MINIMAL_AGENT_EFFORT",
  "MINIMAL_AGENT_CREDENTIAL_NAME",
] as const

it("reads the credential on each draw", async () => {
  const ctx = context([])
  const seen: unknown[] = []
  const api = ctx.host!.sessionInfo!
  api.providerInfo = async (_, opts) => {
    seen.push(opts)
    return {}
  }
  for (const credentialName of ["first", "second"]) {
    process.env.MINIMAL_AGENT_CREDENTIAL_NAME = credentialName
    await handle(ctx)
    expect(seen.at(-1)).toMatchObject({ credentialName })
  }
})
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

/** A host with no quota and a fixed model label: only the context and model segments draw. */
function context(asked: string[]): LiveAreaHandlerContext {
  return {
    abort: new AbortController().signal,
    footerReservedWidth: 1,
    host: {
      sessionInfo: {
        providerInfo: async (modelId: string) => {
          asked.push(modelId)
          return { contextWindow: 200_000, modelLabel: `lbl-${modelId}` }
        },
        tokens: () => ({
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheCreate: 0,
          total: 2,
          turns: 1,
          contextSize: 1000,
        }),
      },
    },
  } as unknown as LiveAreaHandlerContext
}

const plain = (s: string | null): string => (s ?? "").replace(/\u001b\[[0-9;]*m/g, "")

describe("the footer reads the live target at each draw", () => {
  it("a change of the effort shows at the next draw (it was read once, at load)", async () => {
    process.env.MINIMAL_AGENT_MODEL = "m1"
    process.env.MINIMAL_AGENT_EFFORT = "low"
    const first = plain(await handle(context([])))
    expect(first).toContain("low")
    process.env.MINIMAL_AGENT_EFFORT = "high"
    const second = plain(await handle(context([])))
    expect(second).toContain("high")
    expect(second).not.toContain("low")
  })

  it("a change of the model asks the provider about the new model", async () => {
    const asked: string[] = []
    process.env.MINIMAL_AGENT_MODEL = "m1"
    await handle(context(asked))
    process.env.MINIMAL_AGENT_MODEL = "m2"
    const line = plain(await handle(context(asked)))
    expect(asked).toEqual(["m1", "m2"])
    expect(line).toContain("lbl-m2")
  })
})

describe("legacy footer width", () => {
  it("uses the current host width and subtracts the reservation on each draw", async () => {
    process.env.MINIMAL_AGENT_MODEL = "resize-test"
    const ctx = { ...context([]), tui: { columns: 160 }, footerReservedWidth: 9 }
    const wide = plain(await handle(ctx))
    expect(wide).toContain("lbl-resize-test")
    ctx.tui.columns = 17
    expect(Bun.stringWidth(plain(await handle(ctx)))).toBeLessThanOrEqual(8)
    ctx.tui.columns = 160
    expect(plain(await handle(ctx))).toBe(wide)
  })

  it("uses a finite fallback for absent or invalid host widths", async () => {
    process.env.MINIMAL_AGENT_MODEL = "m".repeat(100)
    const ctx = context([])
    const fallback = plain(await handle(ctx))
    expect(fallback.length).toBeGreaterThan(0)
    expect(Bun.stringWidth(fallback)).toBeLessThanOrEqual(79)
    for (const columns of [80, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const host = { ...ctx, tui: { columns } }
      expect(plain(await handle(host))).toBe(fallback)
    }
  })
})

describe("footerPartsV1", () => {
  it("returns null without session info, like the legacy handler", async () => {
    const ctx = { abort: new AbortController().signal }
    expect(await footerPartsV1(ctx)).toBeNull()
    expect(await handle(ctx)).toBeNull()
  })

  it("reads the live target once per draw and leaves layout to the host", async () => {
    const ctx = context([])
    Object.defineProperty(ctx, "tui", {
      get() {
        throw new Error("The parts handler must not read the terminal width")
      },
    })
    Object.defineProperty(ctx, "footerReservedWidth", {
      get() {
        throw new Error("The parts handler must not read the host reservation")
      },
    })
    const api = ctx.host!.sessionInfo!
    const calls: unknown[] = []
    api.providerInfo = async (model, opts) => {
      expect(opts?.signal).toBe(ctx.abort)
      calls.push({ model, ...opts })
      return {
        modelLabel: `lbl-${model}`,
        contextWindow: 200_000,
        quota: { windows: [{ id: "5h", utilization: 0.25 }] },
      }
    }
    const tokens = api.tokens
    let reads = 0
    api.tokens = () => {
      reads++
      return tokens()
    }
    process.env.MINIMAL_AGENT_PROVIDER = "sample"
    process.env.MINIMAL_AGENT_CREDENTIAL_NAME = "work"
    for (const effort of ["low", "high"]) {
      process.env.MINIMAL_AGENT_MODEL = `m-${effort}[1m]`
      process.env.MINIMAL_AGENT_EFFORT = effort
      const parts = await footerPartsV1(ctx)
      expect(parts?.map((part) => part.role).sort()).toEqual(["context", "model", "quota"])
      const model = parts?.find((part) => part.role === "model")
      expect(plain(model?.variants[0] ?? null)).toContain(`lbl-m-${effort}:${effort}`)
    }
    const opts = { providerId: "sample", credentialName: "work", signal: ctx.abort }
    expect(calls).toEqual([
      { model: "m-low", ...opts },
      { model: "m-high", ...opts },
    ])
    expect(reads).toBe(2)
  })
})

describe("the slot draws again on a target switch", () => {
  it("target.didSwitch is in refreshOn, so the footer does not wait for the next response", () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8"))
    const slots: { refreshOn?: string[] }[] = manifest.ui.liveAreaSlots
    expect(slots.some((s) => (s.refreshOn ?? []).includes("target.didSwitch"))).toBe(true)
  })
})
