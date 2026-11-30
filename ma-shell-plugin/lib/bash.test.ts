/**
 * Behavior of the plugin Bash beyond the golden rows: the cwd port, the
 * env, abort, cap, timeout, promote, leaks and the cost of a foreground call.
 */

import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "bun:test"

import { groupAlive, type SpawnFn } from "ma-jobs-plugin/supervise"

import { executeTool } from "../../node_modules/@minimal-agent/core/src/tools/tools.ts"

import {
  BASH_DEFAULT_TIMEOUT_MS,
  BASH_MAX_TIMEOUT_MS,
  type BashForeground,
  type BashResult,
  bareCdPath,
  bashResult,
  MAX_BASH_OUTPUT_BYTES,
  resolveBashTimeout,
  runBash,
} from "./bash.ts"
import { type CwdPort, type ShellDeps, type ShellText, shellChildEnv } from "./deps.ts"

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ma-shell-")))
mkdirSync(join(ROOT, "child"))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

/** A text resolver that shows the kind and the facts. */
const TEXT: ShellText = {
  resolve: (kind, facts) => `<${kind} ${JSON.stringify(facts)}>`,
}

function cwdPort(start = ROOT): CwdPort & { sets: string[] } {
  let at = start
  const sets: string[] = []
  return {
    sets,
    get: () => at,
    set: (p) => {
      sets.push(p)
      at = p
    },
  }
}

function deps(extra: Partial<ShellDeps> = {}): ShellDeps {
  return { cwd: cwdPort(), text: TEXT, ...extra }
}

function result(f: BashForeground): BashResult {
  if (f.kind !== "result") throw new Error("expected a foreground result")
  return f.result
}

const noSpawn: SpawnFn = () => {
  throw new Error("spawn must not run")
}

/** True while a process whose argv has `marker` lives. */
function alive(marker: string): boolean {
  const r = Bun.spawnSync(["pgrep", "-f", marker])
  return r.stdout.toString().trim() !== ""
}

describe("bare cd through the cwd port", () => {
  test("parses only a bare cd with no operator", () => {
    expect(bareCdPath("cd /a")).toBe("/a")
    expect(bareCdPath("cd '/a b'")).toBe("/a b")
    expect(bareCdPath('cd "/a b"   ')).toBe("/a b")
    expect(bareCdPath("cd /a && ls")).toBeNull()
    expect(bareCdPath("cd $(pwd)")).toBeNull()
    expect(bareCdPath("cd")).toBeNull()
    expect(bareCdPath("echo cd /a")).toBeNull()
  })

  test("moves the cwd with no process, and a missing dir keeps it", async () => {
    const cwd = cwdPort()
    const ok = runBash({ command: "cd child" }, { cwd, text: TEXT }, { spawn: noSpawn })
    expect(ok.handle).toBeUndefined()
    expect(result(await ok.foreground)).toEqual({ content: "", isError: false, aborted: false })
    expect(cwd.get()).toBe(join(ROOT, "child"))
    const missing = runBash({ command: "cd nope" }, { cwd, text: TEXT }, { spawn: noSpawn })
    expect(result(await missing.foreground)).toEqual({
      content: '<tool_text.Bash.cd_no_dir {"path":"nope"}>',
      isError: true,
      aborted: false,
    })
    expect(cwd.get()).toBe(join(ROOT, "child"))
    // Same dir: no set (core fires the change listener only on a change).
    await runBash({ command: `cd ${join(ROOT, "child")}` }, { cwd, text: TEXT }).foreground
    expect(cwd.sets).toEqual([join(ROOT, "child")])
  })

  test("a chained cd runs in bash and keeps the sticky cwd", async () => {
    const cwd = cwdPort()
    const r = result(await runBash({ command: "cd child && pwd" }, { cwd }).foreground)
    expect(r.content).toBe(join(ROOT, "child"))
    expect(cwd.get()).toBe(ROOT)
  })

  test("a cwd port that throws on set does not break Bash", async () => {
    const cwd: CwdPort = {
      get: () => ROOT,
      set: () => {
        throw new Error("observer")
      },
    }
    expect(result(await runBash({ command: "cd child" }, { cwd }).foreground).isError).toBe(false)
  })
})

describe("env", () => {
  test("shellChildEnv: TERM=dumb wins, BUN_BE_BUN and identity keys go, config keys stay", () => {
    const env = shellChildEnv(
      {
        BUN_BE_BUN: "1",
        MINIMAL_AGENT_SUBAGENT_ID: "A1",
        MINIMAL_AGENT_LEAD_PID: "9",
        MINIMAL_AGENT_SUBAGENT_MODEL: "m",
        UNDEF: undefined,
        TERM: "xterm",
      },
      { COLUMNS: "99", TERM: "xterm-256color" },
    )
    expect(env).toEqual({ MINIMAL_AGENT_SUBAGENT_MODEL: "m", COLUMNS: "99", TERM: "dumb" })
  })

  test("the child sees the env", async () => {
    const r = result(
      await runBash(
        {
          command: 'echo "$TERM ${BUN_BE_BUN-unset} ${MINIMAL_AGENT_SUBAGENT_SID-unset} $COLUMNS"',
        },
        deps({
          processEnv: { ...process.env, BUN_BE_BUN: "1", MINIMAL_AGENT_SUBAGENT_SID: "s" },
          env: { values: () => ({ COLUMNS: "77", TERM: "xterm" }) },
        }),
      ).foreground,
    )
    expect(r.content).toBe("dumb unset unset 77")
  })
})

describe("abort", () => {
  test("partial output, the marker in content and on the stream, the group dies", async () => {
    const ac = new AbortController()
    const out: string[] = []
    const t0 = Date.now()
    const run = runBash(
      { command: "sleep 31.25 & echo partial; sleep 30" },
      deps({
        signal: ac.signal,
        onStdout: (s) => {
          out.push(s)
          if (out.join("").includes("partial")) ac.abort()
        },
      }),
    )
    const r = result(await run.foreground)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(r.content).toBe("partial\n<tool_text.Bash.aborted {}>")
    expect(r.aborted).toBe(true)
    expect(out.join("")).toBe("partial\n\n<tool_text.Bash.aborted {}>\n")
    expect(alive("sleep 31.25")).toBe(false)
  })

  test("before start: the canned text with no clamp, no spawn", async () => {
    const ac = new AbortController()
    ac.abort()
    const run = runBash({ command: "echo x" }, deps({ signal: ac.signal }), { spawn: noSpawn })
    expect(result(await run.foreground)).toEqual({
      content: '<tool_result.aborted {"site":"runtime"}>',
      isError: true,
      aborted: true,
      noClamp: true,
    })
  })
})

describe("cap and timeout", () => {
  test("yes past the cap: front marker, the group dies", async () => {
    const run = runBash({ command: "yes" }, deps())
    const r = result(await run.foreground)
    expect(
      r.content.startsWith(
        `<tool_text.Bash.output_cap {"maxBytes":${MAX_BASH_OUTPUT_BYTES}}>\ny\n`,
      ),
    ).toBe(true)
    expect(r.isError).toBe(true)
    expect(r.truncCtx?.totalBytes).toBeGreaterThan(MAX_BASH_OUTPUT_BYTES)
    const pid = run.handle?.pid ?? 0
    expect(groupAlive(pid)).toBe(false)
  })

  test("a smaller cap option", async () => {
    const r = result(await runBash({ command: "yes" }, deps(), { capBytes: 1024 }).foreground)
    expect(r.content.startsWith('<tool_text.Bash.output_cap {"maxBytes":1024}>')).toBe(true)
  })

  test("resolveBashTimeout: default, keep, clamp", () => {
    expect(resolveBashTimeout(undefined)).toEqual({
      timeoutMs: BASH_DEFAULT_TIMEOUT_MS,
      clamped: false,
    })
    expect(resolveBashTimeout(-1).timeoutMs).toBe(BASH_DEFAULT_TIMEOUT_MS)
    expect(resolveBashTimeout(Number.NaN).timeoutMs).toBe(BASH_DEFAULT_TIMEOUT_MS)
    expect(resolveBashTimeout("5")).toEqual({ timeoutMs: BASH_DEFAULT_TIMEOUT_MS, clamped: false })
    expect(resolveBashTimeout(1500)).toEqual({ timeoutMs: 1500, clamped: false })
    expect(resolveBashTimeout(BASH_MAX_TIMEOUT_MS + 1)).toEqual({
      timeoutMs: BASH_MAX_TIMEOUT_MS,
      clamped: true,
    })
  })

  test("the timer fires: output then the text", async () => {
    const r = result(
      await runBash({ command: "echo a; sleep 20", timeout: 300 }, deps()).foreground,
    )
    expect(r.content).toBe('a\n<tool_text.Bash.timed_out {"timeoutMs":300}>')
    expect(r.isError).toBe(true)
  })

  test("a clamped timeout gives the clamped fact", () => {
    const r = bashResult(
      {
        stdout: "",
        stderr: "",
        aborted: false,
        capped: false,
        timedOut: true,
        exitCode: null,
        timeoutMs: BASH_MAX_TIMEOUT_MS,
        clamped: true,
        capBytes: MAX_BASH_OUTPUT_BYTES,
      },
      TEXT,
    )
    expect(r.content).toBe('<tool_text.Bash.timed_out {"timeoutMs":600000,"clamped":true}>')
  })

  test("a failed spawn gives the Bash error text", async () => {
    const r = result(
      await runBash({ command: "true" }, deps({ cwd: cwdPort(join(ROOT, "gone")) })).foreground,
    )
    expect(r.isError).toBe(true)
    expect(r.content.startsWith("<tool_text.Bash.error ")).toBe(true)
  })
})

describe("promote", () => {
  test("mid-run: the process goes on past its old deadline, all output reaches the handle", async () => {
    const ac = new AbortController()
    const live: string[] = []
    const log: Uint8Array[] = []
    const run = runBash(
      { command: "for i in $(seq 1 20); do echo $i; sleep 0.05; done", timeout: 400 },
      deps({
        signal: ac.signal,
        onStdout: (s) => live.push(s),
        onOutput: (b) => log.push(b),
      }),
    )
    await Bun.sleep(200)
    const t0 = performance.now()
    expect(run.promote()).toBe(true)
    const fg = await run.foreground
    expect(performance.now() - t0).toBeLessThan(50)
    expect(fg).toEqual({ kind: "promoted" })
    expect(run.promote()).toBe(false)
    const liveAtPromote = live.join("")
    ac.abort() // An abort after promote does not touch the job.
    const outcome = await run.handle?.done
    expect(outcome?.end).toBe("exited")
    expect(outcome?.exitCode).toBe(0)
    expect(outcome?.promoted).toBe(true)
    const all = Buffer.concat(log).toString()
    expect(all).toBe(`${Array.from({ length: 20 }, (_, i) => i + 1).join("\n")}\n`)
    expect(outcome?.tail).toBe(all)
    // The live text sink stops at the promote.
    expect(live.join("")).toBe(liveAtPromote)
  })

  test("no promote after the result", async () => {
    const run = runBash({ command: "true" }, deps())
    await run.foreground
    expect(run.promote()).toBe(false)
  })

  test("a promoted job still stops on handle.stop", async () => {
    const run = runBash({ command: "sleep 32.5" }, deps())
    run.promote()
    run.handle?.stop("user")
    const o = await run.handle?.done
    expect(o?.end).toBe("stopped")
    expect(alive("sleep 32.5")).toBe(false)
  })
})

describe("leaks and cost", () => {
  test("no fd and no process leak after many calls", async () => {
    const fds = (): number => readdirSync("/dev/fd").length
    await runBash({ command: "true" }, deps()).foreground
    const before = fds()
    for (let i = 0; i < 30; i++) await runBash({ command: "echo $((1+1)) >&2" }, deps()).foreground
    const ac = new AbortController()
    const run = runBash({ command: "sleep 33.75" }, deps({ signal: ac.signal }))
    await Bun.sleep(50)
    ac.abort()
    await run.foreground
    await Bun.sleep(50)
    expect(fds()).toBeLessThanOrEqual(before + 2)
    expect(alive("sleep 33.75")).toBe(false)
  })

  test("a foreground `true` costs about the same as core Bash", async () => {
    const N = 40
    const core: number[] = []
    const plugin: number[] = []
    for (let i = 0; i < 5; i++) {
      await executeTool("Bash", { command: "true" }, {})
      await runBash({ command: "true" }, deps()).foreground
    }
    for (let i = 0; i < N; i++) {
      let t = performance.now()
      await executeTool("Bash", { command: "true" }, {})
      core.push(performance.now() - t)
      t = performance.now()
      await runBash({ command: "true" }, deps()).foreground
      plugin.push(performance.now() - t)
    }
    const p = (xs: number[], q: number): number => {
      const s = [...xs].sort((a, b) => a - b)
      return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? 0
    }
    const c50 = p(core, 0.5)
    const p50 = p(plugin, 0.5)
    console.log(
      `[ma-shell latency] true x${N}: core p50 ${c50.toFixed(2)} ms p95 ${p(core, 0.95).toFixed(2)} ms, ` +
        `plugin p50 ${p50.toFixed(2)} ms p95 ${p(plugin, 0.95).toFixed(2)} ms, delta p50 ${(p50 - c50).toFixed(2)} ms`,
    )
    // A generous bound: this is a smoke check, the real gate is the umbrella script.
    expect(p50 - c50).toBeLessThan(10)
  }, 30_000)
})
