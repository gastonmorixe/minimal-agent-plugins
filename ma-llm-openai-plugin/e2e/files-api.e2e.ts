/**
 * LIVE e2e for the OpenAI Files API path against the real API: the client
 * (`files-api.ts`), the upload and cache (`media-upload.ts`), and the adapter
 * with its inline retry after missing files (`adapter.ts`). Cases 1 to 5 upload
 * each item (threshold 0). Case 6 uses the default upload rule.
 *
 * NOT RUN BY DEFAULT. The `.e2e.ts` suffix keeps it out of a plain `bun test`.
 * To run it, from minimal-agent-plugins and with `OPENAI_API_KEY` set:
 *
 * ```sh
 * MA_E2E_LIVE=1 bun test ./ma-llm-openai-plugin/e2e/files-api.e2e.ts --timeout 120000
 * ```
 *
 * The `./` prefix is required: without it bun treats the name as a filter. Add
 * `-t "default rule"` to run only case 6.
 *
 * Case 7 uses a ChatGPT login and no API key. It runs only when
 * `MA_E2E_CHATGPT_STORE` is the path of a login store. Use `-t "ChatGPT login"`.
 *
 * SAFETY
 * - The key comes from the environment and is never printed.
 * - Case 7 reads the login store one time. It writes no store, refreshes no token
 *   and prints no secret. It sends 2 model requests and uploads 2 small images.
 *   These 2 files stay on the account, because the backend has no delete call.
 * - A spy records each file that this suite uploads. `afterAll` deletes only
 *   those files and makes sure that each one is gone.
 * - Cost: 6 or 7 model requests for cases 1 to 5, and 3 for case 6. The spy
 *   refuses a request after number 8 in each of these two parts.
 *
 * @module llm-openai/e2e/files-api.e2e
 */

import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { crc32, deflateSync } from "node:zlib"

import { afterAll, describe, expect, it } from "bun:test"

import { createDefaultNetworkClient } from "@minimal-agent/core/host/network"
import type { CanonicalBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type {
  NetworkClient,
  NetworkRequestInput,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import { bootstrapOpenAI, openaiAdapter } from "../adapter.ts"
import { readOpenAIOAuthAuth } from "../auth.ts"
import {
  buildFilesHeaders,
  deleteOpenAIFile,
  type FilesApiAuth,
  uploadOpenAIFile,
} from "../files-api.ts"
import type { CanonicalRequest } from "../lib/canonical-request.ts"
import { makeTestRegistry } from "../lib/test-registry.ts"
import {
  OPENAI_CHATGPT_UPLOADS_ENV,
  OPENAI_UPLOAD_EXPIRES_IN_SECONDS,
  OPENAI_UPLOAD_MIN_ITEM_BYTES,
  OPENAI_UPLOAD_MIN_TOTAL_BYTES,
  OPENAI_UPLOAD_THRESHOLD_ENV,
} from "../media-upload.ts"
import { OPENAI_WEBSOCKET_ENV } from "../responses/ws-session.ts"
import { CHATGPT_FILES_URL, FILES_URL, RESPONSES_URL } from "../wire-constants.ts"

const KEY = process.env.OPENAI_API_KEY ?? ""
const LIVE = process.env.MA_E2E_LIVE === "1" && KEY !== ""
const MODEL_ID = process.env.MA_E2E_MODEL ?? "gpt-5.4-nano"
const MAX_MODEL_REQUESTS = 8
if (!LIVE) console.log("[files-api.e2e] skip: set MA_E2E_LIVE=1 and OPENAI_API_KEY")
// Upload each item, also when the default threshold is higher.
else process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "0"

// ---------------------------------------------------------------------------
// Fixtures, made in memory
// ---------------------------------------------------------------------------

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, "ascii"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

type Rgb = [number, number, number]

/** A square RGB PNG from its rows. Each row starts with the filter byte 0. */
function pngOf(rows: Buffer[]): Buffer {
  const size = rows.length
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", new Uint8Array(0)),
  ])
}

/** A square RGB PNG with one color. */
function makePng(rgb: Rgb, size = 128): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3, Buffer.from(rgb))])
  return pngOf(Array.from({ length: size }, () => row))
}

/**
 * A square RGB PNG of random pixels with a solid square in the center. Random
 * pixels do not compress, so few pixels (and few image tokens) give many bytes.
 */
function makeNoisePng(rgb: Rgb, size: number): Buffer {
  const from = Math.floor(size * 0.3)
  const to = size - from
  const solid = Buffer.alloc((to - from) * 3, Buffer.from(rgb))
  return pngOf(
    Array.from({ length: size }, (_, y) => {
      const row = Buffer.concat([Buffer.from([0]), randomBytes(size * 3)])
      if (y >= from && y < to) solid.copy(row, 1 + from * 3)
      return row
    }),
  )
}

/** A valid PDF with one page and one line of ASCII text. */
function makePdf(text: string): Buffer {
  const content = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      "/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let out = "%PDF-1.4\n"
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  objs.forEach((obj, i) => {
    xref += `${String(out.length).padStart(10, "0")} 00000 n \n`
    out += `${i + 1} 0 obj\n${obj}\nendobj\n`
  })
  const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\n`
  return Buffer.from(`${out}${xref}${trailer}startxref\n${out.length}\n%%EOF\n`, "ascii")
}

// ---------------------------------------------------------------------------
// Spy network client
// ---------------------------------------------------------------------------

interface ModelCall {
  status: number
  /** The image and file parts of the request, in wire order. */
  media: Record<string, unknown>[]
  bodyBytes: number
  /** `performance.now()` when the adapter sent the request. */
  sentAt: number
  /** Error body of a non-2xx answer, with no key. */
  error?: string
}

const uploadedIds = new Set<string>()
const deletedIds = new Set<string>()
const uploads: { status: number; lifetime?: number }[] = []
const modelCalls: ModelCall[] = []
/** The number of model calls before the current part of the suite. */
let partStart = 0
/** Start and first event of the last turn, from `performance.now()`. */
const lastTurn = { startedAt: 0, firstEventAt: 0 }

/** Wrap a response whose body was already read as text. */
function replay(res: NetworkResponse, text: string): NetworkResponse {
  return {
    status: res.status,
    headers: res.headers,
    transport: res.transport,
    ok: res.ok,
    body: new Response(text).body!,
    text: async () => text,
    json: async <T>() => JSON.parse(text) as T,
  }
}

function makeSpyClient(): NetworkClient {
  const real = createDefaultNetworkClient() as unknown as NetworkClient
  return {
    async request(input: NetworkRequestInput): Promise<NetworkResponse> {
      if (input.url === RESPONSES_URL) {
        if (modelCalls.length - partStart >= MAX_MODEL_REQUESTS) {
          throw new Error("model request limit reached")
        }
        const raw = input.body as string
        const items = JSON.parse(raw).input as { content?: { type: string }[] }[]
        const media = items
          .flatMap((i) => i.content ?? [])
          .filter((p) => p.type === "input_image" || p.type === "input_file")
        const call: ModelCall = {
          status: 0,
          media,
          bodyBytes: Buffer.byteLength(raw),
          sentAt: performance.now(),
        }
        modelCalls.push(call)
        const res = await real.request(input)
        call.status = res.status
        if (res.ok) return res
        const text = await res.text()
        call.error = text.replace(/\bsk-[\w*.-]+/g, "[redacted]").slice(0, 300)
        return replay(res, text)
      }
      const res = await real.request(input)
      if (input.method !== "POST" || input.url !== FILES_URL) return res
      const text = await res.text()
      const file = (res.ok ? JSON.parse(text) : {}) as {
        id?: string
        created_at?: number
        expires_at?: number
      }
      if (file.id) uploadedIds.add(file.id)
      uploads.push({
        status: res.status,
        ...(file.expires_at && file.created_at && { lifetime: file.expires_at - file.created_at }),
      })
      return replay(res, text)
    },
  }
}

const client = makeSpyClient()
const auth: FilesApiAuth = { kind: "api-key", key: KEY }
const deps = { auth, networkClient: client }
const reg = makeTestRegistry()
bootstrapOpenAI(reg as unknown as Parameters<typeof bootstrapOpenAI>[0])

async function runOnce(label: string, messages: CanonicalRequest["messages"]): Promise<string> {
  const req: CanonicalRequest = {
    modelId: MODEL_ID,
    messages,
    generation: { maxOutputTokens: 200 },
    effort: "none",
  }
  let text = ""
  const ctx = { auth, sessionId: `e2e-files-${process.pid}`, networkClient: client }
  lastTurn.startedAt = performance.now()
  lastTurn.firstEventAt = 0
  for await (const ev of openaiAdapter.run(req, reg.resolveModel(MODEL_ID), ctx)) {
    lastTurn.firstEventAt ||= performance.now()
    if (ev.type === "text_delta") text += ev.text
  }
  console.log(`[files-api.e2e] ${label}: answer=${JSON.stringify(text.trim())}`)
  return text
}

const ask = (block: CanonicalBlock, text: string): CanonicalRequest["messages"] => [
  { role: "user", content: [block, { type: "text", text }] },
]

async function statusOfFile(id: string): Promise<number> {
  const res = await client.request({
    label: "openai.files.get",
    method: "GET",
    url: `${FILES_URL}/${id}`,
    headers: buildFilesHeaders(auth),
  })
  await res.text()
  return res.status
}

async function remove(id: string): Promise<void> {
  await deleteOpenAIFile(id, deps)
  deletedIds.add(id)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe.skipIf(!LIVE)("OpenAI Files API live e2e", () => {
  const T = { timeout: 120_000 }
  const imageOf = (rgb: Rgb): CanonicalBlock => ({
    type: "image",
    source: { kind: "base64", mediaType: "image/png", data: makePng(rgb).toString("base64") },
  })
  const red = imageOf([220, 20, 20])
  const blue = imageOf([20, 40, 220])
  const COLOR = "What is the main color of this image? Answer in one word."

  afterAll(async () => {
    for (const id of uploadedIds) {
      if (!deletedIds.has(id)) {
        await remove(id).catch((e: unknown) =>
          console.log(`[files-api.e2e] cleanup of ${id} failed: ${(e as Error).message}`),
        )
      }
    }
    const left: string[] = []
    for (const id of uploadedIds) if ((await statusOfFile(id)) !== 404) left.push(id)
    const calls = modelCalls.map((c) => ({
      status: c.status,
      kind: c.media.map((m) => (m.file_id ? "file_id" : "inline")).join(","),
      bodyBytes: c.bodyBytes,
      error: c.error,
    }))
    console.log(
      `[files-api.e2e] SUMMARY ${JSON.stringify({
        uploaded: uploadedIds.size,
        deleted: deletedIds.size,
        left,
        uploads,
        calls,
      })}`,
    )
    expect(left).toEqual([])
  })

  it("1. client: upload a small PDF, delete it, then it is gone", T, async () => {
    const meta = await uploadOpenAIFile(
      {
        bytes: makePdf("hello e2e"),
        filename: "ma-e2e-small.pdf",
        mimeType: "application/pdf",
        expiresInSeconds: 3600,
      },
      deps,
    )
    expect(meta.id).toMatch(/^file-/)
    expect(uploads.at(-1)?.lifetime).toBe(3600)
    await remove(meta.id)
    expect(await statusOfFile(meta.id)).toBe(404)
  })

  it("2. adapter: an image goes up one time and serves two turns", T, async () => {
    const before = uploads.length
    const first = await runOnce("image, turn 1", ask(red, COLOR))
    expect(first).toMatch(/red/i)
    const second = await runOnce("image, turn 2", [
      ...ask(red, COLOR),
      { role: "assistant", content: [{ type: "text", text: first }] },
      { role: "user", content: [{ type: "text", text: "Say the color again, in one word." }] },
    ])
    expect(second).toMatch(/red/i)
    expect(uploads.length - before).toBe(1)
    expect(uploads.at(-1)?.lifetime).toBe(OPENAI_UPLOAD_EXPIRES_IN_SECONDS)
    const [a, b] = modelCalls.slice(-2)
    expect(uploadedIds.has(a!.media[0]!.file_id as string)).toBe(true)
    expect(b!.media).toEqual(a!.media)
  })

  it("3. adapter: a PDF is sent as input_file.file_id", T, async () => {
    const pdf: CanonicalBlock = {
      type: "file",
      source: {
        kind: "base64",
        mediaType: "application/pdf",
        data: makePdf("The secret word is BANANA.").toString("base64"),
      },
    }
    const text = await runOnce(
      "pdf",
      ask(pdf, "What is the secret word in the document? Answer in one word."),
    )
    expect(text).toMatch(/banana/i)
    expect(modelCalls.at(-1)!.media[0]).toMatchObject({ type: "input_file" })
    expect(uploadedIds.has(modelCalls.at(-1)!.media[0]!.file_id as string)).toBe(true)
  })

  it("4. adapter: a tool image is sent as input_image.file_id", T, async () => {
    const text = await runOnce("tool image", [
      { role: "user", content: [{ type: "text", text: `Take a screenshot. ${COLOR}` }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_e2e1", name: "Screenshot", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "call_e2e1", content: [blue] },
        ] as CanonicalBlock[],
      },
    ])
    expect(text).toMatch(/blue/i)
    expect(uploadedIds.has(modelCalls.at(-1)!.media[0]!.file_id as string)).toBe(true)
  })

  it("5. adapter: two deleted files give a 404, then the turn recovers inline", T, async () => {
    // The two images are in the cache from cases 2 and 4. Delete them on the server.
    const ids = [modelCalls[0]!, modelCalls.at(-1)!].map((c) => c.media[0]!.file_id as string)
    for (const id of ids) await remove(id)
    const [uploadsBefore, callsBefore] = [uploads.length, modelCalls.length]
    const text = await runOnce("two deleted files", [
      {
        role: "user",
        content: [red, blue, { type: "text", text: "Name the main color of each image." }],
      },
    ])
    expect(text).toMatch(/red/i)
    expect(text).toMatch(/blue/i)
    const sent = modelCalls.slice(callsBefore)
    expect(sent[0]!.status).toBe(404)
    expect(sent[0]!.media.map((m) => m.file_id)).toEqual(ids)
    const named = ids.filter((id) => sent[0]!.error?.includes(id)).length
    console.log(`[files-api.e2e] the first 404 names ${named} of ${ids.length} ids`)
    // One retry when the 404 names the two ids. Else one more, with all inline.
    expect(sent.length).toBe(named === ids.length ? 2 : 3)
    expect(sent.at(-1)!.status).toBe(200)
    for (const m of sent.at(-1)!.media) {
      expect(String(m.image_url)).toStartWith("data:image/png;base64,")
    }
    expect(uploads.length).toBe(uploadsBefore)
  })

  it("6. adapter: the default rule uploads only when the history is large", T, async () => {
    const saved = [OPENAI_UPLOAD_THRESHOLD_ENV, OPENAI_WEBSOCKET_ENV].map(
      (name) => [name, process.env[name]] as const,
    )
    for (const [name] of saved) delete process.env[name]
    partStart = modelCalls.length
    try {
      const noise = (rgb: Rgb, size = 512) => {
        const png = makeNoisePng(rgb, size)
        const data = png.toString("base64")
        const block = {
          type: "image",
          source: { kind: "base64", mediaType: "image/png", data },
        } satisfies CanonicalBlock
        return { block, data, bytes: png.length }
      }
      const text = (t: string): CanonicalBlock => ({ type: "text", text: t })
      const INTRO = "Each image has random pixels and one solid square in the center."
      const old = [noise([230, 0, 0]), noise([0, 0, 0]), noise([255, 255, 255]), noise([0, 0, 0])]
      const userImage = noise([0, 170, 0])
      const small = noise([0, 0, 230], 160)
      const shots = [noise([255, 255, 255]), noise([255, 230, 0])]
      const large = [...old, userImage, ...shots]
      const sum = (items: { bytes: number }[]) => items.reduce((n, i) => n + i.bytes, 0)

      // The fixtures are on the correct sides of the two limits.
      const totals = [sum(old), sum([...large, small]), sum([...large, small])]
      expect(totals[0]!).toBeLessThan(OPENAI_UPLOAD_MIN_TOTAL_BYTES)
      expect(totals[1]!).toBeGreaterThanOrEqual(OPENAI_UPLOAD_MIN_TOTAL_BYTES)
      for (const i of large) expect(i.bytes).toBeGreaterThanOrEqual(OPENAI_UPLOAD_MIN_ITEM_BYTES)
      expect(small.bytes).toBeLessThan(OPENAI_UPLOAD_MIN_ITEM_BYTES)

      const turn = async (n: number, messages: CanonicalRequest["messages"]) => {
        const [uploadsBefore, callsBefore] = [uploads.length, modelCalls.length]
        const answer = await runOnce(`default rule, turn ${n}`, messages)
        const sent = modelCalls.slice(callsBefore)
        const made = uploads.slice(uploadsBefore)
        const call = sent[0]!
        console.log(
          `[files-api.e2e] TURN ${JSON.stringify({
            turn: n,
            decodedBytes: totals[n - 1],
            uploads: made.length,
            bodyBytes: call.bodyBytes,
            firstEventMs: Math.round(lastTurn.firstEventAt - lastTurn.startedAt),
            firstEventAfterSendMs: Math.round(lastTurn.firstEventAt - call.sentAt),
            status: sent.map((c) => c.status),
            media: call.media.map((m) => (m.file_id ? "file_id" : "inline")).join(","),
          })}`,
        )
        expect(sent.map((c) => c.status)).toEqual([200])
        expect(made.map((u) => u.status)).toEqual(made.map(() => 200))
        return { answer, call, uploads: made.length }
      }
      const inline = (i: { data: string }) => `data:image/png;base64,${i.data}`

      // Turn 1: below the total. Nothing goes up.
      const messages: CanonicalRequest["messages"] = [
        {
          role: "user",
          content: [
            text(INTRO),
            ...old.flatMap((i, n) => [text(`Image ${"ABCD"[n]}:`), i.block]),
            text("What is the color of the center square in image A? Answer in one word."),
          ],
        },
      ]
      const first = await turn(1, messages)
      expect(first.uploads).toBe(0)
      expect(first.call.media.map((m) => m.image_url)).toEqual(old.map(inline))
      expect(first.answer).toMatch(/red/i)

      // Turn 2: above the total. Each large image goes up, also the old ones.
      messages.push(
        { role: "assistant", content: [text(first.answer)] },
        {
          role: "user",
          content: [
            text("Image E:"),
            userImage.block,
            text("Image S:"),
            small.block,
            text(
              "Take two screenshots. Then give the color of the center square in image E, in " +
                "image S, and in the last screenshot. Answer only in this form: E=color, S=color, last=color",
            ),
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_e2e6", name: "Screenshot", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "call_e2e6", content: shots.map((i) => i.block) },
          ] as CanonicalBlock[],
        },
      )
      const second = await turn(2, messages)
      expect(second.uploads).toBe(large.length)
      const order = [...old, userImage, small, ...shots]
      expect(second.call.media.length).toBe(order.length)
      order.forEach((item, n) => {
        const part = second.call.media[n]!
        if (item === small) expect(part.image_url).toBe(inline(small))
        else expect(uploadedIds.has(part.file_id as string)).toBe(true)
      })
      expect(new Set(second.call.media.map((m) => m.file_id)).size).toBe(order.length)
      expect(second.answer).toMatch(/E\s*=\s*green/i)
      expect(second.answer).toMatch(/S\s*=\s*blue/i)
      expect(second.answer).toMatch(/last\s*=\s*yellow/i)

      // Turn 3: the same ids, no upload, and only the small image in the body.
      messages.push(
        { role: "assistant", content: [text(second.answer)] },
        {
          role: "user",
          content: [text("What is the color of the center square in image A? Answer in one word.")],
        },
      )
      const third = await turn(3, messages)
      expect(third.uploads).toBe(0)
      expect(third.call.media).toEqual(second.call.media)
      expect(third.call.bodyBytes).toBeLessThan(small.data.length + 10_000)
      expect(third.answer).toMatch(/red/i)
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})

// ---------------------------------------------------------------------------
// ChatGPT login
// ---------------------------------------------------------------------------

/** The first ChatGPT login of the store with a token that is valid for 10 more minutes. */
function chatGPTLogin(path: string | undefined) {
  if (process.env.MA_E2E_LIVE !== "1" || !path) return null
  const store = Bun.JSONC.parse(readFileSync(path, "utf8")) as {
    entries: { id?: string; serviceId?: string; secrets: Record<string, string | number> }[]
  }
  const usable = store.entries.find(
    (e) =>
      (e.id ?? e.serviceId) === "openai-chatgpt-oauth" &&
      Number(e.secrets.expiresAt) > Date.now() + 600_000,
  )
  return usable ? readOpenAIOAuthAuth(usable.secrets) : null
}
const LOGIN = chatGPTLogin(process.env.MA_E2E_CHATGPT_STORE)
if (!LOGIN) console.log("[files-api.e2e] skip case 7: set MA_E2E_CHATGPT_STORE to a valid login")

describe.skipIf(!LOGIN)("OpenAI file upload live e2e, ChatGPT login", () => {
  it("7. adapter: a user image and a tool image go up one time", { timeout: 120_000 }, async () => {
    const saved = [
      OPENAI_CHATGPT_UPLOADS_ENV,
      OPENAI_UPLOAD_THRESHOLD_ENV,
      OPENAI_WEBSOCKET_ENV,
    ].map((name) => [name, process.env[name]] as const)
    delete process.env[OPENAI_CHATGPT_UPLOADS_ENV]
    process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "0"
    delete process.env[OPENAI_WEBSOCKET_ENV]
    const real = createDefaultNetworkClient() as unknown as NetworkClient
    const uploadSteps: string[] = []
    const bodies: string[] = []
    const spy: NetworkClient = {
      async request(input) {
        if (!input.url.startsWith(CHATGPT_FILES_URL)) {
          bodies.push(input.body as string)
          return real.request(input)
        }
        const res = await real.request(input)
        uploadSteps.push(`${input.url === CHATGPT_FILES_URL ? "create" : "finalize"} ${res.status}`)
        return res
      },
    }
    const picture = (rgb: Rgb): CanonicalBlock => ({
      type: "image",
      source: { kind: "base64", mediaType: "image/png", data: makePng(rgb).toString("base64") },
    })
    const modelId = process.env.MA_E2E_CHATGPT_MODEL ?? "gpt-6-luna"
    const messages: CanonicalRequest["messages"] = []
    const turn = async (): Promise<string> => {
      const ctx = { auth: LOGIN!, sessionId: crypto.randomUUID(), networkClient: spy }
      const started = performance.now()
      let text = ""
      for await (const ev of openaiAdapter.run(
        { modelId, messages, effort: "low" },
        reg.resolveModel(modelId),
        ctx,
      )) {
        if (ev.type === "text_delta") text += ev.text
      }
      console.log(
        `[files-api.e2e] ChatGPT turn: ${JSON.stringify({
          answer: text.trim(),
          ms: Math.round(performance.now() - started),
          uploadSteps,
          bodyBytes: Buffer.byteLength(bodies.at(-1)!),
        })}`,
      )
      expect(bodies.at(-1)).not.toContain("data:image")
      return text
    }
    const ids = (body: string) => [...body.matchAll(/"file_id":"(file[-_]\w+)"/g)].map((m) => m[1])
    try {
      messages.push({
        role: "user",
        content: [
          picture([220, 20, 20]),
          { type: "text", text: "What is the color of this image? Answer in one word." },
        ],
      })
      const first = await turn()
      expect(first).toMatch(/red/i)
      messages.push(
        { role: "assistant", content: [{ type: "text", text: first }] },
        {
          role: "user",
          content: [
            { type: "text", text: "Take a screenshot. What is its color? Answer in one word." },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_e2e7", name: "Screenshot", input: {} }],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", toolUseId: "call_e2e7", content: [picture([20, 40, 220])] },
          ] as CanonicalBlock[],
        },
      )
      expect(await turn()).toMatch(/blue/i)
      // One request each, so no file was missing. The first image went up one time.
      expect(bodies.length).toBe(2)
      expect(uploadSteps.filter((s) => s === "create 200").length).toBe(2)
      expect(ids(bodies[0]!).length).toBe(1)
      expect(ids(bodies[1]!).length).toBe(2)
      expect(ids(bodies[1]!)[0]).toBe(ids(bodies[0]!)[0]!)
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  })
})
