/**
 * Tests for strategy A (`inline-turn`): the arm step of the job, the
 * one-shot attachment, the `memory-summary` capture, the settle at
 * `turn.didEnd` with the turn stats, the settle of an aborted or failed turn
 * at `turn.aborted` (contract 3.5), and SPEC 7 plugin test 4 (a capture miss
 * marks the run failed, and the next regen tries the next slug).
 *
 * The capture handler returns at once, because the TUI stream awaits it
 * (core `stream.ts:157`). A detached task waits for the scope lock for up to
 * 5 s, then writes, or gives a failed row (decision 2026-12-19). The tests
 * inject a fake clock, and await the task through the `onSettled` hook.
 *
 * Deadline (decision 2026-12-19 18:48): a pending request fails with a
 * `no turn end` row 5 min after the inject is queued, or 30 s after a turn
 * end with no matching source before the inject turn starts. A new session
 * id drops every pending state. A tag with no armed request is ignored. The
 * tests inject fake timers through `setInlineClock`.
 *
 * Each test uses a temp dir as `$HOME` and deletes `MINIMAL_AGENT_HOME`,
 * so no test reads or writes the real `~/.minimal-agent/`.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import summaryCapture, { type CaptureOutcome } from "../handlers/summary_capture.ts"
import summaryTrigger from "../handlers/summary_trigger.ts"
import summaryTurnStart from "../handlers/summary_turn_start.ts"
import makeSummarizeAttachment from "../handlers/turn_attachment_summarize.ts"

import type {
  HookHandlerContext,
  LlmSideRequest,
  LlmSideResult,
  PluginHost,
  PluginLogger,
  TUIContext,
  // The settle matches only `source === "memory-summary"`, on both channels.
  TurnEndPayload,
} from "./host-types.ts"
import {
  getPendingInline,
  INLINE_INJECT_SOURCE,
  INLINE_INJECT_TEXT,
  type InlineClock,
  resetInlineState,
  setInlineClock,
} from "./inline-turn.ts"
import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemorySummaryParams,
} from "./memory-config.ts"
import { formatBullet } from "./parse.ts"
import { projectMemoryPath } from "./store.ts"
import {
  resetSummaryJobState,
  runSummaryJob,
  type SummaryJobOpts,
  setSummaryRenderer,
} from "./summary-job.ts"
import { parseSummaryHeader, summaryPathFor } from "./summary-refresh.ts"

const SAVED_HOME = process.env.HOME
const SAVED_AGENT_HOME = process.env.MINIMAL_AGENT_HOME

const SID = "sid-inline-1"
const CWD = "/work/proj"

let home: string
let memoryPath: string
let summaryPath: string

const BULLETS = [
  { id: "a1-0001", body: "Use bun for every JS command in this repo." },
  { id: "a2-0002", body: "Run the gate with exit code, not the tail." },
  { id: "a3-0003", body: "Never force push main in any repo." },
]

const MODEL_BODY = "## Summary\n\n- Inline: use bun. Check exit codes."

function writeMemory(): string {
  const text = `${BULLETS.map((b) => formatBullet({ ...b, ts: null, sid: null })).join("\n")}\n`
  writeFileSync(memoryPath, text)
  return text
}

/** Add one bullet to memory.md, so its sha256 changes. */
function changeMemory(): void {
  const extra = {
    id: "a4-0004",
    body: "Read the gate log, not the last line.",
    ts: null,
    sid: null,
  }
  writeFileSync(memoryPath, `${writeMemory()}${formatBullet(extra)}\n`)
}

function cfgOf(over: Partial<MemorySummaryParams> = {}): MemorySummaryParams {
  return { ...DEFAULT_MEMORY_CONFIG.summary, minBullets: 2, minBytes: 10, ...over }
}

interface Warn {
  id: string
  message: string
}

interface Emitted {
  channel: string
  payload: { text?: string; source?: string; ownTurn?: true }
}

function makeLog(warns: Warn[] = []): PluginLogger {
  const noop = () => {}
  return {
    emergency: noop,
    alert: noop,
    critical: noop,
    error: noop,
    warn: (id, message) => warns.push({ id, message }),
    notice: noop,
    info: noop,
    debug: noop,
  }
}

function sideHost(sides: LlmSideRequest[]): PluginHost {
  return {
    llm: {
      complete: async () => "",
      request: async (req: LlmSideRequest): Promise<LlmSideResult> => {
        sides.push(req)
        return {
          text: "## Summary\n\n- Side.",
          stopReason: "end_turn",
          model: req.model ?? "",
          provider: "acme",
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
        }
      },
    },
    models: {
      utilityFor: (providerId?: string) => ({
        modelId: "tiny-1",
        providerId: providerId ?? "acme",
        structured: "none" as const,
      }),
      findForProvider: (id: string, providerId: string) => ({ id, providerId }),
    },
  }
}

function jobOpts(
  emitted: Emitted[],
  over: Partial<SummaryJobOpts> & { warns?: Warn[] } = {},
): SummaryJobOpts {
  const { warns = [], ...rest } = over
  return {
    scope: "project",
    memoryPath,
    cwd: CWD,
    sid: SID,
    cfg: cfgOf({ strategy: "inline-turn" }),
    env: {},
    providerId: "acme",
    // The run mode, the live target and the bus emit.
    runMode: "repl",
    target: { providerId: "acme", model: "live-7" },
    emit: (channel: string, payload?: unknown) => emitted.push({ channel, payload } as Emitted),
    log: makeLog(warns),
    ...rest,
  } as SummaryJobOpts
}

/** A fake sideband: the kind, a newline, then the body. No real tag form. */
const fakeSideband = {
  render: (kind: string, args: { body?: string }) => [kind, args.body ?? ""].join("\n"),
}

function hookCtx(emitted: Emitted[], over: Partial<HookHandlerContext> = {}): HookHandlerContext {
  return {
    channel: "turn.didEnd",
    packageDir: "/pkg",
    cwd: CWD,
    env: {},
    abort: new AbortController().signal,
    log: makeLog(),
    agent: { sessionId: SID, pid: 1 },
    run: { mode: "repl", interactive: true, providerId: "acme" },
    emit: (channel: string, payload?: unknown) => emitted.push({ channel, payload } as Emitted),
    ...over,
  } as HookHandlerContext
}

function tagCtx(body: string, attrs: Record<string, string> = {}): TUIContext {
  return {
    trigger: { type: "inline_tag", name: "memory-summary", attrs, body, self_closing: false },
    packageDir: "/pkg",
    cwd: CWD,
    env: { MINIMAL_AGENT_SESSION_ID: SID },
    abort: new AbortController().signal,
    stdout: process.stdout,
    stdin: process.stdin,
    stderr: process.stderr,
    log: makeLog(),
  }
}

interface CaptureClock {
  now: () => number
  sleep: (ms: number) => Promise<void>
}

/**
 * Run the capture handler. `settled` resolves when the detached write task
 * ends. It never resolves when the handler starts no task (an untrusted or
 * empty tag), so only await it after an accepted tag.
 */
async function capture(
  body: string,
  attrs: Record<string, string> = {},
  clock?: CaptureClock,
  warns?: Warn[],
) {
  let done: (o: CaptureOutcome) => void = () => {}
  const settled = new Promise<CaptureOutcome>((resolve) => {
    done = resolve
  })
  const ctx = { ...tagCtx(body, attrs), ...(warns ? { log: makeLog(warns) } : {}) }
  // The second arg injects the clock and the test hook (default: Date.now,
  // a real sleep, no callback).
  const res = await summaryCapture(ctx, { ...clock, onSettled: done })
  return { res, settled }
}

/** Arm, then run the inject turn start and the attachment. */
async function armAndDeliver(
  emitted: Emitted[],
  over: Partial<SummaryJobOpts> & { warns?: Warn[] } = {},
) {
  const r = await runSummaryJob(jobOpts(emitted, over))
  summaryTurnStart({ text: INLINE_INJECT_TEXT, source: INLINE_INJECT_SOURCE }, hookCtx(emitted))
  const producer = makeSummarizeAttachment({ sessionId: SID, sideband: fakeSideband as never })
  const block = producer.toAttachment()
  return { r, block, producer }
}

function rowTexts(emitted: Emitted[]): string[] {
  return emitted.filter((e) => e.channel === "notification.emit").map((e) => e.payload.text ?? "")
}

const loadCfg = (strategy: string) => (): MemoryConfig => ({
  ...DEFAULT_MEMORY_CONFIG,
  summary: cfgOf({ strategy, trigger: { idleMs: 60_000, saves: 3 } }),
})

/** Run the turn end handler with the strategy chain `strategy`. */
function endTurn(
  emitted: Emitted[],
  end: TurnEndPayload,
  strategy = "inline-turn",
  over: Partial<HookHandlerContext> = {},
): void {
  summaryTrigger(end, hookCtx(emitted, over), { loadConfig: loadCfg(strategy) })
}

function injectCount(emitted: Emitted[]): number {
  return emitted.filter((e) => e.channel === "prompt.inject").length
}

const CHAIN = "inline-turn,side-call"
const NO_CAPTURE_ROW = "memory summary: inline-turn failed (no capture), next: side-call"

/**
 * After a paid failure: the same `memory.md` gives skip `backoff` and no
 * side call. A changed `memory.md` runs the next slug (side-call). No inject.
 */
async function expectBackoffThenSideCall(
  emitted: Emitted[],
  cfg: MemorySummaryParams,
  sides: LlmSideRequest[],
): Promise<void> {
  const before = injectCount(emitted)
  const same = await runSummaryJob(jobOpts(emitted, { cfg, host: sideHost(sides) }))
  expect(same).toEqual({ wrote: false, skipped: true, reason: "backoff" })
  expect(sides).toHaveLength(0)
  changeMemory()
  const r = await runSummaryJob(jobOpts(emitted, { cfg, host: sideHost(sides) }))
  expect(r).toEqual({ wrote: true, strategy: "side-call" })
  expect(sides).toHaveLength(1)
  expect(injectCount(emitted)).toBe(before)
}

/**
 * Fake timers for the pending deadline. `advance(ms)` moves the time and
 * runs each due timer in time order. No real timer starts.
 */
function fakeTimers() {
  let t = Date.now()
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const clock: InlineClock = {
    now: () => t,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { at: t + ms, fn })
      return id
    },
    clearTimer: (handle) => {
      timers.delete(handle as number)
    },
  }
  return {
    clock,
    live: () => timers.size,
    advance: (ms: number) => {
      t += ms
      const due = [...timers.entries()]
        .filter(([, x]) => x.at <= t)
        .sort((a, b) => a[1].at - b[1].at)
      for (const [id, x] of due) {
        timers.delete(id)
        x.fn()
      }
    },
  }
}

let timers: ReturnType<typeof fakeTimers>

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ma-memsum-inline-"))
  process.env.HOME = home
  delete process.env.MINIMAL_AGENT_HOME
  memoryPath = projectMemoryPath(CWD)
  mkdirSync(join(memoryPath, ".."), { recursive: true })
  summaryPath = summaryPathFor(memoryPath)
  resetSummaryJobState()
  resetInlineState()
  timers = fakeTimers()
  setInlineClock(timers.clock)
  setSummaryRenderer((name) => `prompt:${name}`)
})

afterEach(() => {
  resetSummaryJobState()
  resetInlineState()
  rmSync(home, { recursive: true, force: true })
  if (SAVED_HOME === undefined) delete process.env.HOME
  else process.env.HOME = SAVED_HOME
  if (SAVED_AGENT_HOME === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = SAVED_AGENT_HOME
})

describe("inline-turn: arm", () => {
  it("off: no inject, no pending state", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const r = await runSummaryJob(jobOpts(emitted, { cfg: cfgOf({ strategy: "off" }) }))
    expect(r.reason).toBe("off")
    expect(emitted).toHaveLength(0)
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("emits prompt.inject with the plugin source and a started row", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const r = await runSummaryJob(jobOpts(emitted))
    expect(r).toMatchObject({ wrote: false, reason: "pending", strategy: "inline-turn" })
    const inject = emitted.find((e) => e.channel === "prompt.inject")
    // `ownTurn`: the inject never drains into a running turn (cli 6c).
    expect(inject?.payload).toEqual({
      text: INLINE_INJECT_TEXT,
      source: "memory-summary",
      ownTurn: true,
    })
    expect(rowTexts(emitted)[0]).toMatch(
      /^memory summary: inline-turn started, project scope, 3 entries, /,
    )
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("a second regen while pending: skip, no second inject", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await runSummaryJob(jobOpts(emitted))
    const r = await runSummaryJob(jobOpts(emitted))
    expect(r.reason).toBe("pending")
    expect(emitted.filter((e) => e.channel === "prompt.inject")).toHaveLength(1)
  })

  it("not a repl run: next slug (side-call) writes", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const r = await runSummaryJob(
      jobOpts(emitted, {
        host: sideHost(sides),
        cfg: cfgOf({ strategy: "inline-turn,side-call" }),
        runMode: "one-shot",
      } as Partial<SummaryJobOpts>),
    )
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(emitted.filter((e) => e.channel === "prompt.inject")).toHaveLength(0)
  })
})

describe("inline-turn: attachment", () => {
  it("renders memory-summarize with the instruction and the raw memory.md, one shot", async () => {
    const text = writeMemory()
    const { block, producer } = await armAndDeliver([])
    expect(block?.type).toBe("text")
    const out = (block as { text: string }).text
    expect(out.split("\n")[0]).toBe("memory-summarize")
    expect(out).toContain("prompt:summarize-inline.tmpl.md")
    expect(out).toContain(text.trim())
    expect(producer.toAttachment()).toBeNull()
  })

  it("no attachment on a user turn before the inject turn", async () => {
    writeMemory()
    await runSummaryJob(jobOpts([]))
    summaryTurnStart({ text: "user prompt", source: "user" }, hookCtx([]))
    const producer = makeSummarizeAttachment({ sessionId: SID, sideband: fakeSideband as never })
    expect(producer.toAttachment()).toBeNull()
  })

  it("turn.willStart source is the raw plugin source: a prefixed form does not match", async () => {
    writeMemory()
    await runSummaryJob(jobOpts([]))
    summaryTurnStart(
      { text: INLINE_INJECT_TEXT, source: `inject:${INLINE_INJECT_SOURCE}` },
      hookCtx([]),
    )
    const producer = makeSummarizeAttachment({ sessionId: SID, sideband: fakeSideband as never })
    expect(producer.toAttachment()).toBeNull()
    summaryTurnStart({ text: INLINE_INJECT_TEXT, source: INLINE_INJECT_SOURCE }, hookCtx([]))
    expect(producer.toAttachment()).not.toBeNull()
  })

  it("no pending request: null", () => {
    const producer = makeSummarizeAttachment({ sessionId: SID, sideband: fakeSideband as never })
    expect(producer.toAttachment()).toBeNull()
  })
})

describe("summary_capture", () => {
  it("writes the v2 header from hash H and hides the tag", async () => {
    const text = writeMemory()
    await armAndDeliver([])
    // memory.md changes after the arm: the header still names H.
    writeFileSync(
      memoryPath,
      `${text}${formatBullet({ id: "a4-0004", body: "new", ts: null, sid: null })}\n`,
    )
    const { res, settled } = await capture(MODEL_BODY, { scope: "project" })
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(await settled).toEqual({ wrote: true })
    const out = readFileSync(summaryPath, "utf-8")
    const header = parseSummaryHeader(out)
    expect(header?.kind).toBe("v2")
    if (header?.kind !== "v2") return
    expect(header.strategy).toBe("inline-turn")
    expect(header.model).toBe("acme/live-7")
    const hasher = new Bun.CryptoHasher("sha256")
    hasher.update(text)
    expect(header.sourceSha256).toBe(hasher.digest("hex"))
    expect(Object.keys(header.entries)).toEqual(BULLETS.map((b) => b.id))
    expect(out.endsWith(`${MODEL_BODY}\n`)).toBe(true)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
  })

  it("an empty body: no write, tag hidden", async () => {
    writeMemory()
    await armAndDeliver([])
    const res = await summaryCapture(tagCtx("   "))
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("a tag with no pending request: no write (untrusted)", async () => {
    writeMemory()
    const res = await summaryCapture(tagCtx(MODEL_BODY))
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(existsSync(summaryPath)).toBe(false)
  })

  // Decision 18:48: core queue-store does not keep injectSource, so after a
  // resume the restored inject runs as a plain turn with no source and no
  // armed request (the restart cleared the plugin memory).
  it("a tag with no armed request (restored inject after a resume): no write, no row, no warn", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    // The restart: the plugin memory is empty again.
    resetInlineState()
    setInlineClock(timers.clock)
    const rowsBefore = rowTexts(emitted).length
    summaryTurnStart({ text: INLINE_INJECT_TEXT }, hookCtx(emitted))
    const warns: Warn[] = []
    const res = await summaryCapture({
      ...tagCtx(MODEL_BODY, { scope: "project" }),
      log: makeLog(warns),
    })
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(existsSync(summaryPath)).toBe(false)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
    expect(rowTexts(emitted)).toHaveLength(rowsBefore)
    expect(warns).toHaveLength(0)
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("a scope attr that differs from the pending scope: no write", async () => {
    writeMemory()
    await armAndDeliver([])
    await summaryCapture(tagCtx(MODEL_BODY, { scope: "global" }))
    expect(existsSync(summaryPath)).toBe(false)
  })
})

/** Another job holds the scope lock: a live pid and a fresh start time. */
function holdLock(): string {
  const lockPath = `${summaryPath}.lock`
  writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, sid: "other", startedAt: new Date().toISOString() }),
  )
  return lockPath
}

/**
 * A fake clock for the capture lock wait. `sleep(ms)` moves the time by
 * `ms` and runs `onPoll` with the poll count. No real wait.
 */
function fakeClock(onPoll: (n: number) => void = () => {}) {
  let t = Date.now()
  let polls = 0
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
      polls += 1
      onPoll(polls)
    },
    polls: () => polls,
  }
}

/**
 * A fake clock with a gate. Each `sleep` waits until `open()`, so the
 * detached task stays in the lock wait until the test lets it go on.
 */
function gatedClock() {
  const inner = fakeClock()
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  return {
    now: inner.now,
    sleep: async (ms: number) => {
      await gate
      await inner.sleep(ms)
    },
    polls: inner.polls,
    open: () => open(),
  }
}

describe("summary_capture: lock wait (decision 2026-12-19)", () => {
  it("the handler resolves before the lock wait goes on (no poll yet)", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    holdLock()
    const clock = gatedClock()
    const fakeStart = clock.now()
    // The gate is closed: the handler must resolve before `clock.open()`.
    const { res, settled } = await capture(MODEL_BODY, {}, clock)
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    // The task is still in the lock wait: no row, no write, the request is kept.
    expect(clock.polls()).toBe(0)
    expect(rowTexts(emitted).some((t) => t.includes("failed"))).toBe(false)
    expect(existsSync(summaryPath)).toBe(false)
    expect(getPendingInline(SID)).toBeDefined()
    // Let the task go on: 5 s of fake time, then the failed row.
    clock.open()
    expect(await settled).toEqual({ wrote: false, reason: "lock-busy" })
    expect(clock.now() - fakeStart).toBeGreaterThanOrEqual(4900)
    expect(clock.now() - fakeStart).toBeLessThanOrEqual(5100)
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn failed (lock busy), no next slug",
    )
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("the handler returns at once, and the task writes when the lock is freed", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    const lockPath = holdLock()
    const clock = gatedClock()
    const { res, settled } = await capture(MODEL_BODY, {}, clock)
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(existsSync(summaryPath)).toBe(false)
    // The other job ends while the task waits.
    rmSync(lockPath, { force: true })
    clock.open()
    expect(await settled).toEqual({ wrote: true })
    expect(clock.polls()).toBeLessThanOrEqual(1)
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" && header.strategy).toBe("inline-turn")
  })

  it("the lock is released within 5 s: the task waits, then writes", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    const lockPath = holdLock()
    // The other job releases the lock after 3 polls (300 ms).
    const clock = fakeClock((n) => {
      if (n === 3) rmSync(lockPath, { force: true })
    })
    const { res, settled } = await capture(MODEL_BODY, {}, clock)
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(await settled).toEqual({ wrote: true })
    expect(clock.polls()).toBe(3)
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" && header.strategy).toBe("inline-turn")
    expect(existsSync(lockPath)).toBe(false)
    expect(rowTexts(emitted).some((t) => t.includes("failed"))).toBe(false)
  })

  it("the lock is held past 5 s: no write, a failed row, the pending request is dropped", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    const lockPath = holdLock()
    const clock = fakeClock()
    const { res, settled } = await capture(MODEL_BODY, {}, clock)
    expect(res).toEqual({ kind: "rendered", ansi: "" })
    expect(await settled).toEqual({ wrote: false, reason: "lock-busy" })
    // Poll every 100 ms for 5 s: about 50 polls, never more than 51.
    expect(clock.polls()).toBeGreaterThanOrEqual(49)
    expect(clock.polls()).toBeLessThanOrEqual(51)
    expect(existsSync(summaryPath)).toBe(false)
    // The other job keeps its lock.
    expect(existsSync(lockPath)).toBe(true)
    // The row goes through the emit of the arm (pending state), like the settle rows.
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn failed (lock busy), no next slug",
    )
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("lock busy with no next slug: the no-slug warning, and the paid backoff", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const warns: Warn[] = []
    await armAndDeliver(emitted)
    const lockPath = holdLock()
    const { settled } = await capture(MODEL_BODY, {}, fakeClock(), warns)
    expect(await settled).toEqual({ wrote: false, reason: "lock-busy" })
    expect(warns.filter((w) => w.id === "memory.summary_no_slug")).toHaveLength(1)
    rmSync(lockPath, { force: true })
    const r = await runSummaryJob(jobOpts(emitted))
    expect(r.reason).toBe("backoff")
  })

  it("lock busy with a next slug: no no-slug warning", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const warns: Warn[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: "inline-turn,side-call" })
    await armAndDeliver(emitted, { cfg, host: sideHost(sides) })
    holdLock()
    const { settled } = await capture(MODEL_BODY, {}, fakeClock(), warns)
    expect(await settled).toEqual({ wrote: false, reason: "lock-busy" })
    expect(warns.filter((w) => w.id === "memory.summary_no_slug")).toHaveLength(0)
  })
})

describe("plugin test 4: capture miss", () => {
  it("no tag in the turn: failed row, the same memory.md backs off, a changed one runs the next slug", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: CHAIN })
    await armAndDeliver(emitted, { cfg, host: sideHost(sides) })

    endTurn(emitted, { ok: true, source: "memory-summary", durationMs: 4200 }, CHAIN)
    expect(rowTexts(emitted)).toContain(NO_CAPTURE_ROW)
    expect(getPendingInline(SID)).toBeUndefined()
    // The inject turn started, so the miss is paid.
    await expectBackoffThenSideCall(emitted, cfg, sides)
  })

  it("only inline-turn: a miss warns once, the same memory.md backs off, a changed one uses the failed mark, then the next regen arms again", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const warns: Warn[] = []
    await armAndDeliver(emitted, { warns })
    endTurn(emitted, { ok: true, source: "memory-summary" }, "inline-turn", {
      log: makeLog(warns),
    })
    expect(warns.filter((w) => w.id === "memory.summary_no_slug")).toHaveLength(1)
    expect(getPendingInline(SID)).toBeUndefined()

    const before = injectCount(emitted)
    const same = await runSummaryJob(jobOpts(emitted, { warns }))
    expect(same).toEqual({ wrote: false, skipped: true, reason: "backoff" })
    // A new hash: the failed mark skips inline-turn one time. No next slug.
    changeMemory()
    const marked = await runSummaryJob(jobOpts(emitted, { warns }))
    expect(marked).toEqual({
      wrote: false,
      skipped: true,
      reason: "failed-last",
      strategy: "inline-turn",
    })
    expect(injectCount(emitted)).toBe(before)
    // The mark is used: the next regen arms again.
    const again = await runSummaryJob(jobOpts(emitted, { warns }))
    expect(again).toEqual({
      wrote: false,
      skipped: true,
      reason: "pending",
      strategy: "inline-turn",
    })
    expect(injectCount(emitted)).toBe(before + 1)
  })

  it("a turn end of another source does not settle the request", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    endTurn(emitted, { ok: true, source: "user" })
    expect(getPendingInline(SID)).toBeDefined()
  })

  // Routing final (contract 3.5): a user abort gives turnEnd with
  // `aborted: true`, and a throw gives turnFailed (`error` set, no `aborted`).
  // Both reach `turn.aborted`. Only a normal end reaches `turn.didEnd`.
  it("an aborted turn on turn.aborted with source memory-summary: failed, the same memory.md backs off, a changed one runs the next slug", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: CHAIN })
    await armAndDeliver(emitted, { cfg, host: sideHost(sides) })

    const end: TurnEndPayload = { ok: false, aborted: true, source: "memory-summary" }
    endTurn(emitted, end, CHAIN, { channel: "turn.aborted" })
    expect(rowTexts(emitted)).toContain(NO_CAPTURE_ROW)
    expect(getPendingInline(SID)).toBeUndefined()
    await expectBackoffThenSideCall(emitted, cfg, sides)
  })

  it("a failed turn (turnFailed, not aborted) on turn.aborted with source memory-summary: failed", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: CHAIN })
    await armAndDeliver(emitted, { cfg, host: sideHost(sides) })

    const failed: TurnEndPayload = { ok: false, error: "provider 500", source: "memory-summary" }
    endTurn(emitted, failed, CHAIN, { channel: "turn.aborted" })
    expect(rowTexts(emitted)).toContain(NO_CAPTURE_ROW)
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("turn.didEnd with no matching source and turn.aborted with another source: no settle", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    endTurn(emitted, { ok: true, source: "cron:abc" })
    endTurn(emitted, { ok: false, aborted: true, source: "user" }, "inline-turn", {
      channel: "turn.aborted",
    })
    expect(getPendingInline(SID)).toBeDefined()
    const settled = (t: string) =>
      t.includes("inline-turn failed") || t.includes("inline-turn done")
    expect(rowTexts(emitted).some(settled)).toBe(false)
  })
})

const MIN = 60_000

describe("pending deadline (decision 2026-12-19 18:48)", () => {
  it("the inject turn started, no turn end in 5 min: failed row (paid), the same memory.md backs off", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: CHAIN })
    // armAndDeliver runs the inject turn start: the turn is paid.
    await armAndDeliver(emitted, { cfg, host: sideHost(sides) })

    timers.advance(5 * MIN - 1000)
    expect(getPendingInline(SID)).toBeDefined()
    expect(rowTexts(emitted).some((t) => t.includes("inline-turn failed"))).toBe(false)

    timers.advance(2000)
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn failed (no turn end), next: side-call",
    )
    expect(getPendingInline(SID)).toBeUndefined()
    expect(timers.live()).toBe(0)
    await expectBackoffThenSideCall(emitted, cfg, sides)
  })

  it("the inject turn never started, no turn end in 5 min: failed row (unpaid), no backoff, the next regen runs the next slug", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    const sides: LlmSideRequest[] = []
    const cfg = cfgOf({ strategy: CHAIN })
    // Arm only: no inject turn start, so the turn is not paid.
    await runSummaryJob(jobOpts(emitted, { cfg, host: sideHost(sides) }))

    timers.advance(5 * MIN + 1000)
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn failed (no turn end), next: side-call",
    )
    expect(getPendingInline(SID)).toBeUndefined()

    const before = injectCount(emitted)
    // The same memory.md: no backoff, the side-call runs at once.
    const r = await runSummaryJob(jobOpts(emitted, { cfg, host: sideHost(sides) }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(sides).toHaveLength(1)
    expect(injectCount(emitted)).toBe(before)
  })

  it("a matching turn end before the deadline cancels it: no failed row", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    await (await capture(MODEL_BODY)).settled
    timers.advance(4 * MIN)
    endTurn(emitted, { ok: true, source: "memory-summary", durationMs: 3100 })
    expect(rowTexts(emitted)).toContain("memory summary: inline-turn done, 3.1 s")
    timers.advance(10 * MIN)
    expect(rowTexts(emitted).some((t) => t.includes("inline-turn failed"))).toBe(false)
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("a turn end with no source before the inject turn starts: failed row after 30 s", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    // Arm only: the inject turn never starts with its source (restored queue item).
    await runSummaryJob(jobOpts(emitted))
    endTurn(emitted, { ok: true, durationMs: 900 })
    timers.advance(29_000)
    expect(getPendingInline(SID)).toBeDefined()
    timers.advance(2000)
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn failed (no turn end), no next slug",
    )
    expect(getPendingInline(SID)).toBeUndefined()
  })

  it("a user turn ends first, then the inject turn starts: the 5 min deadline is back", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await runSummaryJob(jobOpts(emitted))
    // A user prompt queued before the inject ends first (FIFO).
    endTurn(emitted, { ok: true, source: "user" })
    summaryTurnStart({ text: INLINE_INJECT_TEXT, source: INLINE_INJECT_SOURCE }, hookCtx(emitted))
    timers.advance(60_000)
    expect(getPendingInline(SID)).toBeDefined()
    expect(rowTexts(emitted).some((t) => t.includes("inline-turn failed"))).toBe(false)
  })

  it("a new session id on a hook drops the pending state and its timer, with no row", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    const rowsBefore = rowTexts(emitted).length
    summaryTurnStart(
      { text: "hi", source: "user" },
      hookCtx(emitted, { agent: { sessionId: "sid-new", pid: 1 } }),
    )
    expect(getPendingInline(SID)).toBeUndefined()
    expect(timers.live()).toBe(0)
    timers.advance(10 * MIN)
    expect(rowTexts(emitted)).toHaveLength(rowsBefore)
  })

  it("a new session id on the first attachment load drops the pending state", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await runSummaryJob(jobOpts(emitted))
    const sideband = fakeSideband as never
    expect(makeSummarizeAttachment({ sessionId: "sid-new", sideband }).toAttachment()).toBeNull()
    expect(getPendingInline(SID)).toBeUndefined()
    expect(timers.live()).toBe(0)
  })
})

describe("settle: stats from TurnEndPayload (phase 5)", () => {
  it("done row with usage, duration and cost", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    await (await capture(MODEL_BODY)).settled
    const end: TurnEndPayload = {
      ok: true,
      source: "memory-summary",
      durationMs: 9800,
      costUsd: 0.0123,
      usage: {
        inputTokens: 1204,
        outputTokens: 1530,
        cacheReadTokens: 98112,
        cacheCreationTokens: 0,
      },
    }
    endTurn(emitted, end)
    expect(rowTexts(emitted)).toContain(
      "memory summary: inline-turn done, 9.8 s, in 1,204, cache read 98,112, cache write 0, out 1,530, $0.0123",
    )
  })

  it("no source on the turn end payload: no settle, no fallback match", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    await (await capture(MODEL_BODY)).settled
    endTurn(emitted, { ok: true, durationMs: 2000 })
    expect(getPendingInline(SID)).toBeDefined()
    const done = (t: string) => t.startsWith("memory summary: inline-turn done")
    expect(rowTexts(emitted).some(done)).toBe(false)
  })

  it("no usage on the payload (older core): duration only", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted)
    await (await capture(MODEL_BODY)).settled
    endTurn(emitted, { ok: true, source: "memory-summary", durationMs: 3100 })
    expect(rowTexts(emitted)).toContain("memory summary: inline-turn done, 3.1 s")
  })

  it("showRows false: no rows, the capture still writes", async () => {
    writeMemory()
    const emitted: Emitted[] = []
    await armAndDeliver(emitted, { cfg: cfgOf({ strategy: "inline-turn", showRows: false }) })
    await (await capture(MODEL_BODY)).settled
    expect(rowTexts(emitted)).toHaveLength(0)
    expect(existsSync(summaryPath)).toBe(true)
  })
})
