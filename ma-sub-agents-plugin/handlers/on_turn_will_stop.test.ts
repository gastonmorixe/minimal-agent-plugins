/**
 * The headless lead hold (S6 D2, T7, T9, E3, E5), with fake clock, sleep,
 * item check, worker list and signals.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { resetLeadWakes } from "../lib/lead-delivery.ts"
import { pendingDigests, pushDigest, resetLeadOutbox } from "../lib/lead-outbox.ts"
import { DEFAULT_HEADLESS_WAIT_MS, HALT_READY, maxWaitMs, SETTLE_MS } from "../lib/lead-wait.ts"
import {
  mailboxPathFor,
  peekUnreadMessages,
  postMessage,
  resetMailboxCursor,
} from "../lib/mailbox.ts"
import { resolveSessionsDir } from "../lib/runtime.ts"
import { ENV_LEAD } from "../lib/spawn-plan.ts"

import {
  onTurnWillStop,
  resetForTests,
  type StopHookContext,
  type StopHookSeams,
} from "./on_turn_will_stop.ts"

const LEAD = "ba0ad20f-3333-4333-8333-333333333333"
const HEADLESS = { mode: "one-shot", interactive: false }

function ctx(
  env: Record<string, string> = {},
  over: Partial<StopHookContext> = {},
): StopHookContext {
  return {
    env,
    abort: new AbortController().signal,
    agent: { sessionId: LEAD, pid: 1, model: "m", version: "0" },
    run: HEADLESS,
    ...over,
  }
}

/** A fake world: a clock that the sleep moves, and scripted readiness. */
function world(opts: { activeUntil?: number; readyAt?: number; active?: string[] }) {
  let t = 0
  const sleeps: number[] = []
  const signals = {
    on: () => signals,
    off: () => signals,
    listeners: () => [],
    kill: () => true,
    pid: 1,
  } as unknown as NonNullable<StopHookSeams["signals"]>
  const seams: StopHookSeams = {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms)
      t += ms
    },
    itemsReady: () => opts.readyAt !== undefined && t >= opts.readyAt,
    drain: () => (opts.readyAt !== undefined && t >= opts.readyAt ? "ITEMS" : ""),
    activeIds: () =>
      opts.activeUntil === undefined || t < opts.activeUntil ? (opts.active ?? ["A1"]) : [],
    signals,
  }
  return { seams, sleeps, now: () => t }
}

describe("on_turn_will_stop (S6 D2)", () => {
  beforeEach(() => resetForTests())
  afterEach(() => resetForTests())

  it("does nothing in a worker process (ENV_LEAD set), with no wait", async () => {
    const w = world({ readyAt: 0 })
    expect(await onTurnWillStop(undefined, ctx({ [ENV_LEAD]: LEAD }), w.seams)).toBeUndefined()
    expect(w.sleeps).toEqual([])
  })

  it("does nothing when not headless", async () => {
    const w = world({ readyAt: 0 })
    const c = ctx({}, { run: { mode: "repl", interactive: true } })
    expect(await onTurnWillStop(undefined, c, w.seams)).toBeUndefined()
  })

  it("does nothing with MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT=0", async () => {
    const w = world({ readyAt: 0 })
    const c = ctx({ MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT: "0" })
    expect(await onTurnWillStop(undefined, c, w.seams)).toBeUndefined()
  })

  it("halts at once when an item is ready", async () => {
    const w = world({ readyAt: 0 })
    expect(await onTurnWillStop(undefined, ctx(), w.seams)).toEqual({
      halt: true,
      reason: `${HALT_READY}\n\nITEMS`,
    })
    expect(w.sleeps).toEqual([])
  })

  it("does nothing when no worker is active", async () => {
    const w = world({ activeUntil: 0 })
    expect(await onTurnWillStop(undefined, ctx(), w.seams)).toBeUndefined()
  })

  it("waits while a worker runs, then halts when an item comes (one halt for a group)", async () => {
    const w = world({ readyAt: 5000 })
    const out = await onTurnWillStop(undefined, ctx(), w.seams)
    expect(out).toEqual({ halt: true, reason: `${HALT_READY}\n\nITEMS` })
    // 5 polls of 1 s, then one settle wait (E3) for more items.
    expect(w.sleeps).toEqual([1000, 1000, 1000, 1000, 1000, SETTLE_MS])
  })

  it("stops the wait when the last worker ends with no item", async () => {
    const w = world({ activeUntil: 3000 })
    expect(await onTurnWillStop(undefined, ctx(), w.seams)).toBeUndefined()
    expect(w.sleeps).toHaveLength(3)
  })

  it("halts one time at the deadline, then the loop guard allows the stop", async () => {
    const w = world({ active: ["A2", "A1"] })
    const env = { MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT_MS: "120000" }
    const first = await onTurnWillStop(undefined, ctx(env), w.seams)
    expect(first).toEqual({
      halt: true,
      reason:
        "2 sub-agents still run after 2 min. Read the status with SubAgentsAgentStatus, or stop them with SubAgentsStopAgent.",
    })
    expect(w.now()).toBe(120_000)
    const second = await onTurnWillStop({ stopHookActive: true }, ctx(env), w.seams)
    expect(second).toBeUndefined()
    expect(w.now()).toBe(120_000)
  })

  it("returns undefined when the abort signal fires", async () => {
    const ac = new AbortController()
    ac.abort()
    const w = world({})
    expect(await onTurnWillStop(undefined, ctx({}, { abort: ac.signal }), w.seams)).toBeUndefined()
  })

  it("clamps the wait limit to 24 min and uses 20 min by default", () => {
    expect(maxWaitMs({})).toBe(DEFAULT_HEADLESS_WAIT_MS)
    expect(maxWaitMs({ MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT_MS: "99999999" })).toBe(24 * 60_000)
    expect(maxWaitMs({ MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT_MS: "x" })).toBe(20 * 60_000)
  })
})

describe("on_turn_will_stop: the halt reason carries the items (B1)", () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-ws-"))
    resetForTests()
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
  })
  afterEach(() => {
    resetForTests()
    resetMailboxCursor()
    resetLeadWakes()
    resetLeadOutbox()
    rmSync(dir, { recursive: true, force: true })
  })

  it("drains the blocker and the digest into the reason, and does not halt again on them", async () => {
    const env = { MINIMAL_AGENT_HOME: dir }
    const mailPath = mailboxPathFor(resolveSessionsDir(env), LEAD)
    postMessage(mailPath, {
      id: "m-b1b1b1b1",
      ts: "2026-05-30T12:00:00.000Z",
      from: "A3",
      to: "lead",
      kind: "blocker",
      body: "NEED-KEY-7",
    })
    pushDigest(LEAD, "Sub-agent A3 (worker) finished: DIGEST-42.")
    const seams: StopHookSeams = { activeIds: () => [] }

    const first = await onTurnWillStop(undefined, ctx(env), seams)
    expect(first?.halt).toBe(true)
    expect(first?.reason.startsWith(HALT_READY)).toBe(true)
    expect(first?.reason).toContain("[A3 blocker (m-b1b1b1b1)] NEED-KEY-7")
    expect(first?.reason).toContain("DIGEST-42")
    // The items are marked when the model gets them.
    expect(pendingDigests(LEAD)).toBe(0)
    expect(peekUnreadMessages(mailPath, "lead").messages).toHaveLength(0)

    // A text-only answer: the next stop does not halt on the same items.
    const second = await onTurnWillStop({ stopHookActive: true }, ctx(env), seams)
    expect(second).toBeUndefined()
  })
})
