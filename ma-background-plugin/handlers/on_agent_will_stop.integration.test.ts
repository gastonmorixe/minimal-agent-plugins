/**
 * The end of a session stops its jobs at once, with a real runner. The process
 * can live longer than the session, for example to save a login.
 *
 * @module handlers/on_agent_will_stop.integration.test
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "bun:test"

import { loadBgConfig } from "../lib/config.ts"
import { readSidecarFile, serviceDepsFromCtx } from "../lib/handler-deps.ts"
import { getRegistry } from "../lib/registry.ts"
import { startJob } from "../lib/service.ts"
import manifest from "../manifest.json" with { type: "json" }

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bg-will-stop-"))
})
afterEach(() => {
  getRegistry().stopAll("SIGTERM")
  rmSync(home, { recursive: true, force: true })
})

async function until(ok: () => boolean, limitMs: number): Promise<boolean> {
  const end = Date.now() + limitMs
  while (!ok() && Date.now() < end) await Bun.sleep(25)
  return ok()
}

/** Run each `agent.willStop` hook that the manifest names. */
async function endSession(): Promise<void> {
  const hooks: { channel: string; handler: { path: string } }[] = manifest.headless.hooks
  for (const h of hooks.filter((x) => x.channel === "agent.willStop")) {
    const mod = (await import(join(import.meta.dir, "..", h.handler.path))) as {
      default: () => void
    }
    mod.default()
  }
}

test("a job writes nothing more after the end of the session", async () => {
  const env = { PATH: process.env.PATH ?? "", HOME: home, MINIMAL_AGENT_HOME: home }
  const deps = serviceDepsFromCtx(
    {
      packageDir: join(import.meta.dir, ".."),
      cwd: home,
      env,
      agent: { sessionId: "s-will-stop", pid: process.pid, model: "m", version: "0" },
    },
    loadBgConfig(env as unknown as NodeJS.ProcessEnv),
  )
  if (!deps) throw new Error("no deps")
  const out = join(home, "out.txt")
  const command = `while :; do echo line >> "${out}"; sleep 0.05; done`
  const job = startJob({ command, cwd: home, timeoutMs: 60_000 }, deps)
  if (!job.ok) throw new Error(job.error)
  const phase = (): string | undefined => readSidecarFile(job.value.statusPath)?.phase
  expect(await until(() => phase() === "running" && existsSync(out), 10_000)).toBe(true)

  await endSession()
  await until(() => phase() === "stopped", 3_000)
  expect(phase()).toBe("stopped")
  // The same reason as at the exit of the process.
  expect(readSidecarFile(job.value.statusPath)?.reason).toBe("harness exited (stdin closed)")
  const size = readFileSync(out).length
  await Bun.sleep(300)
  expect(readFileSync(out).length).toBe(size)
}, 20_000)
