/**
 * Unit tests for viewable screenshot attachments (`TUIResult.attachments`).
 *
 * Covers both `format: "path"` (reads saved PNG bytes) and `format: "base64"`
 * (decodes inline base64 while keeping text content compact), plus graceful
 * fallback when a mocked path is absent or the route fails.
 *
 * @module lib/screenshot-attachments.test
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { dispose, resetConsecutiveTimeouts, runWithDeps } from "../handlers/computer.ts"

import { screenshotAttachments } from "./render.ts"
import type { TUIContext } from "./types.ts"

/** Minimal valid PNG signature + IHDR bytes for attachment tests. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64")

let dir = ""
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-shot-attach-"))
  dispose()
  resetConsecutiveTimeouts()
})
afterEach(() => {
  dispose()
  resetConsecutiveTimeouts()
  rmSync(dir, { recursive: true, force: true })
})

function makeCtx(input: Record<string, unknown>): TUIContext {
  return {
    trigger: { type: "tool", name: "Computer", input },
    packageDir: "/pkg",
    cwd: "/work",
    env: {},
    abort: new AbortController().signal,
  } as unknown as TUIContext
}

describe("screenshotAttachments", () => {
  test("decodes base64 PNG payload into an image/png attachment", () => {
    const out = screenshotAttachments({
      mode: "window",
      windowId: 42,
      title: "Safari",
      base64: PNG_BASE64,
      width: 100,
      height: 80,
    })
    expect(out).toHaveLength(1)
    expect(out[0]?.mimeType).toBe("image/png")
    expect(out[0]?.label).toContain("window 42")
    expect(out[0]?.bytes).toEqual(PNG_BYTES)
  })

  test("reads PNG bytes from disk when path is present", () => {
    const shotPath = join(dir, "shot.png")
    writeFileSync(shotPath, PNG_BYTES)
    const out = screenshotAttachments({ mode: "screen", display: 0, path: shotPath })
    expect(out).toHaveLength(1)
    expect(out[0]?.mimeType).toBe("image/png")
    expect(out[0]?.label).toBe(shotPath)
    expect(out[0]?.bytes).toEqual(PNG_BYTES)
  })

  test("returns empty array when file does not exist or body has an error", () => {
    expect(screenshotAttachments({ path: join(dir, "missing.png") })).toEqual([])
    expect(screenshotAttachments({ error: "capture failed", base64: PNG_BASE64 })).toEqual([])
    expect(screenshotAttachments(null)).toEqual([])
  })
})

describe("runWithDeps screenshot attachments", () => {
  const baseDeps = () => ({
    extract: () => ({ ok: true as const, path: "/bin/ComputerUseHelper" }),
    ensure: async () => ({ ok: true as const, spawned: false }),
    lease: false as const,
    env: { CUD_DIR: dir },
  })

  test("attaches PNG bytes on format:path screenshot", async () => {
    const shotPath = join(dir, "captured.png")
    writeFileSync(shotPath, PNG_BYTES)
    const res = await runWithDeps(makeCtx({ action: "screenshot", mode: "screen" }), {
      ...baseDeps(),
      socketFetch: async () => ({
        status: 200,
        body: { mode: "screen", display: 0, path: shotPath, width: 100, height: 80, scale: 2 },
      }),
    })
    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBe(false)
    expect(res.attachments).toHaveLength(1)
    expect(res.attachments?.[0]?.mimeType).toBe("image/png")
    expect("bytes" in (res.attachments?.[0] ?? {})).toBe(true)
    if (res.attachments?.[0] && "bytes" in res.attachments[0]) {
      expect(res.attachments[0].bytes).toEqual(PNG_BYTES)
    }
    expect(res.content).toContain(shotPath)
  })

  test("attaches decoded PNG bytes on format:base64 while omitting raw base64 from text", async () => {
    const res = await runWithDeps(
      makeCtx({ action: "screenshot", mode: "screen", format: "base64" }),
      {
        ...baseDeps(),
        socketFetch: async () => ({
          status: 200,
          body: { mode: "screen", display: 0, base64: PNG_BASE64, width: 100, height: 80 },
        }),
      },
    )
    expect(res.kind).toBe("tool_result")
    if (res.kind !== "tool_result") return
    expect(res.is_error).toBe(false)
    expect(res.attachments).toHaveLength(1)
    if (res.attachments?.[0] && "bytes" in res.attachments[0]) {
      expect(res.attachments[0].bytes).toEqual(PNG_BYTES)
    }
    expect(res.content).toContain("base64 chars omitted")
    expect(res.content).not.toContain(PNG_BASE64)
  })

  test("does not attach on error responses or non-screenshot routes", async () => {
    const errRes = await runWithDeps(makeCtx({ action: "screenshot" }), {
      ...baseDeps(),
      socketFetch: async () => ({ status: 500, body: { error: "failed", base64: PNG_BASE64 } }),
    })
    expect(errRes.kind).toBe("tool_result")
    if (errRes.kind === "tool_result") {
      expect(errRes.is_error).toBe(true)
      expect(errRes.attachments).toBeUndefined()
    }

    const pingRes = await runWithDeps(makeCtx({ action: "ping" }), {
      ...baseDeps(),
      socketFetch: async () => ({ status: 200, body: { ok: true, base64: PNG_BASE64 } }),
    })
    expect(pingRes.kind).toBe("tool_result")
    if (pingRes.kind === "tool_result") {
      expect(pingRes.attachments).toBeUndefined()
    }
  })
})
