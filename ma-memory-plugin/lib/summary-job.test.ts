/**
 * Tests for the background summary job (`lib/summary-job.ts`) and the
 * `turn.didEnd` trigger (`handlers/summary_trigger.ts`). SPEC 7, plugin
 * test 3 (lock race and stale lock), and SPEC 5.5 (opt-in by slug).
 *
 * Each test uses a temp dir as `$HOME` and deletes `MINIMAL_AGENT_HOME`,
 * so no test reads or writes the real `~/.minimal-agent/`.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import summaryTrigger, { idleTimerKey } from "../handlers/summary_trigger.ts"
import summaryTurnStart from "../handlers/summary_turn_start.ts"

import type {
  HookHandlerContext,
  LlmSideRequest,
  LlmSideResult,
  PluginHost,
  PluginLogger,
} from "./host-types.ts"
import { getPendingInline, resetInlineState } from "./inline-turn.ts"
import {
  DEFAULT_MEMORY_CONFIG,
  type MemoryConfig,
  type MemorySummaryParams,
  SUMMARY_STRATEGY_ENV,
} from "./memory-config.ts"
import { formatBullet } from "./parse.ts"
import { globalMemoryPath, projectMemoryPath } from "./store.ts"
import {
  acquireLock,
  FAILED_SEND_BACKOFF_MS,
  getSaveCount,
  noteSave,
  PER_RUN_TOKEN_CAP,
  resetSummaryJobState,
  runSummaryJob,
  type SummaryJobOpts,
  scheduledSummaryJobCount,
  setSummaryRenderer,
} from "./summary-job.ts"
import {
  entryBodyHash8,
  isDirty,
  markDirty,
  parseSummaryHeader,
  summaryPathFor,
} from "./summary-refresh.ts"

const SAVED_HOME = process.env.HOME
const SAVED_AGENT_HOME = process.env.MINIMAL_AGENT_HOME
const SAVED_STRATEGY = process.env[SUMMARY_STRATEGY_ENV]

let home: string
let memoryPath: string
let summaryPath: string

const BULLETS = [
  { id: "a1-0001", body: "Use bun for every JS command in this repo." },
  { id: "a2-0002", body: "Run the gate with exit code, not the tail." },
  { id: "a3-0003", body: "Never force push main in any repo." },
]

const SUMMARY_BODY = "## Summary\n\n- Use bun. Check exit codes. No force push."

/** Core `reject("transport", ...)` for a side call whose stream was cut. */
const CUT_SIDE: Partial<LlmSideResult> = {
  text: "",
  stopReason: "error",
  reason: "transport",
  detail: "the stream was cut before its end",
  usage: { inputTokens: 0, outputTokens: 0 },
}

function writeMemory(bullets = BULLETS): string {
  const text = `${bullets.map((b) => formatBullet({ ...b, ts: null, sid: null })).join("\n")}\n`
  writeFileSync(memoryPath, text)
  return text
}

function cfgOf(over: Partial<MemorySummaryParams> = {}): MemorySummaryParams {
  return { ...DEFAULT_MEMORY_CONFIG.summary, minBullets: 2, minBytes: 10, ...over }
}

interface Warn {
  id: string
  message: string
}

function makeLog(warns: Warn[]): Pick<PluginLogger, "warn"> {
  return { warn: (id, message) => warns.push({ id, message }) }
}

interface FakeHost {
  host: PluginHost
  calls: LlmSideRequest[]
}

interface FakeHostOpts {
  utility?: boolean
  request?: boolean
  text?: string
  /** Models that provider `acme` serves (`findForProvider`). */
  served?: string[]
  /** Result of the side call. Defaults to a good summary. */
  result?: Partial<LlmSideResult>
}

function fakeHost(opts: FakeHostOpts = {}): FakeHost {
  const calls: LlmSideRequest[] = []
  const host: PluginHost = {
    llm: {
      complete: async () => "",
      ...(opts.request === false
        ? {}
        : {
            request: async (req: LlmSideRequest): Promise<LlmSideResult> => {
              calls.push(req)
              await new Promise((r) => setTimeout(r, 5))
              return {
                text: opts.text ?? SUMMARY_BODY,
                stopReason: "end_turn",
                model: req.model ?? "",
                provider: "acme",
                usage: { inputTokens: 1, outputTokens: 1 },
                latencyMs: 1,
                ...opts.result,
              }
            },
          }),
    },
    models: {
      ...(opts.utility === false
        ? {}
        : {
            utilityFor: (providerId?: string) => ({
              modelId: "tiny-1",
              providerId: providerId ?? "acme",
              structured: "none" as const,
              thinkingOff: true,
            }),
          }),
      findForProvider: (id: string, providerId: string) =>
        providerId === "acme" && (opts.served ?? ["big-9", "tiny-1"]).includes(id)
          ? { id, providerId }
          : undefined,
    },
  }
  return { host, calls }
}

function jobOpts(over: Partial<SummaryJobOpts> & { warns?: Warn[] } = {}): SummaryJobOpts {
  const { warns = [], ...rest } = over
  return {
    scope: "project",
    memoryPath,
    cwd: "/work/proj",
    sid: "sid-1",
    cfg: cfgOf({ strategy: "side-call" }),
    env: {},
    providerId: "acme",
    log: makeLog(warns),
    ...rest,
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ma-memsum-"))
  process.env.HOME = home
  delete process.env.MINIMAL_AGENT_HOME
  delete process.env[SUMMARY_STRATEGY_ENV]
  const dir = join(home, "mem")
  mkdirSync(dir, { recursive: true })
  memoryPath = join(dir, "memory.md")
  summaryPath = join(dir, "memory.summary.md")
  resetSummaryJobState()
  setSummaryRenderer((name) => `prompt:${name}`)
})

afterEach(() => {
  resetSummaryJobState()
  rmSync(home, { recursive: true, force: true })
  if (SAVED_HOME === undefined) delete process.env.HOME
  else process.env.HOME = SAVED_HOME
  if (SAVED_AGENT_HOME === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = SAVED_AGENT_HOME
  if (SAVED_STRATEGY === undefined) delete process.env[SUMMARY_STRATEGY_ENV]
  else process.env[SUMMARY_STRATEGY_ENV] = SAVED_STRATEGY
})

describe("runSummaryJob: lock", () => {
  it("two jobs race on one scope: one writes, one skips locked", async () => {
    writeMemory()
    const { host, calls } = fakeHost()
    const [a, b] = await Promise.all([
      runSummaryJob(jobOpts({ host })),
      runSummaryJob(jobOpts({ host })),
    ])
    const results = [a, b]
    expect(results.filter((r) => r.wrote)).toHaveLength(1)
    expect(results.filter((r) => r.reason === "locked")).toHaveLength(1)
    expect(calls).toHaveLength(1)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
  })

  it("takes a lock with an old startedAt", async () => {
    writeMemory()
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString()
    writeFileSync(
      `${summaryPath}.lock`,
      JSON.stringify({ pid: process.pid, sid: "x", startedAt: old }),
    )
    const r = await runSummaryJob(jobOpts({ host: fakeHost().host }))
    expect(r.wrote).toBe(true)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
  })

  it("takes a lock with a dead pid", async () => {
    writeMemory()
    const now = new Date().toISOString()
    writeFileSync(`${summaryPath}.lock`, JSON.stringify({ pid: 999_999, sid: "x", startedAt: now }))
    const r = await runSummaryJob(jobOpts({ host: fakeHost().host, pidAlive: () => false }))
    expect(r.wrote).toBe(true)
  })

  it("does not unlink a peer lock written after a dead-pid check", () => {
    const path = join(home, "race2.lock")
    const now = new Date().toISOString()
    writeFileSync(path, JSON.stringify({ pid: 999_999, sid: "old", startedAt: now }))
    const theirs = JSON.stringify({ pid: 4242, sid: "peer", startedAt: now })
    const got = acquireLock(path, {
      pidAlive: () => {
        // A peer takes the lock over between the stale check and the unlink.
        writeFileSync(path, theirs)
        return false
      },
    })
    expect(got).toBeNull()
    expect(readFileSync(path, "utf-8")).toBe(theirs)
  })

  it("keeps a fresh lock of a live pid", () => {
    const path = join(home, "x.lock")
    const first = acquireLock(path, { pidAlive: () => true })
    expect(first).not.toBeNull()
    expect(acquireLock(path, { pidAlive: () => true })).toBeNull()
  })
})

describe("runSummaryJob: strategy chain", () => {
  it("off: requestFn is never called", async () => {
    writeMemory()
    const { host, calls } = fakeHost()
    const r = await runSummaryJob(jobOpts({ host, cfg: cfgOf({ strategy: "off" }) }))
    expect(r).toMatchObject({ wrote: false, skipped: true, reason: "off" })
    expect(calls).toHaveLength(0)
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("unknown slug in env: off, no call", async () => {
    writeMemory()
    const { host, calls } = fakeHost()
    const warns: Warn[] = []
    const r = await runSummaryJob(
      jobOpts({ host, warns, env: { [SUMMARY_STRATEGY_ENV]: "magic" } }),
    )
    expect(r.reason).toBe("off")
    expect(calls).toHaveLength(0)
    expect(warns.filter((w) => w.id === "memory.summary_strategy_unknown")).toHaveLength(1)
  })

  it("side-call writes the v2 header and the body", async () => {
    const text = writeMemory()
    const { host, calls } = fakeHost()
    noteSave(memoryPath)
    markDirty({ scope: "project", cwd: "/work/proj", sid: "sid-1" })
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(calls[0]).toMatchObject({ model: "tiny-1", purpose: "summary", thinking: "off" })
    const out = readFileSync(summaryPath, "utf-8")
    const header = parseSummaryHeader(out)
    expect(header?.kind).toBe("v2")
    if (header?.kind !== "v2") return
    expect(header.strategy).toBe("side-call")
    expect(header.model).toBe("acme/tiny-1")
    const hasher = new Bun.CryptoHasher("sha256")
    hasher.update(text)
    expect(header.sourceSha256).toBe(hasher.digest("hex"))
    for (const b of BULLETS) expect(header.entries[b.id]).toBe(entryBodyHash8(b.body))
    expect(out.endsWith(`${SUMMARY_BODY}\n`)).toBe(true)
    expect(getSaveCount(memoryPath)).toBe(0)
    expect(isDirty({ scope: "project", cwd: "/work/proj", sid: "sid-1" })).toBe(false)
  })

  it("cold-fork,side-call with no llmFork: cold-fork warns once, side-call writes", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host } = fakeHost()
    const cfg = cfgOf({ strategy: "cold-fork,side-call" })
    const r1 = await runSummaryJob(jobOpts({ host, warns, cfg }))
    rmSync(summaryPath)
    const r2 = await runSummaryJob(jobOpts({ host, warns, cfg }))
    expect(r1).toEqual({ wrote: true, strategy: "side-call" })
    expect(r2.wrote).toBe(true)
    const forkWarns = warns.filter((w) => w.id === "memory.summary_fork_unavailable")
    expect(forkWarns).toHaveLength(1)
  })
})

describe("runSummaryJob: configured model", () => {
  it("model of the live provider: no allowOtherProvider", async () => {
    writeMemory()
    const { host, calls } = fakeHost()
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "side-call", model: "big-9" }) }),
    )
    expect(r.wrote).toBe(true)
    expect(calls[0]?.model).toBe("big-9")
    expect(calls[0] && "allowOtherProvider" in calls[0]).toBe(false)
  })

  it("model of another provider: one warning and allowOtherProvider", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host, calls } = fakeHost({ result: { provider: "other", model: "far-2" } })
    const cfg = cfgOf({ strategy: "side-call", model: "far-2" })
    await runSummaryJob(jobOpts({ host, warns, cfg }))
    rmSync(summaryPath)
    await runSummaryJob(jobOpts({ host, warns, cfg }))
    expect(calls[0]?.allowOtherProvider).toBe(true)
    expect(warns.filter((w) => w.id === "memory.summary_model_other_provider")).toHaveLength(1)
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" ? header.model : "").toBe("other/far-2")
  })

  it("header model comes from the side call result", async () => {
    writeMemory()
    const { host } = fakeHost({ result: { provider: "acme", model: "tiny-1-2026" } })
    await runSummaryJob(jobOpts({ host }))
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" ? header.model : "").toBe("acme/tiny-1-2026")
  })
})

describe("runSummaryJob: backoff after a failed paid call", () => {
  it("skips the scope until memory.md changes or the delay passes", async () => {
    writeMemory()
    let t = 1_000_000
    const now = () => t
    const bad = fakeHost({ text: "" })
    const r1 = await runSummaryJob(jobOpts({ host: bad.host, now }))
    expect(r1.reason).toBe("empty-output")
    const good = fakeHost()
    const r2 = await runSummaryJob(jobOpts({ host: good.host, now }))
    expect(r2.reason).toBe("backoff")
    expect(good.calls).toHaveLength(0)
    t += FAILED_SEND_BACKOFF_MS
    const r3 = await runSummaryJob(jobOpts({ host: good.host, now }))
    expect(r3.wrote).toBe(true)
    expect(good.calls).toHaveLength(1)
  })

  it("a new memory.md ends the backoff at once", async () => {
    writeMemory()
    const bad = fakeHost({ result: { stopReason: "timeout", reason: "timeout" } })
    expect((await runSummaryJob(jobOpts({ host: bad.host }))).reason).toBe("timeout")
    const good = fakeHost()
    expect((await runSummaryJob(jobOpts({ host: good.host }))).reason).toBe("backoff")
    writeMemory([...BULLETS, { id: "a4-0004", body: "Read the SPEC before the code." }])
    expect((await runSummaryJob(jobOpts({ host: good.host }))).wrote).toBe(true)
  })

  it("a cut stream keeps the old summary and the dirty mark, and sets the backoff", async () => {
    writeMemory()
    const old = "## Summary\n\n- Old summary, with no newline at the end."
    writeFileSync(summaryPath, old)
    const scope = { scope: "project", cwd: "/work/proj", sid: "sid-1" } as const
    markDirty(scope)
    let t = 1_000_000
    const now = () => t

    const cut = fakeHost({ result: CUT_SIDE })
    const r1 = await runSummaryJob(jobOpts({ host: cut.host, now }))
    expect(readFileSync(summaryPath, "utf-8")).toBe(old)
    expect(r1).toMatchObject({ wrote: false, reason: "send-failed", strategy: "side-call" })
    // No temporary file and no lock file.
    expect(readdirSync(join(home, "mem")).sort()).toEqual(["memory.md", "memory.summary.md"])
    expect(isDirty(scope)).toBe(true)
    expect(cut.calls).toHaveLength(1)

    // One ms before the end of the 30 min: nothing is sent.
    expect(FAILED_SEND_BACKOFF_MS).toBe(30 * 60 * 1000)
    const good = fakeHost()
    t += FAILED_SEND_BACKOFF_MS - 1
    expect((await runSummaryJob(jobOpts({ host: good.host, now }))).reason).toBe("backoff")
    expect(good.calls).toHaveLength(0)
    expect(readFileSync(summaryPath, "utf-8")).toBe(old)
    expect(isDirty(scope)).toBe(true)

    t += 1
    const r3 = await runSummaryJob(jobOpts({ host: good.host, now }))
    expect(r3).toEqual({ wrote: true, strategy: "side-call" })
    expect(good.calls).toHaveLength(1)
    expect(readFileSync(summaryPath, "utf-8").endsWith(`${SUMMARY_BODY}\n`)).toBe(true)
    expect(isDirty(scope)).toBe(false)
  })

  it("a refusal before the send sets no backoff", async () => {
    writeMemory()
    const refused = fakeHost({ result: { stopReason: "error", reason: "other-provider" } })
    expect((await runSummaryJob(jobOpts({ host: refused.host }))).reason).toBe("send-failed")
    const good = fakeHost()
    expect((await runSummaryJob(jobOpts({ host: good.host }))).wrote).toBe(true)
  })
})

describe("runSummaryJob: skips", () => {
  it("below threshold: skipped, no file", async () => {
    writeMemory()
    const { host, calls } = fakeHost()
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "side-call", minBullets: 30 }) }),
    )
    expect(r.reason).toBe("below-threshold")
    expect(calls).toHaveLength(0)
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("no requestFn: skipped with one warning", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host } = fakeHost({ request: false })
    const r1 = await runSummaryJob(jobOpts({ host, warns }))
    const r2 = await runSummaryJob(jobOpts({ host, warns }))
    expect(r1).toMatchObject({ wrote: false, skipped: true, reason: "no-request" })
    expect(r2.reason).toBe("no-request")
    expect(warns.filter((w) => w.id === "memory.summary_no_request")).toHaveLength(1)
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("no renderer: skipped no-renderer", async () => {
    writeMemory()
    resetSummaryJobState()
    const { host, calls } = fakeHost()
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r.reason).toBe("no-renderer")
    expect(calls).toHaveLength(0)
  })

  it("no utilityFor: parent target with ceilings bypassed", async () => {
    writeMemory()
    const { host, calls } = fakeHost({ utility: false })
    const r = await runSummaryJob(jobOpts({ host, parent: { model: "big-9" } }))
    expect(r.wrote).toBe(true)
    expect(calls[0]?.model).toBe("big-9")
    expect(calls[0]?.maxUsdPerMTokIn ?? 0).toBeGreaterThan(1000)
    expect(calls[0]?.maxUsdPerMTokOut ?? 0).toBeGreaterThan(1000)
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" ? header.model : "").toBe("acme/big-9")
  })

  it("parent target over the token cap: token-cap", async () => {
    const big = Array.from({ length: 40 }, (_, i) => ({
      id: `b${i}-0000`,
      body: "x".repeat(Math.ceil((PER_RUN_TOKEN_CAP * 4) / 40)),
    }))
    writeMemory(big)
    const { host, calls } = fakeHost({ utility: false })
    const r = await runSummaryJob(jobOpts({ host, parent: { model: "big-9" } }))
    expect(r.reason).toBe("token-cap")
    expect(calls).toHaveLength(0)
  })

  it("parent model of another provider: no fallback, one warning", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host, calls } = fakeHost({ utility: false, served: ["tiny-1"] })
    const r1 = await runSummaryJob(jobOpts({ host, warns, parent: { model: "big-9" } }))
    const r2 = await runSummaryJob(jobOpts({ host, warns, parent: { model: "big-9" } }))
    expect(r1.reason).toBe("no-model")
    expect(r2.reason).toBe("no-model")
    expect(calls).toHaveLength(0)
    expect(warns.filter((w) => w.id === "memory.summary_parent_other_provider")).toHaveLength(1)
  })

  it("no model at all: no-model", async () => {
    writeMemory()
    const { host } = fakeHost({ utility: false })
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r.reason).toBe("no-model")
  })
})

describe("summary_trigger", () => {
  interface CtxOpts {
    run?: HookHandlerContext["run"]
    env?: Record<string, string>
    abort?: AbortSignal
    sid?: string
  }

  function hookCtx(host: PluginHost, o: CtxOpts = {}): HookHandlerContext {
    const noop = () => {}
    return {
      channel: "turn.didEnd",
      packageDir: join(home, "pkg"),
      cwd: join(home, "proj"),
      env: o.env ?? {},
      abort: o.abort ?? new AbortController().signal,
      log: {
        emergency: noop,
        alert: noop,
        critical: noop,
        error: noop,
        warn: noop,
        notice: noop,
        info: noop,
        debug: noop,
      },
      host,
      agent: { sessionId: o.sid ?? "sid-1", pid: process.pid, model: "big-9" },
      run: o.run ?? { mode: "repl", interactive: true, providerId: "acme" },
    }
  }

  function cfgWith(strategy: string, idleMs = 5000): MemoryConfig {
    const base = DEFAULT_MEMORY_CONFIG.summary
    return {
      ...DEFAULT_MEMORY_CONFIG,
      summary: { ...base, strategy, minBullets: 2, minBytes: 10, trigger: { idleMs, saves: 3 } },
    }
  }

  /** Write a project memory file at the path the trigger reads. */
  function writeProjectMemory(ctx: HookHandlerContext): string {
    const path = projectMemoryPath(ctx.cwd)
    mkdirSync(dirname(path), { recursive: true })
    const text = `${BULLETS.map((b) => formatBullet({ ...b, ts: null, sid: null })).join("\n")}\n`
    writeFileSync(path, text)
    return path
  }

  const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  it("strategy off: no timer and no call", async () => {
    const { host, calls } = fakeHost()
    summaryTrigger({ ok: true }, hookCtx(host), { loadConfig: () => cfgWith("off") })
    expect(scheduledSummaryJobCount()).toBe(0)
    await tick(10)
    expect(calls).toHaveLength(0)
  })

  it("strategy on: a new turn end resets the one idle timer", () => {
    const { host } = fakeHost()
    const deps = { loadConfig: () => cfgWith("side-call") }
    summaryTrigger({ ok: true }, hookCtx(host), deps)
    summaryTrigger({ ok: true }, hookCtx(host), deps)
    expect(scheduledSummaryJobCount()).toBe(1)
  })

  it("keys the idle timer by session and cwd", () => {
    const { host } = fakeHost()
    const deps = { loadConfig: () => cfgWith("side-call") }
    summaryTrigger({ ok: true }, hookCtx(host, { sid: "a" }), deps)
    summaryTrigger({ ok: true }, hookCtx(host, { sid: "b" }), deps)
    expect(scheduledSummaryJobCount()).toBe(2)
  })

  it("dry run: no timer", () => {
    const { host } = fakeHost()
    const run = { mode: "repl", interactive: true, providerId: "acme", dryRun: true }
    summaryTrigger({ ok: true }, hookCtx(host, { run }), { loadConfig: () => cfgWith("side-call") })
    expect(scheduledSummaryJobCount()).toBe(0)
  })

  it("sub-agent: no timer (run fact or env)", () => {
    const { host } = fakeHost()
    const deps = { loadConfig: () => cfgWith("side-call") }
    const run = { mode: "subagent", interactive: false, subagent: { id: "w1" } }
    summaryTrigger({ ok: true }, hookCtx(host, { run }), deps)
    const env = { MINIMAL_AGENT_SUBAGENT_ID: "w2" }
    summaryTrigger({ ok: true }, hookCtx(host, { env }), deps)
    expect(scheduledSummaryJobCount()).toBe(0)
  })

  it("a new turn start cancels the pending idle timer", () => {
    const { host } = fakeHost()
    const ctx = hookCtx(host)
    summaryTrigger({ ok: true }, ctx, { loadConfig: () => cfgWith("side-call") })
    expect(scheduledSummaryJobCount()).toBe(1)
    summaryTurnStart({}, { agent: { sessionId: "other", pid: 1 }, cwd: ctx.cwd })
    expect(scheduledSummaryJobCount()).toBe(1)
    summaryTurnStart({}, ctx)
    expect(scheduledSummaryJobCount()).toBe(0)
    expect(idleTimerKey(ctx)).toContain("sid-1")
  })

  it("the idle timer fires and runs the job with the live provider", async () => {
    const { host, calls } = fakeHost()
    const ctx = hookCtx(host, { run: { mode: "repl", interactive: true, providerId: "acme" } })
    const path = writeProjectMemory(ctx)
    summaryTrigger({ ok: true }, ctx, { loadConfig: () => cfgWith("side-call", 0) })
    await tick()
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(calls[0]?.model).toBe("tiny-1")
    const header = parseSummaryHeader(readFileSync(summaryPathFor(path), "utf-8"))
    expect(header?.kind === "v2" ? header.model : "").toBe("acme/tiny-1")
  })

  it("abort cancels the pending idle timer", async () => {
    const { host, calls } = fakeHost()
    const ac = new AbortController()
    const ctx = hookCtx(host, { abort: ac.signal })
    writeProjectMemory(ctx)
    summaryTrigger({ ok: true }, ctx, { loadConfig: () => cfgWith("side-call", 1) })
    expect(scheduledSummaryJobCount()).toBe(1)
    ac.abort()
    expect(scheduledSummaryJobCount()).toBe(0)
    await tick()
    expect(calls).toHaveLength(0)
  })

  // Phase 1 follow-up: `summary_send_cancel` runs the same default export on
  // `message.willSend`, because web emits no `turn.willStart`.
  /** A `message.willSend` payload: the core `SendSnapshot` shape. The handler ignores it. */
  const SNAPSHOT = { messages: [], model: "big-9", providerId: "acme", request: {} }
  /** A fork send: core sets `SendSnapshot.fork`. The handler cancels on every send. */
  const FORK_SNAPSHOT = { ...SNAPSHOT, fork: { purpose: "summary" } }

  function sendCtx(host: PluginHost, sid = "sid-1"): HookHandlerContext {
    return { ...hookCtx(host, { sid }), channel: "message.willSend" }
  }

  it("a message.willSend cancels the pending idle timer of its session only", () => {
    const { host } = fakeHost()
    const end = hookCtx(host)
    summaryTrigger({ ok: true }, end, { loadConfig: () => cfgWith("side-call") })
    expect(scheduledSummaryJobCount()).toBe(1)
    expect(summaryTurnStart(SNAPSHOT, sendCtx(host, "other"))).toBeUndefined()
    expect(scheduledSummaryJobCount()).toBe(1)
    expect(summaryTurnStart(SNAPSHOT, sendCtx(host))).toBeUndefined()
    expect(scheduledSummaryJobCount()).toBe(0)
    expect(idleTimerKey(sendCtx(host))).toBe(idleTimerKey(end))
  })

  it("a message.willSend with no timer arms nothing", () => {
    const { host } = fakeHost()
    expect(scheduledSummaryJobCount()).toBe(0)
    summaryTurnStart(SNAPSHOT, sendCtx(host))
    summaryTurnStart(SNAPSHOT, sendCtx(host))
    expect(scheduledSummaryJobCount()).toBe(0)
  })

  /** Write the global memory.md too: both scopes need a summary. */
  function writeBothScopes(ctx: HookHandlerContext): { project: string; global: string } {
    const project = writeProjectMemory(ctx)
    const global = globalMemoryPath()
    mkdirSync(dirname(global), { recursive: true })
    writeFileSync(global, readFileSync(project, "utf-8"))
    return { project, global }
  }

  it("inline-turn: an idle arms the project scope only, a later idle arms the global scope", async () => {
    resetInlineState()
    const { host } = fakeHost()
    const injects: unknown[] = []
    const emit = (channel: string, payload?: unknown) => {
      if (channel === "prompt.inject") injects.push(payload)
    }
    const ctx = { ...hookCtx(host), emit }
    const paths = writeBothScopes(ctx)
    const deps = { loadConfig: () => cfgWith("inline-turn", 0) }
    summaryTrigger({ ok: true }, ctx, deps)
    await tick()
    expect(injects).toHaveLength(1)
    expect(getPendingInline("sid-1")?.scope).toBe("project")
    expect(existsSync(summaryPathFor(paths.global))).toBe(false)

    // The project request ends (here: dropped), and the project scope has a summary.
    resetInlineState()
    writeFileSync(summaryPathFor(paths.project), SUMMARY_BODY)
    summaryTrigger({ ok: true }, ctx, deps)
    await tick()
    expect(injects).toHaveLength(2)
    expect(getPendingInline("sid-1")?.scope).toBe("global")
    resetInlineState()
  })

  it("side-call: one idle writes both scopes", async () => {
    const { host, calls } = fakeHost()
    const ctx = hookCtx(host)
    const paths = writeBothScopes(ctx)
    summaryTrigger({ ok: true }, ctx, { loadConfig: () => cfgWith("side-call", 0) })
    await tick(60)
    expect(calls).toHaveLength(2)
    expect(existsSync(summaryPathFor(paths.project))).toBe(true)
    expect(existsSync(summaryPathFor(paths.global))).toBe(true)
  })

  it("a fork send still cancels and arms nothing", () => {
    const { host } = fakeHost()
    summaryTrigger({ ok: true }, hookCtx(host), { loadConfig: () => cfgWith("side-call") })
    expect(scheduledSummaryJobCount()).toBe(1)
    expect(summaryTurnStart(FORK_SNAPSHOT, sendCtx(host))).toBeUndefined()
    expect(scheduledSummaryJobCount()).toBe(0)
    expect(summaryTurnStart(FORK_SNAPSHOT, sendCtx(host))).toBeUndefined()
    expect(scheduledSummaryJobCount()).toBe(0)
  })
})
