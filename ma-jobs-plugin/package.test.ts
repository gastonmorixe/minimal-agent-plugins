/**
 * Package-level checks: the exports resolve by package name, the manifest
 * parses with the core loader rules and stays disabled, the four job tools
 * are declared, and the in-process adapter settles a job from a promise.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import * as lib from "ma-jobs-plugin"
import { superviseJob } from "ma-jobs-plugin/supervise"

import { parseManifest } from "../node_modules/@minimal-agent/core/src/plugins/manifest.ts"

import pkg from "./package.json" with { type: "json" }

type ParsedManifest = ReturnType<typeof parseManifest>
type ToolBlock = Extract<
  NonNullable<ParsedManifest["tools"]>[number]["trigger"],
  { type: "tool" }
>["tool"]

/** The `trigger.tool` blocks of a parsed manifest. */
function toolBlocks(m: ParsedManifest): ToolBlock[] {
  return (m.tools ?? []).flatMap((t) => (t.trigger.type === "tool" ? [t.trigger.tool] : []))
}

describe("package", () => {
  test("superviseJob and the library resolve through the package exports", () => {
    expect(typeof superviseJob).toBe("function")
    expect(lib.superviseJob).toBe(superviseJob)
    expect(typeof lib.JobStore).toBe("function")
    expect(typeof lib.LogWriter).toBe("function")
    expect(pkg.exports["./supervise"]).toBe("./lib/supervise.ts")
  })

  test("manifest: id ma-jobs, disabled, no hooks, runner script, four job tools", () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "manifest.json"), "utf8"))
    const m = parseManifest(raw, join(import.meta.dir, "manifest.json"))
    expect(m.id).toBe("ma-jobs")
    expect(m.enabled).toBe(false)
    expect(raw.headless.hooks).toBeUndefined()
    expect(raw.hooks).toBeUndefined()
    expect(raw.scripts).toEqual({ runner: "./bin/runner.ts" })
    expect(toolBlocks(m).map((t) => t.name)).toEqual([
      "JobStatus",
      "JobOutput",
      "JobStop",
      "JobWait",
    ])
  })
})

describe("manifest: background port", () => {
  test("headless.backgroundPort names the provider factory, and the module exports it", async () => {
    const path = join(import.meta.dir, "manifest.json")
    const m = parseManifest(JSON.parse(readFileSync(path, "utf8")), path)
    expect(m.backgroundPort).toEqual({
      type: "module",
      path: "./lib/provider.ts",
      export: "default",
    })
    expect(m.enabled).toBe(false)
    const mod = (await import("./lib/provider.ts")) as Record<string, unknown>
    expect(typeof mod.default).toBe("function")
  })
})

describe("manifest: job tools", () => {
  const path = join(import.meta.dir, "manifest.json")
  const m = parseManifest(JSON.parse(readFileSync(path, "utf8")), path)
  const byName = new Map(toolBlocks(m).map((t) => [t.name, t]))

  test("each tool keeps its wire name, is not interactive and has a handler file", () => {
    for (const t of m.tools ?? []) {
      expect(t.interactive).toBe(false)
      expect(t.trigger.type === "tool" && t.trigger.tool.explicitName).toBe(true)
      expect(t.handler.type).toBe("module")
      const file = (t.handler as { path: string }).path
      expect(existsSync(join(import.meta.dir, file)), file).toBe(true)
    }
  })

  test("the old Background names are aliases of the new tools", () => {
    expect(byName.get("JobStatus")?.aliases).toEqual(["BackgroundStatus"])
    expect(byName.get("JobOutput")?.aliases).toEqual(["BackgroundLogs"])
    expect(byName.get("JobStop")?.aliases).toEqual(["BackgroundStop"])
    expect(byName.get("JobWait")?.aliases).toBeUndefined()
  })

  test("input schemas: closed objects, the required ids, the old log params", () => {
    const schema = (n: string) => {
      return (byName.get(n)?.input_schema ?? {}) as {
        properties: Record<string, { type: string }>
        required?: string[]
        additionalProperties?: boolean
      }
    }
    for (const n of byName.keys()) expect(schema(n).additionalProperties).toBe(false)
    expect(schema("JobStatus").required ?? []).toEqual([])
    expect(Object.keys(schema("JobStatus").properties)).toEqual(["id", "limit"])
    expect(schema("JobOutput").required).toEqual(["id"])
    expect(Object.keys(schema("JobOutput").properties)).toEqual([
      "id",
      "tail",
      "head",
      "offset",
      "limit",
      "grep",
      "since",
      "raw",
      "result",
    ])
    expect(schema("JobStop").required).toEqual(["id"])
    expect(Object.keys(schema("JobStop").properties)).toEqual(["id", "reason"])
    expect(schema("JobWait").required).toEqual(["id"])
    expect(schema("JobWait").properties.timeoutMs?.type).toBe("number")
  })

  test("only JobWait is promotable", () => {
    const promotable = toolBlocks(m)
      .filter((t) => t.background?.promotable)
      .map((t) => t.name)
    expect(promotable).toEqual(["JobWait"])
  })

  test("the two sideband kinds of the tools are declared", () => {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { sideband: { kind: string }[] }
    expect(raw.sideband.map((k) => k.kind)).toEqual(["jobs", "job-clip"])
    expect(m.sideband?.map((k) => k.kind)).toEqual(["jobs", "job-clip"])
  })

  test("the tool handlers resolve and give a function", async () => {
    for (const file of ["job_status", "job_output", "job_stop", "job_wait"]) {
      const mod = (await import(`./handlers/${file}.ts`)) as { default: unknown }
      expect(typeof mod.default).toBe("function")
    }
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

  test("limits: read bytes and attachment bytes have a default, a floor and a ceiling", () => {
    expect(lib.resolveReadBytes()).toBe(64_000)
    expect(lib.resolveReadBytes(10)).toBe(1_024)
    expect(lib.resolveReadBytes(1e9)).toBe(1_048_576)
    expect(lib.resolveReadBytes(Number.NaN)).toBe(64_000)
    expect(lib.resolveAttachmentBytes()).toBe(2_048)
    expect(lib.resolveAttachmentBytes(1)).toBe(512)
    expect(lib.resolveAttachmentBytes(1e9)).toBe(16_384)
  })
})
