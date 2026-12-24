/**
 * Unit tests for viewable screenshot attachments (`TUIResult.attachments`).
 *
 * Covers both `format: "path"` (reads saved PNG bytes) and `format: "base64"`
 * (decodes inline base64 while keeping text content compact), plus graceful
 * fallback when a mocked path is absent or the route fails.
 *
 * @module lib/screenshot-attachments.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { dispose, resetConsecutiveTimeouts, runWithDeps } from "../handlers/computer.ts"

import { screenshotImage } from "./render.ts"
import type { TUIContext } from "./types.ts"

/** A full PNG of 1 x 1 pixel. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_BASE64, "base64"))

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

describe("screenshotImage", () => {
  test("decodes base64 PNG payload into an image/png attachment", () => {
    const shot = { mode: "window", windowId: 42, title: "Safari", base64: PNG_BASE64 }
    const { image } = screenshotImage(shot, [])
    expect(image?.mimeType).toBe("image/png")
    expect(image?.label).toContain("window 42")
    expect(image?.bytes).toEqual(PNG_BYTES)
  })

  test("reads PNG bytes from disk when path is present", () => {
    const shotPath = join(dir, "shot.png")
    writeFileSync(shotPath, PNG_BYTES)
    const { image } = screenshotImage({ mode: "screen", display: 0, path: shotPath }, [dir])
    expect(image?.mimeType).toBe("image/png")
    expect(image?.label).toBe(shotPath)
    expect(image?.bytes).toEqual(PNG_BYTES)
  })

  test("gives a warning and no image when the file or the body is missing", () => {
    for (const body of [{ path: join(dir, "missing.png") }, null]) {
      const r = screenshotImage(body, [dir])
      expect(r.image).toBeUndefined()
      expect(r.warning).toContain("not attached")
    }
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
    mkdirSync(join(dir, "screenshots"))
    const shotPath = join(dir, "screenshots", "captured.png")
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
