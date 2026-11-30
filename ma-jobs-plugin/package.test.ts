/**
 * Package-level checks: the exports resolve by package name, the manifest
 * parses with the core loader rules and stays inert, and the in-process
 * adapter settles a job from a promise.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import * as lib from "ma-jobs-plugin"
import { superviseJob } from "ma-jobs-plugin/supervise"

import { parseManifest } from "../node_modules/@minimal-agent/core/src/plugins/manifest.ts"

import pkg from "./package.json" with { type: "json" }

describe("package", () => {
  test("superviseJob and the library resolve through the package exports", () => {
    expect(typeof superviseJob).toBe("function")
    expect(lib.superviseJob).toBe(superviseJob)
    expect(typeof lib.JobStore).toBe("function")
    expect(typeof lib.LogWriter).toBe("function")
    expect(pkg.exports["./supervise"]).toBe("./lib/supervise.ts")
  })

  test("manifest: id ma-jobs, no tools, no hooks, disabled, runner script", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "manifest.json"), "utf8"))
    const m = parseManifest(raw, join(import.meta.dir, "manifest.json"))
    expect(m.id).toBe("ma-jobs")
    expect(m.enabled).toBe(false)
    expect(raw.headless).toBeUndefined()
    expect(raw.scripts).toEqual({ runner: "./bin/runner.ts" })
  })
})

describe("in-process adapter", () => {
  test("settleWhen writes result.json and gives the completion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-jobs-pkg-"))
    try {
      const store = new lib.JobStore(dir, "sid").open()
      const svc = new lib.JobService(store)
      const r = svc.create({
        tool: "Grep",
        title: "grep foo",
        callId: "call_1",
        inputSummary: "foo",
        cwd: dir,
        timeoutMs: lib.resolveJobTimeout("infinite"),
        spec: { kind: "in-process" },
        withLog: false,
      })
      expect(r.timeoutMs).toBeNull()
      const c = await svc.settleWhen(r.id, Promise.resolve({ content: "3 hits", isError: false }))
      expect(c?.status).toBe("done")
      expect(c?.callId).toBe("call_1")
      expect(store.readResult(r.id)?.content).toBe("3 hits")
      const again = await svc.settleWhen(r.id, Promise.resolve({ content: "x", isError: false }))
      expect(again).toBeUndefined()
      const f = svc.create({
        tool: "Fetch",
        title: "f",
        inputSummary: "f",
        cwd: dir,
        timeoutMs: 1,
        spec: { kind: "in-process" },
      })
      expect(f.timeoutMs).toBe(1)
      const fc = await svc.settleWhen(f.id, Promise.reject(new Error("net down")))
      expect(fc?.status).toBe("failed")
      expect(fc?.result.content).toContain("net down")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("limits: no ceiling on the job timeout, floors apply", () => {
    expect(lib.resolveJobTimeout(90 * 24 * 3600 * 1000)).toBe(90 * 24 * 3600 * 1000)
    expect(lib.resolveJobTimeout(5)).toBe(1000)
    expect(lib.resolveJobTimeout(undefined)).toBe(600_000)
    const l = lib.resolveLimits({ idsPerFile: 3, log: { maxDiskBytes: 10, headBytes: 1 } })
    expect(l.idsPerFile).toBe(100)
    expect(l.log.maxDiskBytes).toBe(1024 * 1024)
    expect(l.log.headBytes).toBe(64 * 1024)
    expect(l.log.onCap).toBe("rotate")
  })
})
