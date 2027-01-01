/**
 * Tests for strategy B (`cold-fork`) in the background summary job
 * (`lib/summary-job.ts`, `lib/cold-fork.ts`). SPEC 5.3.3 to 5.3.7, 5.5,
 * risk 1 and risk 2 (per-day cap). The fork result kinds follow
 * `notes/fork-api-contract.md` section 1: every "cannot run" kind goes to
 * the next slug, only `busy` stops the run. `tail-invalid` sends no request:
 * the job retries once with tail `merge`, then goes to the next slug.
 * `timeout`, `auth` and `transport` are not kinds: they are `error` with a
 * `reason` and a `detail`.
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
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { runColdFork } from "./cold-fork.ts"
import type {
  LlmForkAvailability,
  LlmForkErrorReason,
  LlmForkKind,
  LlmForkRequest,
  LlmForkResult,
  LlmSideRequest,
  LlmSideResult,
  PluginHost,
  PluginLogger,
} from "./host-types.ts"
import {
  DEFAULT_MEMORY_CONFIG,
  type MemorySummaryParams,
  resolveMemoryConfig,
  SUMMARY_FORK_TAIL_ENV,
  SUMMARY_STRATEGY_ENV,
} from "./memory-config.ts"
import { formatBullet } from "./parse.ts"
import {
  resetSummaryJobState,
  runSummaryJob,
  type SummaryJobOpts,
  setSummaryRenderer,
} from "./summary-job.ts"
import { isDirty, markDirty, parseSummaryHeader } from "./summary-refresh.ts"

const SAVED_HOME = process.env.HOME
const SAVED_AGENT_HOME = process.env.MINIMAL_AGENT_HOME

let home: string
let memoryPath: string
let summaryPath: string

const BULLETS = [
  { id: "a1-0001", body: "Use bun for every JS command in this repo." },
  { id: "a2-0002", body: "Run the gate with exit code, not the tail." },
  { id: "a3-0003", body: "Never force push main in any repo." },
]

const FORK_BODY = "## Summary\n\n- Fork: use bun. Check exit codes."
const SIDE_BODY = "## Summary\n\n- Side: use bun."

function writeMemory(): string {
  const text = `${BULLETS.map((b) => formatBullet({ ...b, ts: null, sid: null })).join("\n")}\n`
  writeFileSync(memoryPath, text)
  return text
}

function cfgOf(over: Partial<MemorySummaryParams> = {}): MemorySummaryParams {
  return {
    ...DEFAULT_MEMORY_CONFIG.summary,
    minBullets: 2,
    minBytes: 10,
    // `minPrefixTokens` is optional with no default (decision 2026-12-19).
    fork: { tail: "with-last-reply", perDay: 3 },
    ...over,
  }
}

interface Warn {
  id: string
  message: string
}

interface Row {
  channel: string
  payload: { source?: string; text?: string; block?: { title?: string; info?: string } }
}

type ForkStep = Partial<LlmForkResult> | "throw"

interface FakeSetup {
  host: PluginHost
  /** The fake `host.llmFork` object. It is not on the host when `noFork` is set. */
  fork: FakeFork
  /** The same array as `fork.calls`. */
  forks: LlmForkRequest[]
  sides: LlmSideRequest[]
}

interface FakeForkOpts {
  /** One result per forkLive call, in order. The last one repeats. */
  steps?: ForkStep[]
  /** No `llmFork` on the host. */
  noFork?: boolean
  /** Delay of forkLive, ms. */
  delayMs?: number
  /** Result of `available()`. Default `{ ok: true }`. */
  available?: LlmForkAvailability
}

/** Contract section 1: kinds that send no request. Each goes to the next slug. */
const CANNOT_RUN: LlmForkKind[] = [
  "unavailable",
  "unsupported",
  "no-snapshot",
  "stale-snapshot",
  "prefix-too-small",
  "privacy-blocked",
  "prefix-changed",
]

/**
 * A refused result: nothing sent, so no usage. Core phase 4 fills `model`
 * and `provider` on every result, also here. The job still uses
 * `ctx.run.target` for the failed row (accepted default, 2026-12-19).
 */
function refused(kind: LlmForkKind): ForkStep {
  return {
    kind,
    ok: false,
    text: "",
    usage: undefined,
    costUsd: undefined,
    durationMs: 0,
    prefixHash: "",
    model: "claude-live-1",
    provider: "anthropic",
  }
}

/** A sent request that failed: kind `error` with a reason and a detail. */
function failed(reason: LlmForkErrorReason, detail: string): ForkStep {
  return {
    kind: "error",
    ok: false,
    text: "",
    reason,
    detail,
    usage: { inputTokens: 10, outputTokens: 0 },
  }
}

/** The core result of a fork whose stream was cut: no text and no usage. */
const CUT_FORK: ForkStep = {
  kind: "error",
  text: "",
  reason: "transport",
  detail: "the stream was cut before its end",
  usage: undefined,
  costUsd: undefined,
}

/** Every required field of core `LlmForkResult` (phase 4) is set. */
const OK_FORK: LlmForkResult = {
  kind: "ok",
  ok: true,
  text: FORK_BODY,
  usage: { inputTokens: 1204, outputTokens: 1530, cacheReadTokens: 98112, cacheCreationTokens: 0 },
  costUsd: 0.0123,
  durationMs: 9800,
  prefixHash: "abc123",
  model: "claude-live-1",
  provider: "anthropic",
}

/**
 * A fake `ctx.host.llmFork` (shape `LlmForkApi`). It is a class
 * instance, and its methods use `this`, like the real core provider. A
 * detached call (`const { forkLive } = fork; forkLive(req)`) has no `this`
 * in a module, so it throws a TypeError. Reason (Walter, phase 5 review):
 * core called the fork privacy hook without `this`, so every real fork
 * failed closed. An object-literal fake with arrow functions hid that bug.
 *
 * TODO: add a test with the real host when core exports
 * `@minimal-agent/core/testing/plugin-host` (`buildPluginHost`) and
 * `@minimal-agent/core/testing/live-fork` (`LiveSnapshotHolder`,
 * `withLiveSnapshot`, `liveForkPortOf`). See the 6a plan, section 6.13.
 */
class FakeFork {
  readonly calls: LlmForkRequest[] = []
  /** Count of `available()` calls. */
  checks = 0
  /** The `this` of each `forkLive` call. Each entry must be this object. */
  readonly receivers: unknown[] = []
  readonly opts: FakeForkOpts

  constructor(opts: FakeForkOpts) {
    this.opts = opts
  }

  available(): LlmForkAvailability {
    this.checks += 1
    return this.opts.available ?? { ok: true, prefixHash: "abc123", approxTokens: 98112, ageMs: 10 }
  }

  async forkLive(req: LlmForkRequest): Promise<LlmForkResult> {
    this.receivers.push(this)
    this.calls.push(req)
    const delayMs = this.opts.delayMs
    if (delayMs) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delayMs)
        req.signal?.addEventListener("abort", () => {
          clearTimeout(t)
          resolve()
        })
      })
    }
    if (req.signal?.aborted) {
      return { ...OK_FORK, kind: "aborted", ok: false, text: "" }
    }
    const steps = this.opts.steps ?? [OK_FORK]
    const step = steps[Math.min(this.calls.length - 1, steps.length - 1)]
    if (step === "throw") throw new Error("boom")
    const kind = step.kind ?? OK_FORK.kind
    return { ...OK_FORK, ...step, kind, ok: kind === "ok" } as LlmForkResult
  }
}

/**
 * A fake host with a `FakeFork` as `llmFork` and a side call stub. The job
 * must call `host.llmFork.forkLive(req)` and `host.llmFork.available()`,
 * never a detached method.
 */
function fakeHost(opts: FakeForkOpts = {}): FakeSetup {
  const fork = new FakeFork(opts)
  const sides: LlmSideRequest[] = []
  const host: PluginHost = {
    ...(opts.noFork ? {} : { llmFork: fork }),
    llm: {
      complete: async () => "",
      request: async (req: LlmSideRequest): Promise<LlmSideResult> => {
        sides.push(req)
        return {
          text: SIDE_BODY,
          stopReason: "end_turn",
          model: req.model ?? "",
          provider: "anthropic",
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
        }
      },
    },
    models: {
      utilityFor: (providerId?: string) => ({
        modelId: "tiny-1",
        providerId: providerId ?? "anthropic",
        structured: "none" as const,
        thinkingOff: true,
      }),
      findForProvider: (id: string, providerId: string) => ({ id, providerId }),
    },
  }
  return { host, fork, forks: fork.calls, sides }
}

function makeLog(warns: Warn[]): Pick<PluginLogger, "warn"> {
  return { warn: (id, message) => warns.push({ id, message }) }
}

function jobOpts(
  over: Partial<SummaryJobOpts> & { warns?: Warn[]; rows?: Row[] } = {},
): SummaryJobOpts {
  const { warns = [], rows = [], ...rest } = over
  return {
    scope: "project",
    memoryPath,
    cwd: "/work/proj",
    sid: "sid-1",
    cfg: cfgOf({ strategy: "cold-fork" }),
    env: {},
    providerId: "anthropic",
    target: { providerId: "anthropic", model: "claude-live-1", credentialName: "work" },
    emit: (channel: string, payload?: unknown) => rows.push({ channel, payload } as Row),
    log: makeLog(warns),
    ...rest,
  } as SummaryJobOpts
}

function rowTexts(rows: Row[]): string[] {
  return rows.filter((r) => r.channel === "notification.emit").map((r) => r.payload.text ?? "")
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ma-memsum-fork-"))
  process.env.HOME = home
  delete process.env.MINIMAL_AGENT_HOME
  delete process.env[SUMMARY_STRATEGY_ENV]
  delete process.env[SUMMARY_FORK_TAIL_ENV]
  const dir = join(home, "mem")
  mkdirSync(dir, { recursive: true })
  memoryPath = join(dir, "memory.md")
  summaryPath = join(dir, "memory.summary.md")
  resetSummaryJobState()
  setSummaryRenderer((name, vars) => `prompt:${name}:${JSON.stringify(vars ?? {})}`)
})

afterEach(() => {
  resetSummaryJobState()
  rmSync(home, { recursive: true, force: true })
  if (SAVED_HOME === undefined) delete process.env.HOME
  else process.env.HOME = SAVED_HOME
  if (SAVED_AGENT_HOME === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = SAVED_AGENT_HOME
})

describe("cold-fork: off and gates", () => {
  it("off: no fork call", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    const r = await runSummaryJob(jobOpts({ host, cfg: cfgOf({ strategy: "off" }) }))
    expect(r).toMatchObject({ wrote: false, skipped: true, reason: "off" })
    expect(forks).toHaveLength(0)
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("no llmFork on the host: reason unavailable, one warning, next slug writes", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host, sides } = fakeHost({ noFork: true })
    const cfg = cfgOf({ strategy: "cold-fork,side-call" })
    const r = await runSummaryJob(jobOpts({ host, warns, cfg }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(sides).toHaveLength(1)
    expect(warns.filter((w) => w.id === "memory.summary_fork_unavailable")).toHaveLength(1)
  })

  it("cursor (bidi): the plugin keeps no provider list, core gives unsupported", async () => {
    writeMemory()
    const { host, forks, sides } = fakeHost({ steps: [refused("unsupported")] })
    const r = await runSummaryJob(
      jobOpts({
        host,
        providerId: "cursor",
        target: { providerId: "cursor", model: "c-1" },
        cfg: cfgOf({ strategy: "cold-fork,side-call" }),
      }),
    )
    expect(forks).toHaveLength(1)
    expect(sides).toHaveLength(1)
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
  })

  it("available() ok false: no forkLive call, next slug writes, no day-cap count", async () => {
    writeMemory()
    const cfg = cfgOf({
      strategy: "cold-fork,side-call",
      fork: { tail: "with-last-reply", perDay: 1 },
    })
    const off = fakeHost({ available: { ok: false } })
    const r = await runSummaryJob(jobOpts({ host: off.host, cfg }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(off.fork.checks).toBe(1)
    expect(off.forks).toHaveLength(0)
    expect(off.sides).toHaveLength(1)
    // perDay 1: the pre-check sent nothing, so a later run of the same day still forks.
    rmSync(summaryPath, { force: true })
    const on = fakeHost()
    const next = await runSummaryJob(jobOpts({ host: on.host, cfg }))
    expect(on.forks).toHaveLength(1)
    expect(next).toEqual({ wrote: true, strategy: "cold-fork" })
  })
})

describe("cold-fork: success", () => {
  it("writes a v2 header with strategy cold-fork and the snapshot model", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r).toEqual({ wrote: true, strategy: "cold-fork" })
    expect(forks).toHaveLength(1)
    expect(forks[0]).toMatchObject({
      purpose: "summary",
      tail: "with-last-reply",
      timeoutMs: 120000,
    })
    expect(forks[0]?.signal).toBeDefined()
    expect(forks[0]?.instruction).toContain("summarize-fork-tail")
    const out = readFileSync(summaryPath, "utf-8")
    const header = parseSummaryHeader(out)
    expect(header?.kind).toBe("v2")
    if (header?.kind !== "v2") return
    expect(header.strategy).toBe("cold-fork")
    expect(header.model).toBe("anthropic/claude-live-1")
    expect(out.endsWith(`${FORK_BODY}\n`)).toBe(true)
  })

  it("the job calls host.llmFork.forkLive with this bound: no detached method", async () => {
    writeMemory()
    const { host, fork } = fakeHost({ steps: [{ kind: "tool-call", text: "" }, {}] })
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r).toEqual({ wrote: true, strategy: "cold-fork" })
    // Two calls (tool-call retry), and each one saw the fake as `this`.
    expect(fork.receivers).toHaveLength(2)
    for (const self of fork.receivers) expect(self).toBe(fork)
    expect(fork.checks).toBeGreaterThanOrEqual(1)
    // Guard of the guard: a detached call has no `this`, so the fake rejects.
    // If the job did `const { forkLive } = host.llmFork`, the run above would fail.
    const { forkLive } = fork
    await expect(forkLive({ instruction: "x", purpose: "summary" })).rejects.toThrow(TypeError)
    expect(fork.receivers).toHaveLength(2)
  })

  it("an empty model on the result falls back to ctx.run.target, never the boot model", async () => {
    writeMemory()
    const { host } = fakeHost({ steps: [{ model: "", provider: "" }] })
    await runSummaryJob(
      jobOpts({
        host,
        parent: { model: "boot-model" },
        target: { providerId: "anthropic", model: "claude-switched-2" },
      }),
    )
    const header = parseSummaryHeader(readFileSync(summaryPath, "utf-8"))
    expect(header?.kind === "v2" && header.model).toBe("anthropic/claude-switched-2")
  })

  it("minPrefixTokens unset: the request has no minPrefixTokens key, core uses the model min", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    await runSummaryJob(jobOpts({ host }))
    expect(forks).toHaveLength(1)
    expect(Object.hasOwn(forks[0] ?? {}, "minPrefixTokens")).toBe(false)
  })

  it("minPrefixTokens 2048 in config: the request sends 2048", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    const cfg = cfgOf({
      strategy: "cold-fork",
      fork: { minPrefixTokens: 2048, tail: "with-last-reply", perDay: 3 },
    })
    await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks[0]?.minPrefixTokens).toBe(2048)
  })

  it("the tail env wins over the config key", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    await runSummaryJob(jobOpts({ host, env: { [SUMMARY_FORK_TAIL_ENV]: "merge" } }))
    expect(forks[0]?.tail).toBe("merge")
  })

  it("an unknown fork.tail config value warns one time, like the env value", async () => {
    const loaded = resolveMemoryConfig({ summary: { fork: { tail: "bogus" } } }).summary
    expect(loaded.fork.tail).toBe("with-last-reply")
    writeMemory()
    const warns: Warn[] = []
    const { host, forks } = fakeHost()
    const cfg = cfgOf({ strategy: "cold-fork", fork: loaded.fork })
    await runSummaryJob(jobOpts({ host, cfg, warns }))
    rmSync(summaryPath, { force: true })
    await runSummaryJob(jobOpts({ host, cfg, warns }))
    expect(forks.map((f) => f.tail)).toEqual(["with-last-reply", "with-last-reply"])
    const tailWarns = warns.filter((w) => w.id === "memory.summary_fork_tail_unknown")
    expect(tailWarns).toHaveLength(1)
    expect(tailWarns[0]?.message).toContain('"bogus"')
  })
})

describe("cold-fork: failure kinds", () => {
  for (const kind of CANNOT_RUN) {
    it(`${kind} goes to the next slug: side-call writes`, async () => {
      writeMemory()
      const { host, forks, sides } = fakeHost({ steps: [refused(kind)] })
      const cfg = cfgOf({ strategy: "cold-fork,side-call" })
      const r = await runSummaryJob(jobOpts({ host, cfg }))
      expect(r).toEqual({ wrote: true, strategy: "side-call" })
      expect(forks).toHaveLength(1)
      expect(sides).toHaveLength(1)
    })
  }

  it("a fresh session (no-snapshot) with cold-fork,side-call runs side-call", async () => {
    writeMemory()
    const { host, sides } = fakeHost({ steps: [refused("no-snapshot")] })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(sides).toHaveLength(1)
  })

  it("privacy-blocked and prefix-changed: failed row names the kind and side-call", async () => {
    for (const kind of ["privacy-blocked", "prefix-changed"] as const) {
      writeMemory()
      rmSync(summaryPath, { force: true })
      resetSummaryJobState()
      setSummaryRenderer((name, vars) => `prompt:${name}:${JSON.stringify(vars ?? {})}`)
      const rows: Row[] = []
      const { host, sides } = fakeHost({ steps: [refused(kind)] })
      const r = await runSummaryJob(
        jobOpts({ host, rows, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
      )
      expect(r).toEqual({ wrote: true, strategy: "side-call" })
      expect(sides).toHaveLength(1)
      expect(rowTexts(rows)).toContain(
        `memory summary: cold-fork failed (${kind}), next: side-call`,
      )
    }
  })

  it("error goes to the next slug", async () => {
    writeMemory()
    const { host, sides } = fakeHost({ steps: [failed("transport", "ECONNRESET")] })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(sides).toHaveLength(1)
  })

  it("error with reason timeout: next slug, counts for the day cap, the row names the reason", async () => {
    writeMemory()
    const rows: Row[] = []
    const cfg = cfgOf({
      strategy: "cold-fork,side-call",
      fork: { tail: "with-last-reply", perDay: 1 },
    })
    const { host, forks, sides } = fakeHost({
      steps: [failed("timeout", "no reply in 120000 ms"), {}],
    })
    const r = await runSummaryJob(jobOpts({ host, rows, cfg }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(forks).toHaveLength(1)
    expect(sides).toHaveLength(1)
    expect(rowTexts(rows)).toContain(
      "memory summary: cold-fork failed (error: timeout), next: side-call",
    )
    // perDay 1: the timeout sent a request, so the next run of the day is capped.
    rmSync(summaryPath, { force: true })
    const next = await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks).toHaveLength(1)
    expect(sides).toHaveLength(2)
    expect(next).toEqual({ wrote: true, strategy: "side-call" })
  })

  it("tail-invalid retries once with tail merge, then falls back", async () => {
    writeMemory()
    const { host, forks, sides } = fakeHost({
      steps: [refused("tail-invalid"), refused("tail-invalid")],
    })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(forks).toHaveLength(2)
    expect(forks[0]?.tail).toBe("with-last-reply")
    expect(forks[1]?.tail).toBe("merge")
    expect(sides).toHaveLength(1)
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
  })

  it("tail-invalid then success on the merge retry: cold-fork writes", async () => {
    writeMemory()
    const { host, forks, sides } = fakeHost({ steps: [refused("tail-invalid"), {}] })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(forks).toHaveLength(2)
    expect(forks[1]?.tail).toBe("merge")
    expect(sides).toHaveLength(0)
    expect(r).toEqual({ wrote: true, strategy: "cold-fork" })
  })

  it("prefix-too-small with no next slug: skip, no file", async () => {
    writeMemory()
    const { host } = fakeHost({ steps: [refused("prefix-too-small")] })
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r).toMatchObject({ wrote: false, reason: "prefix-too-small", strategy: "cold-fork" })
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("tool-call retries once with a stronger instruction, then falls back", async () => {
    writeMemory()
    const toolCall: ForkStep = { kind: "tool-call", text: "partial" }
    const { host, forks, sides } = fakeHost({ steps: [toolCall, toolCall] })
    const cfg = cfgOf({ strategy: "cold-fork,side-call" })
    const r = await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks).toHaveLength(2)
    expect(forks[1]?.instruction).not.toBe(forks[0]?.instruction)
    expect(forks[1]?.instruction).toContain("summarize-fork-retry")
    expect(sides).toHaveLength(1)
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
  })

  it("tool-call then success on the retry: cold-fork writes", async () => {
    writeMemory()
    const { host, forks, sides } = fakeHost({
      steps: [{ kind: "tool-call", text: "" }, {}],
    })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(forks).toHaveLength(2)
    expect(sides).toHaveLength(0)
    expect(r).toEqual({ wrote: true, strategy: "cold-fork" })
  })

  it("busy stops the whole run: no side-call call, no file", async () => {
    writeMemory()
    const { host, forks, sides } = fakeHost({ steps: [refused("busy")] })
    const r = await runSummaryJob(
      jobOpts({ host, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    expect(r).toMatchObject({ wrote: false, reason: "busy" })
    expect(forks).toHaveLength(1)
    expect(sides).toHaveLength(0)
    expect(existsSync(summaryPath)).toBe(false)
  })

  it("a throw in forkLive never escapes the job", async () => {
    writeMemory()
    const { host } = fakeHost({ steps: ["throw"] })
    const r = await runSummaryJob(jobOpts({ host }))
    expect(r.wrote).toBe(false)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
  })
})

describe("cold-fork: a cut stream", () => {
  it("keeps the old summary and the dirty mark, and a later run writes", async () => {
    writeMemory()
    const old = "## Summary\n\n- Old summary, with no newline at the end."
    writeFileSync(summaryPath, old)
    const scope = { scope: "project", cwd: "/work/proj", sid: "sid-1" } as const
    markDirty(scope)
    const { host, forks } = fakeHost({ steps: [CUT_FORK, {}] })

    const cut = await runSummaryJob(jobOpts({ host }))
    expect(readFileSync(summaryPath, "utf-8")).toBe(old)
    expect(cut).toMatchObject({ wrote: false, reason: "error", strategy: "cold-fork" })
    // No temporary file and no lock file.
    expect(readdirSync(join(home, "mem")).sort()).toEqual(["memory.md", "memory.summary.md"])
    expect(isDirty(scope)).toBe(true)
    expect(forks).toHaveLength(1)

    const good = await runSummaryJob(jobOpts({ host }))
    expect(good).toEqual({ wrote: true, strategy: "cold-fork" })
    expect(forks).toHaveLength(2)
    expect(readFileSync(summaryPath, "utf-8").endsWith(`${FORK_BODY}\n`)).toBe(true)
    expect(isDirty(scope)).toBe(false)
  })
})

describe("cold-fork: a cut reply with its text", () => {
  it("writes the text one time, with no second request", async () => {
    writeMemory()
    const { host, forks } = fakeHost({ steps: [{ ...CUT_FORK, partialText: FORK_BODY }] })
    expect(await runSummaryJob(jobOpts({ host }))).toEqual({ wrote: true, strategy: "cold-fork" })
    expect(readFileSync(summaryPath, "utf-8").endsWith(`${FORK_BODY}\n`)).toBe(true)
    expect(forks).toHaveLength(1)
  })
})

describe("cold-fork: per-day cap", () => {
  it("3 forks per session per day, then skip, and a new day runs again", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    let now = Date.parse("2026-12-19T10:00:00")
    const clock = () => now
    for (let i = 0; i < 3; i++) {
      rmSync(summaryPath, { force: true })
      const r = await runSummaryJob(jobOpts({ host, now: clock }))
      expect(r.wrote).toBe(true)
    }
    rmSync(summaryPath, { force: true })
    const capped = await runSummaryJob(jobOpts({ host, now: clock }))
    expect(capped).toMatchObject({ wrote: false, reason: "day-cap" })
    expect(forks).toHaveLength(3)

    now = Date.parse("2026-12-20T10:00:00")
    const next = await runSummaryJob(jobOpts({ host, now: clock }))
    expect(next.wrote).toBe(true)
    expect(forks).toHaveLength(4)
  })

  it("the cap is per session: another sid runs", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    const cfg = cfgOf({ strategy: "cold-fork", fork: { tail: "with-last-reply", perDay: 1 } })
    await runSummaryJob(jobOpts({ host, cfg }))
    rmSync(summaryPath, { force: true })
    const same = await runSummaryJob(jobOpts({ host, cfg }))
    const other = await runSummaryJob(jobOpts({ host, cfg, sid: "sid-2" }))
    expect(same.reason).toBe("day-cap")
    expect(other.wrote).toBe(true)
    expect(forks).toHaveLength(2)
  })

  it("no sid: reason unavailable, no fork call, no count, next slug writes", async () => {
    writeMemory()
    const warns: Warn[] = []
    const { host, forks, sides } = fakeHost()
    const cfg = cfgOf({ strategy: "cold-fork,side-call" })
    const r = await runSummaryJob(jobOpts({ host, cfg, sid: undefined, warns }))
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
    expect(forks).toHaveLength(0)
    expect(sides).toHaveLength(1)
    expect(warns.map((w) => w.id)).toContain("memory.summary_fork_no_sid")
  })

  it("the 7 cannot-run kinds do not count against the cap", async () => {
    writeMemory()
    const { host, forks } = fakeHost({ steps: [...CANNOT_RUN.map(refused), {}] })
    for (let i = 0; i < CANNOT_RUN.length; i++) await runSummaryJob(jobOpts({ host }))
    const r = await runSummaryJob(jobOpts({ host }))
    expect(forks).toHaveLength(CANNOT_RUN.length + 1)
    expect(r.wrote).toBe(true)
  })

  it("tail-invalid does not count against the cap: nothing was sent", async () => {
    writeMemory()
    const cfg = cfgOf({ strategy: "cold-fork", fork: { tail: "with-last-reply", perDay: 1 } })
    // Run 1: tail-invalid, then tail-invalid on the merge retry. Run 2: ok.
    const { host, forks } = fakeHost({
      steps: [refused("tail-invalid"), refused("tail-invalid"), {}],
    })
    const r1 = await runSummaryJob(jobOpts({ host, cfg }))
    expect(r1).toMatchObject({ wrote: false, reason: "tail-invalid" })
    const r2 = await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks).toHaveLength(3)
    expect(r2.wrote).toBe(true)
  })

  it("busy does not count against the cap", async () => {
    writeMemory()
    const cfg = cfgOf({ strategy: "cold-fork", fork: { tail: "with-last-reply", perDay: 1 } })
    const { host, forks } = fakeHost({ steps: [refused("busy"), {}] })
    await runSummaryJob(jobOpts({ host, cfg }))
    const r = await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks).toHaveLength(2)
    expect(r.wrote).toBe(true)
  })

  it("tool-call, error and aborted count: each sent a request", async () => {
    writeMemory()
    const usage = { inputTokens: 10, outputTokens: 5 }
    const { host, forks } = fakeHost({
      steps: [
        { kind: "tool-call", text: "", usage },
        { kind: "error", text: "", usage, reason: "transport", detail: "ECONNRESET" },
        { kind: "aborted", text: "", usage },
        {},
      ],
    })
    // perDay 3: tool-call (1), retry error (2), aborted (3), then the cap.
    const r1 = await runSummaryJob(jobOpts({ host }))
    const r2 = await runSummaryJob(jobOpts({ host }))
    expect(r1.wrote).toBe(false)
    expect(r2.wrote).toBe(false)
    expect(forks).toHaveLength(3)
    const capped = await runSummaryJob(jobOpts({ host }))
    expect(capped).toMatchObject({ wrote: false, reason: "day-cap" })
    expect(forks).toHaveLength(3)
  })

  it("the cap is checked before the tool-call retry", async () => {
    writeMemory()
    const cfg = cfgOf({
      strategy: "cold-fork,side-call",
      fork: { tail: "with-last-reply", perDay: 1 },
    })
    const { host, forks, sides } = fakeHost({ steps: [{ kind: "tool-call", text: "" }, {}] })
    const r = await runSummaryJob(jobOpts({ host, cfg }))
    expect(forks).toHaveLength(1)
    expect(sides).toHaveLength(1)
    expect(r).toEqual({ wrote: true, strategy: "side-call" })
  })
})

describe("cold-fork: abort", () => {
  it("an abort before the call: no fork call", async () => {
    writeMemory()
    const { host, forks } = fakeHost()
    const ac = new AbortController()
    ac.abort()
    const r = await runSummaryJob(jobOpts({ host, abortSignal: ac.signal }))
    expect(forks).toHaveLength(0)
    expect(r).toMatchObject({ wrote: false, reason: "aborted" })
  })

  it("an abort before the call: the failed row names no next slug", async () => {
    // The job checks the abort before each slug. So call runColdFork
    // directly to reach its own check before the fork call.
    const rows: Row[] = []
    const fork = new FakeFork({})
    const ac = new AbortController()
    ac.abort()
    const r = await runColdFork({
      scope: "project",
      sid: "sid-1",
      cfg: cfgOf({ strategy: "cold-fork,side-call" }),
      env: {},
      fork,
      emit: (channel: string, payload?: unknown) => rows.push({ channel, payload } as Row),
      abortSignal: ac.signal,
      sourceText: "- a",
      sourceBytes: 3,
      entryCount: 1,
      next: "side-call",
      render: (name) => name,
      now: Date.now,
      warnOnce: () => {},
      write: () => {},
    })
    expect(r).toEqual({ wrote: false, reason: "aborted" })
    expect(fork.calls).toHaveLength(0)
    const failed = rowTexts(rows).filter((t) => t.includes("cold-fork failed"))
    expect(failed).toEqual(["memory summary: cold-fork failed (aborted), no next slug"])
  })

  it("an abort during the call: the signal reaches the fork, no file, lock released", async () => {
    writeMemory()
    const { host, forks } = fakeHost({ delayMs: 200 })
    const ac = new AbortController()
    const p = runSummaryJob(
      jobOpts({ host, abortSignal: ac.signal, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }),
    )
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    const r = await p
    expect(forks[0]?.signal).toBe(ac.signal)
    expect(r).toMatchObject({ wrote: false, reason: "aborted" })
    expect(existsSync(summaryPath)).toBe(false)
    expect(existsSync(`${summaryPath}.lock`)).toBe(false)
  })
})

describe("cold-fork: TUI rows", () => {
  it("started and done rows with stats", async () => {
    writeMemory()
    const rows: Row[] = []
    const { host } = fakeHost()
    await runSummaryJob(jobOpts({ host, rows }))
    const texts = rowTexts(rows)
    expect(texts).toHaveLength(2)
    expect(texts[0]).toMatch(
      /^memory summary: cold-fork started, project scope, 3 entries, [\d.]+ (B|KB)$/,
    )
    expect(texts[1]).toBe(
      "memory summary: cold-fork done, 9.8 s, in 1,204, cache read 98,112, cache write 0, out 1,530, $0.0123",
    )
    expect(rows[0]?.payload.source).toBe("memory-summary")
    expect(rows[0]?.payload.block?.title).toBe("memory summary")
  })

  it("a failure row names the kind and the next slug", async () => {
    writeMemory()
    const rows: Row[] = []
    const { host } = fakeHost({ steps: [refused("prefix-too-small")] })
    await runSummaryJob(jobOpts({ host, rows, cfg: cfgOf({ strategy: "cold-fork,side-call" }) }))
    expect(rowTexts(rows)).toContain(
      "memory summary: cold-fork failed (prefix-too-small), next: side-call",
    )
  })

  it("showRows false: no row", async () => {
    writeMemory()
    const rows: Row[] = []
    const { host } = fakeHost()
    await runSummaryJob(
      jobOpts({ host, rows, cfg: cfgOf({ strategy: "cold-fork", showRows: false }) }),
    )
    expect(rows).toHaveLength(0)
  })

  it("a throwing emit never stops the job", async () => {
    writeMemory()
    const { host } = fakeHost()
    const r = await runSummaryJob(
      jobOpts({
        host,
        emit: () => {
          throw new Error("bus down")
        },
      }),
    )
    expect(r.wrote).toBe(true)
  })
})
