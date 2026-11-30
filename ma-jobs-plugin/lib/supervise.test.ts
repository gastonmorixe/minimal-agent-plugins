import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, describe, expect, test } from "bun:test"

import { LogWriter, readJobLog } from "./log.ts"
import {
  groupAlive,
  killGroup,
  type ProcessJobSpec,
  type SpawnedChild,
  superviseJob,
} from "./supervise.ts"

const dir = mkdtempSync(join(tmpdir(), "ma-jobs-sup-"))
const groups: number[] = []
afterAll(() => {
  for (const g of groups) killGroup(g, "SIGKILL")
  rmSync(dir, { recursive: true, force: true })
})

function env(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) out[k] = v
  return out
}

function sh(cmd: string, over: Partial<ProcessJobSpec> = {}): ProcessJobSpec {
  return { kind: "process", argv: ["bash", "-c", cmd], cwd: dir, env: env(), ...over }
}

function run(cmd: string, over: Partial<ProcessJobSpec> = {}) {
  const h = superviseJob(sh(cmd, over))
  if (h.pid) groups.push(h.pid)
  return h
}

async function pgrep(pattern: string): Promise<string> {
  const p = Bun.spawn(["pgrep", "-f", pattern], { stdout: "pipe", stderr: "ignore" })
  const out = await new Response(p.stdout).text()
  await p.exited
  return out.trim()
}

describe("superviseJob process kind", () => {
  test("exit code and separate streams", async () => {
    const o = await run("echo out; echo err >&2; exit 3").done
    expect(o.end).toBe("exited")
    expect(o.exitCode).toBe(3)
    expect(o.stdout).toBe("out\n")
    expect(o.stderr).toBe("err\n")
    expect(o.signal).toBeNull()
  })

  test("output sink keeps arrival order of stdout and stderr", async () => {
    const order: string[] = []
    const h = superviseJob(sh("echo a; sleep 0.05; echo b >&2; sleep 0.05; echo c"), {
      output: (b, s) => order.push(`${s}:${new TextDecoder().decode(b).trim()}`),
    })
    const o = await h.done
    expect(order).toEqual(["stdout:a", "stderr:b", "stdout:c"])
    expect(o.tail).toBe("a\nb\nc\n")
  })

  test("streams chunks before the exit", async () => {
    const seen: number[] = []
    const t0 = Date.now()
    const h = superviseJob(sh("echo first; sleep 0.4; echo second"), {
      stdout: () => seen.push(Date.now() - t0),
    })
    await h.done
    expect(seen.length).toBe(2)
    expect(seen[0]).toBeLessThan(300)
  })

  test("a UTF-8 char split across chunks is not broken", async () => {
    // "é" is 0xC3 0xA9. Write the two bytes in two writes with a pause.
    const chunks: string[] = []
    const h = superviseJob(sh("printf '\\303'; sleep 0.1; printf '\\251\\n'"), {
      stdout: (t) => chunks.push(t),
    })
    const o = await h.done
    expect(o.stdout).toBe("é\n")
    expect(chunks.join("")).toBe("é\n")
    expect(chunks.join("")).not.toContain("\uFFFD")
  })

  test("combined cap kills the group", async () => {
    const t0 = Date.now()
    const o = await run("yes", { capBytes: 100_000 }).done
    expect(o.end).toBe("capped")
    expect(o.stdout.length).toBeLessThanOrEqual(100_000)
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  test("timeout kills with SIGTERM and gives partial output", async () => {
    const o = await run("echo started; sleep 30", { timeoutMs: 200 }).done
    expect(o.end).toBe("timedout")
    expect(o.timeoutMs).toBe(200)
    expect(o.stdout).toBe("started\n")
    expect(o.signal).toBe("SIGTERM")
  })

  test("a job that ignores SIGTERM gets SIGKILL after the grace", async () => {
    const h = run("trap '' TERM; echo ready; sleep 30 & wait; sleep 30")
    await Bun.sleep(150)
    const t0 = Date.now()
    h.stop("test")
    const o = await h.done
    expect(o.end).toBe("stopped")
    expect(o.reason).toBe("test")
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900)
    expect(Date.now() - t0).toBeLessThan(3500)
  })

  test("stop kills `sleep & wait` children and does not hang on pipes", async () => {
    const mark = `31.${Math.random().toString().slice(2, 8)}`
    const h = run(`sleep ${mark} & wait`)
    await Bun.sleep(150)
    const t0 = Date.now()
    h.stop("user")
    const o = await h.done
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(o.end).toBe("stopped")
    await Bun.sleep(100)
    expect(await pgrep(`sleep ${mark}`)).toBe("")
  })

  test("abort before promote stops with aborted, partial output kept", async () => {
    const ac = new AbortController()
    const h = run("echo part; sleep 30", { signal: ac.signal })
    setTimeout(() => ac.abort(), 150)
    const o = await h.done
    expect(o.end).toBe("aborted")
    expect(o.stdout).toBe("part\n")
  })

  test("a held pipe after the leader exit does not hang a stopped job", async () => {
    // The leader exits at once. A child keeps stdout open. No group drain.
    const mark = `32.${Math.random().toString().slice(2, 8)}`
    const h = run(`sleep ${mark} & echo bye`)
    await h.leaderExited
    h.stop("user")
    const t0 = Date.now()
    await h.done
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  test("drainGroupOnLeaderExit kills a `cmd &` child at leader exit", async () => {
    const mark = `33.${Math.random().toString().slice(2, 8)}`
    const o = await run(`sleep ${mark} & echo leader-done`, { drainGroupOnLeaderExit: true }).done
    expect(o.end).toBe("exited")
    expect(o.exitCode).toBe(0)
    expect(groupAlive(o.pid ?? 0)).toBe(false)
    expect(await pgrep(`sleep ${mark}`)).toBe("")
  })

  test("a failed spawn gives end failed with the errno", async () => {
    const h = superviseJob({ kind: "process", argv: ["/no/such/bin"], cwd: dir, env: env() })
    const o = await h.done
    expect(h.spawnFailed).toBe(true)
    expect(o.end).toBe("failed")
    expect(o.errno).toBe("ENOENT")
  })

  test("a spawn refused with EAGAIN gives the errno", async () => {
    const h = superviseJob(
      sh("true", {
        spawn: () => {
          throw Object.assign(new Error("Resource temporarily unavailable"), { code: "EAGAIN" })
        },
      }),
    )
    expect((await h.done).errno).toBe("EAGAIN")
  })

  test("promote keeps the process and its output, stops the old deadline", async () => {
    const path = join(dir, "promote.log")
    const log = new LogWriter({ path, timer: false })
    const ac = new AbortController()
    const h = superviseJob(
      sh("for i in 1 2 3 4 5 6 7 8; do echo $i; sleep 0.1; done", {
        timeoutMs: 300,
        capBytes: 4,
        signal: ac.signal,
      }),
      { output: (b) => log.write(b) },
    )
    if (h.pid) groups.push(h.pid)
    await Bun.sleep(120)
    h.promote()
    expect(h.promoted).toBe(true)
    ac.abort()
    const o = await h.done
    log.close()
    expect(o.end).toBe("exited")
    expect(o.exitCode).toBe(0)
    expect(o.promoted).toBe(true)
    expect(readJobLog(path)).toBe("1\n2\n3\n4\n5\n6\n7\n8\n")
  })

  test("setDeadline after promote applies the new deadline", async () => {
    const h = run("sleep 30")
    h.promote()
    h.setDeadline(150)
    const o = await h.done
    expect(o.end).toBe("timedout")
    expect(o.timeoutMs).toBe(150)
  })

  test("setDeadline extends a running deadline", async () => {
    const h = run("sleep 0.4; echo ok", { timeoutMs: 150 })
    h.setDeadline(2000)
    const o = await h.done
    expect(o.end).toBe("exited")
    expect(o.stdout).toBe("ok\n")
  })

  test("registerChild gets the pid and the release runs when the group is gone", async () => {
    const calls: string[] = []
    const h = superviseJob(
      sh("true", {
        registerChild: (pid) => {
          calls.push(`reg:${pid > 0}`)
          return () => calls.push("release")
        },
      }),
    )
    await h.done
    expect(calls).toEqual(["reg:true", "release"])
  })

  test("a fake child: the outcome uses the exit fields", async () => {
    const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() })
    const child: SpawnedChild = {
      pid: 2 ** 22 - 3,
      stdout: empty(),
      stderr: empty(),
      exited: Promise.resolve(7),
      exitCode: 7,
      signalCode: null,
      kill: () => undefined,
    }
    const o = await superviseJob(sh("x", { spawn: () => child })).done
    expect(o.exitCode).toBe(7)
    expect(o.end).toBe("exited")
  })
})

describe("superviseJob in-process kind", () => {
  test("resolves done with the value", async () => {
    const o = await superviseJob({ kind: "in-process", run: async () => 42 }).done
    expect(o.end).toBe("done")
    expect(o.value).toBe(42)
  })

  test("a rejection gives failed", async () => {
    const o = await superviseJob({
      kind: "in-process",
      run: () => Promise.reject(new Error("boom")),
    }).done
    expect(o.end).toBe("failed")
    expect(o.error).toBe("boom")
  })

  test("a sync throw gives failed", async () => {
    const o = await superviseJob({
      kind: "in-process",
      run: () => {
        throw new Error("sync")
      },
    }).done
    expect(o.end).toBe("failed")
  })

  test("the deadline aborts the signal and keeps a partial value", async () => {
    const o = await superviseJob({
      kind: "in-process",
      timeoutMs: 100,
      run: (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener("abort", () => resolve(`partial:${String(signal.reason)}`))
        }),
    }).done
    expect(o.end).toBe("timedout")
    expect(o.value).toBe("partial:timeout")
  })

  test("stop with a promise that ignores the signal ends after the grace", async () => {
    const h = superviseJob({ kind: "in-process", run: () => new Promise<void>(() => undefined) })
    const t0 = Date.now()
    h.stop("user")
    const o = await h.done
    expect(o.end).toBe("stopped")
    expect(o.reason).toBe("user")
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900)
  })

  test("promote: the outer abort and the old deadline do not stop it", async () => {
    const ac = new AbortController()
    const h = superviseJob({
      kind: "in-process",
      timeoutMs: 50,
      signal: ac.signal,
      run: (signal) =>
        new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => resolve("full"), 200)
          signal.addEventListener("abort", () => {
            clearTimeout(t)
            reject(new Error("aborted"))
          })
        }),
    })
    h.promote()
    ac.abort()
    const o = await h.done
    expect(o.end).toBe("done")
    expect(o.value).toBe("full")
    expect(o.promoted).toBe(true)
  })

  test("abort before promote gives aborted", async () => {
    const ac = new AbortController()
    const h = superviseJob({
      kind: "in-process",
      signal: ac.signal,
      run: (signal) =>
        new Promise<string>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("x"))),
        ),
    })
    ac.abort()
    expect((await h.done).end).toBe("aborted")
  })
})
