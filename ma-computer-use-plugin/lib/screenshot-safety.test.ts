/**
 * Tests of the screenshot image checks (H-08): the size, the file type, the
 * PNG data, the limit of images in a `batch`, and the `base64` redaction. An
 * image that the tool cannot give always leaves a warning in the text.
 *
 * @module lib/screenshot-safety.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { type HandlerDeps, runWithDeps } from "../handlers/computer.ts"

import { renderContent } from "./render.ts"
import type { TUIContext, TUIResult } from "./types.ts"

type Body = Record<string, unknown>
type ToolResult = Extract<TUIResult, { kind: "tool_result" }>

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const PNG = new Uint8Array(Buffer.from(PNG_BASE64, "base64"))
const MAX_BYTES = 32 * 1024 * 1024

let root = ""
/** The default screenshot folder. */
let dir = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cu-shot-safety-"))
  dir = join(root, "screenshots")
  mkdirSync(dir)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function run(
  input: Body,
  shot: (n: number) => Body,
  more: Partial<HandlerDeps> = {},
): Promise<ToolResult> {
  let n = 0
  const r = await runWithDeps(
    {
      trigger: { type: "tool", name: "Computer", input },
      packageDir: "/pkg",
      cwd: "/work",
    } as unknown as TUIContext,
    {
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
      lease: false,
      env: { CUD_DIR: root },
      socketFetch: async () => ({ status: 200, body: shot(n++) }),
      ...more,
    },
  )
  if (r.kind !== "tool_result") throw new Error(`unexpected kind ${r.kind}`)
  return r
}

/** Take one screenshot alone and one in a batch. Both must give a warning and no image. */
async function expectWarning(shot: Body, text: string): Promise<void> {
  const alone = await run({ action: "screenshot" }, () => shot)
  expect(alone.is_error).toBe(false)
  expect(alone.attachments ?? []).toHaveLength(0)
  expect(String((JSON.parse(alone.content) as Body).imageWarning)).toContain(text)

  const inBatch = await run({ action: "batch", sequence: [{ action: "screenshot" }] }, () => shot)
  expect(inBatch.attachments ?? []).toHaveLength(0)
  const { results } = JSON.parse(inBatch.content) as { results: Body[] }
  expect(String(results[0]?.imageWarning)).toContain(text)
}

describe("H-08: a screenshot that cannot be an image gives a warning", () => {
  test("a missing file", async () => {
    await expectWarning({ path: join(dir, "missing.png") }, "ENOENT")
  })
  test("a path that is not a file", async () => {
    mkdirSync(join(dir, "folder.png"))
    await expectWarning({ path: join(dir, "folder.png") }, "not a file")
  })
  test("a file over the size limit", async () => {
    const path = join(dir, "big.png")
    writeFileSync(path, PNG)
    truncateSync(path, MAX_BYTES + 1)
    await expectWarning({ path }, "32 MiB")
  })
  test("data with no PNG signature, and a PNG with no end", async () => {
    const text = join(dir, "text.png")
    writeFileSync(text, "a secret text file, not an image")
    await expectWarning({ path: text }, "not a PNG")
    const cut = join(dir, "cut.png")
    writeFileSync(cut, PNG.subarray(0, PNG.length - 4))
    await expectWarning({ path: cut }, "not complete")
  })
  test("bad base64 data and base64 data over the size limit", async () => {
    await expectWarning({ base64: Buffer.from("not an image").toString("base64") }, "not a PNG")
    await expectWarning({ base64: "A".repeat(Math.ceil(MAX_BYTES / 3) * 4 + 4) }, "32 MiB")
  })
  test("a result with no path and no base64", async () => {
    await expectWarning({ width: 1 }, "no image")
  })
})

describe("H-08: image data", () => {
  test("the bytes of the reader go out with no copy", async () => {
    const path = join(dir, "x.png")
    writeFileSync(path, PNG)
    const r = await run({ action: "screenshot" }, () => ({ path }), { readFile: () => PNG })
    const image = r.attachments?.[0]
    expect(image && "bytes" in image && image.bytes === PNG).toBe(true)
    expect(r.content).not.toContain("imageWarning")
  })

  test("a batch gives the last 3 images and names the steps with no image", async () => {
    const shot = { action: "screenshot" }
    const r = await run({ action: "batch", sequence: [shot, shot, shot, shot, shot] }, (n) => ({
      path: `/shot-${n}.png`,
      base64: PNG_BASE64,
      mode: "window",
      windowId: n,
    }))
    expect(r.attachments?.map((a) => a.label)).toEqual(["window 2", "window 3", "window 4"])
    const { results } = JSON.parse(r.content) as { results: Body[] }
    expect(results.map((s) => typeof s.imageWarning === "string")).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
    expect(r.content).not.toContain(PNG_BASE64)
    expect(r.content).toContain(`<${PNG_BASE64.length} base64 chars omitted>`)
  })

  test("the redaction covers each depth, also arrays", () => {
    const secret = "QUJD".repeat(20)
    const body = { base64: secret, a: [{ b: { base64: secret } }], last: { base64: secret } }
    const text = renderContent(body)
    expect(text).not.toContain(secret)
    expect(text.match(/<80 base64 chars omitted>/g)).toHaveLength(3)
    expect(body.last.base64).toBe(secret)
  })
})
