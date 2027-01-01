/**
 * Files API upload inside `openaiAdapter.run()`. No network: a fake
 * NetworkClient routes `/v1/files` and the model calls to scripted answers.
 *
 * @module llm-openai/adapter.files.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  NetworkClient,
  NetworkRequest,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import { bootstrapOpenAI, openaiAdapter } from "./adapter.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import {
  _resetMediaUploadCacheForTest,
  _setUploadClockForTest,
  OPENAI_CHATGPT_UPLOADS_ENV,
  OPENAI_UPLOAD_MIN_ITEM_BYTES,
  OPENAI_UPLOAD_MIN_TOTAL_BYTES,
  OPENAI_UPLOAD_PAUSE_MS,
  OPENAI_UPLOAD_THRESHOLD_ENV,
  OPENAI_UPLOAD_TIME_LIMIT_MS,
  prepareMediaUploads,
} from "./media-upload.ts"
import { fixture } from "./openai.test-helpers.ts"
import { FILES_URL } from "./wire-constants.ts"

const RESPONSES_MODEL = "gpt-5.4-nano"
const CHAT_MODEL = "gpt-5.4-nano-chat"
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const KEY = "sk-test-secret-1"
const apiKey: ProviderAuth = { kind: "api-key", key: KEY }
const oauth: ProviderAuth = {
  kind: "oauth",
  token: "oat-test",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  headers: { "ChatGPT-Account-ID": "acct-1" },
}

const reg = makeTestRegistry()
bootstrapOpenAI(reg as unknown as Parameters<typeof bootstrapOpenAI>[0])

let savedThreshold: string | undefined
beforeEach(() => {
  savedThreshold = process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
  // Small items keep the tests fast. The tests of the default rule delete this.
  process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "10"
  _resetMediaUploadCacheForTest()
})
afterEach(() => {
  if (savedThreshold === undefined) delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
  else process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = savedThreshold
})

/** Base64 of `n` bytes that differ by `seed`. */
function b64(n: number, seed = 1): string {
  return Buffer.from(new Uint8Array(n).map((_, i) => i * 31 + seed)).toString("base64")
}

const DATA = b64(2000)

function image(data = DATA): CanonicalBlock {
  return { type: "image", source: { kind: "base64", mediaType: "image/png", data } }
}

function doc(mediaType: string, filename?: string): CanonicalBlock {
  return {
    type: "file",
    source: { kind: "base64", mediaType, data: DATA, ...(filename && { filename }) },
  }
}

function reqWith(...blocks: CanonicalBlock[]): CanonicalRequest {
  return {
    modelId: RESPONSES_MODEL,
    messages: [{ role: "user", content: [...blocks, { type: "text", text: "what is it?" }] }],
  }
}

interface Step {
  status: number
  body?: string
  headers?: Record<string, string>
}

interface Script {
  upload?: (n: number) => Step | Error | "hang" | undefined
  model?: (n: number) => Step | undefined
}

function answer(status: number, text: string, headers?: Record<string, string>): NetworkResponse {
  return {
    ok: status < 300,
    status,
    headers: new Headers(headers),
    transport: { id: "fake" },
    body: new Response(text).body,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as NetworkResponse
}

/** Uploads get the ids `file-up1`, `file-up2` and so on. */
function scripted(script: Script = {}) {
  const uploads: NetworkRequest[] = []
  const calls: NetworkRequest[] = []
  const client = {
    request: async (r: NetworkRequest): Promise<NetworkResponse> => {
      if (r.url === FILES_URL) {
        uploads.push(r)
        const n = uploads.length
        // Yield, so an abort can arrive during the upload.
        await new Promise((res) => setTimeout(res, 2))
        if (r.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError")
        const step = script.upload?.(n)
        if (step === "hang") {
          // Like the real transport: end only when the signal aborts.
          return new Promise((_, reject) => {
            r.signal?.addEventListener("abort", () =>
              reject(new DOMException("The operation was aborted.", "AbortError")),
            )
          })
        }
        if (step instanceof Error) throw step
        const ok = JSON.stringify({ object: "file", id: `file-up${n}`, status: "processed" })
        return answer(step?.status ?? 200, step?.body ?? ok)
      }
      calls.push(r)
      const step = script.model?.(calls.length)
      const sse = r.url.endsWith("/chat/completions") ? "chat-pong.sse" : "responses-pong.sse"
      return step ? answer(step.status, step.body ?? "", step.headers) : answer(200, fixture(sse))
    },
  } as NetworkClient
  return { client, uploads, calls }
}

async function runWith(
  req: CanonicalRequest,
  client: NetworkClient,
  auth: ProviderAuth = apiKey,
  modelId = RESPONSES_MODEL,
  log: string[] = [],
): Promise<string> {
  let text = ""
  const debug = {
    header: (s: string) => log.push(s),
    kv: (k: string, v: unknown) => log.push(`${k}=${String(v)}`),
    headers: () => {},
    body: () => {},
  }
  const ctx = { auth, sessionId: "s1", networkClient: client, debug }
  const model = reg.resolveModel(modelId)
  for await (const ev of openaiAdapter.run(
    { ...req, modelId },
    model,
    ctx as unknown as Parameters<typeof openaiAdapter.run>[2],
  )) {
    if (ev.type === "text_delta") text += ev.text
  }
  return text
}

const failed = (p: Promise<unknown>): Promise<Error | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => e as Error,
  )

/** The input parts that are an image or a file, in wire order. */
function media(r: NetworkRequest): Record<string, unknown>[] {
  const items = JSON.parse(r.body as string).input as { content?: { type: string }[] }[]
  return items
    .flatMap((i) => i.content ?? [])
    .filter((p) => p.type === "input_image" || p.type === "input_file")
}

const INLINE = { type: "input_image", image_url: `data:image/png;base64,${DATA}` }
const uploadText = (r: NetworkRequest): string => new TextDecoder().decode(r.body as Uint8Array)

function errorBody(message: string, param: string | null = null, code: string | null = null) {
  return JSON.stringify({ error: { message, type: "invalid_request_error", param, code } })
}
const missing = (id: string): string => errorBody(`Files [${id}] were not found`)

describe("adapter run(): Files API upload on the Responses surface", () => {
  it("uploads one time and uses the id in two turns", async () => {
    const { client, uploads, calls } = scripted()
    expect(await runWith(reqWith(image()), client)).toBe("pong")
    const second = reqWith(image())
    second.messages.push(
      { role: "assistant", content: [{ type: "text", text: "a cat" }] },
      { role: "user", content: [{ type: "text", text: "sure?" }] },
    )
    await runWith(second, client)
    expect(uploads.length).toBe(1)
    for (const c of calls) {
      expect(media(c)).toEqual([{ type: "input_image", file_id: "file-up1" }])
      expect(c.body as string).not.toContain(DATA)
    }
    expect(calls.length).toBe(2)
    expect(uploadText(uploads[0]!)).toContain('name="expires_after[seconds]"\r\n\r\n86400\r\n')
  })

  it("does not change the input request", async () => {
    const { client } = scripted()
    const req = reqWith(image(), doc("application/pdf", "r.pdf"))
    const before = structuredClone(req)
    await runWith(req, client)
    expect(req).toEqual(before)
  })

  it("sends a tool image as input_image.file_id", async () => {
    const { client, uploads, calls } = scripted()
    const req: CanonicalRequest = {
      modelId: RESPONSES_MODEL,
      messages: [
        { role: "user", content: [{ type: "text", text: "take a screenshot" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Shot", input: {} }] },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "c1",
              content: [{ type: "text", text: "done" }, image()],
            } as CanonicalBlock,
          ],
        },
      ],
    }
    await runWith(req, client)
    expect(uploads.length).toBe(1)
    expect(media(calls[0]!)).toEqual([{ type: "input_image", file_id: "file-up1" }])
    expect(calls[0]!.body as string).not.toContain(DATA)
  })

  it("sends a PDF as input_file.file_id and keeps its name in the upload", async () => {
    const { client, uploads, calls } = scripted()
    await runWith(reqWith(doc("application/pdf", "r.pdf")), client)
    expect(uploadText(uploads[0]!)).toContain('filename="r.pdf"')
    expect(uploadText(uploads[0]!)).toContain("Content-Type: application/pdf")
    expect(media(calls[0]!)).toEqual([{ type: "input_file", file_id: "file-up1" }])
  })

  it("the same bytes as text and as CSV get one id for each type", async () => {
    const { client, uploads, calls } = scripted()
    await runWith(reqWith(doc("text/plain", "n.txt"), doc("text/csv", "t.csv")), client)
    expect(uploads.map((u) => /Content-Type: (.+)\r/.exec(uploadText(u))?.[1])).toEqual([
      "text/plain",
      "text/csv",
    ])
    expect(media(calls[0]!).map((p) => p.file_id)).toEqual(["file-up1", "file-up2"])
  })

  it("keeps the image detail with a file_id", async () => {
    const { client, calls } = scripted()
    const block = {
      type: "image",
      source: { kind: "base64", mediaType: "image/png", data: DATA, detail: "high" },
    } as CanonicalBlock
    await runWith(reqWith(block), client)
    expect(media(calls[0]!)).toEqual([{ type: "input_image", file_id: "file-up1", detail: "high" }])
  })

  it("gives an Office file with no name a correct extension", async () => {
    const { client, uploads } = scripted()
    await runWith(reqWith(doc(DOCX)), client)
    expect(uploadText(uploads[0]!)).toMatch(/filename="ma-[0-9a-f]{16}\.docx"/)
  })

  it("the ChatGPT login below the limit sends one request and stays inline", async () => {
    // The uploads of this login are in files-api-chatgpt.test.ts.
    delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
    const { client, uploads, calls } = scripted()
    const saved = process.env[OPENAI_CHATGPT_UPLOADS_ENV]
    delete process.env[OPENAI_CHATGPT_UPLOADS_ENV]
    try {
      await runWith(reqWith(image()), client, oauth)
    } finally {
      if (saved !== undefined) process.env[OPENAI_CHATGPT_UPLOADS_ENV] = saved
    }
    expect(uploads.length).toBe(0)
    expect(calls.length).toBe(1)
    expect(media(calls[0]!)).toEqual([INLINE])
  })

  it("Chat Completions sends no upload and stays inline", async () => {
    const { client, uploads, calls } = scripted()
    await runWith(reqWith(image()), client, apiKey, CHAT_MODEL)
    expect(uploads.length).toBe(0)
    expect(calls[0]!.body as string).toContain(DATA)
  })

  it("keeps an item below the size in the env inline", async () => {
    const { client, uploads, calls } = scripted()
    await runWith(reqWith(image(b64(9))), client)
    process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "2001"
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(0)
    expect(media(calls[1]!)).toEqual([INLINE])
    process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "2000"
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(1)
  })
})

describe("adapter run(): default upload rule", () => {
  beforeEach(() => {
    delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
  })

  const TOTAL = OPENAI_UPLOAD_MIN_TOTAL_BYTES
  const ITEM = OPENAI_UPLOAD_MIN_ITEM_BYTES
  /** "id" or "inline" for each media part of a call. */
  const kinds = (r: NetworkRequest): string[] => media(r).map((p) => (p.file_id ? "id" : "inline"))
  const toolTurn = (id: string, data: string): CanonicalRequest["messages"] => [
    { role: "assistant", content: [{ type: "tool_use", id, name: "Shot", input: {} }] },
    {
      role: "user",
      content: [{ type: "tool_result", toolUseId: id, content: [image(data)] } as CanonicalBlock],
    },
  ]

  it("uploads from the minimum total, not below it", async () => {
    for (const [last, expected] of [
      [TOTAL / 2 - 1, "inline"],
      [TOTAL / 2, "id"],
      [TOTAL / 2 + 1, "id"],
    ] as const) {
      _resetMediaUploadCacheForTest()
      const { client, uploads, calls } = scripted()
      await runWith(reqWith(image(b64(TOTAL / 2)), image(b64(last, 2))), client)
      expect(kinds(calls[0]!)).toEqual([expected, expected])
      expect(uploads.length).toBe(expected === "id" ? 2 : 0)
    }
  })

  it("below the total, gives back the same request object", async () => {
    const { client } = scripted()
    const req = reqWith(image(b64(TOTAL - 1)))
    const model = reg.resolveModel(RESPONSES_MODEL)
    const auth = { kind: "api-key" as const, key: KEY }
    const out = await prepareMediaUploads(req, model, auth, client)
    expect(out.req).toBe(req)
    expect(out.used.size).toBe(0)
  })

  it("above the total, uploads each item of the minimum size or more", async () => {
    const { client, uploads, calls } = scripted()
    const sizes = [TOTAL, ITEM - 1, ITEM, ITEM + 1]
    await runWith(reqWith(...sizes.map((n, i) => image(b64(n, i)))), client)
    expect(kinds(calls[0]!)).toEqual(["id", "inline", "id", "id"])
    expect(uploads.length).toBe(3)
  })

  it("small items count for the total, but stay inline", async () => {
    const { client, uploads, calls } = scripted()
    const count = Math.ceil(TOTAL / (ITEM - 1))
    const small = Array.from({ length: count }, (_, i) => image(b64(ITEM - 1, i)))
    await runWith(reqWith(...small), client)
    expect(uploads.length).toBe(0)
    expect(new Set(kinds(calls[0]!))).toEqual(new Set(["inline"]))
  })

  it("counts a repeated item each time, and uploads it one time", async () => {
    const { client, uploads, calls } = scripted()
    const same = image(b64(TOTAL / 4))
    await runWith(reqWith(same, same, same), client)
    expect(uploads.length).toBe(0)
    await runWith(reqWith(same, same, same, same), client)
    expect(uploads.length).toBe(1)
    expect(kinds(calls[1]!)).toEqual(["id", "id", "id", "id"])
  })

  it("screenshots in tool results pass the total together, turn by turn", async () => {
    const { client, uploads, calls } = scripted()
    const req = reqWith()
    // Four are below the total, and five are not.
    const size = Math.ceil(TOTAL / 5)
    for (let i = 0; i < 4; i++) req.messages.push(...toolTurn(`c${i}`, b64(size, i)))
    await runWith(req, client)
    expect(uploads.length).toBe(0)
    expect(kinds(calls[0]!)).toEqual(Array(4).fill("inline"))
    req.messages.push(...toolTurn("c4", b64(size, 4)))
    await runWith(req, client)
    expect(uploads.length).toBe(5)
    expect(kinds(calls[1]!)).toEqual(Array(5).fill("id"))
    // The next turn uses the same ids and uploads only the new item.
    req.messages.push(...toolTurn("c5", b64(ITEM, 5)))
    await runWith(req, client)
    expect(uploads.length).toBe(6)
    expect(media(calls[2]!).slice(0, 5)).toEqual(media(calls[1]!))
  })

  it("an item in the cache follows the same rule", async () => {
    const { client, uploads, calls } = scripted()
    const [a, b] = [image(b64(TOTAL / 2)), image(b64(TOTAL / 2, 2))]
    await runWith(reqWith(a, b), client)
    await runWith(reqWith(a), client)
    expect(uploads.length).toBe(2)
    expect(kinds(calls[1]!)).toEqual(["inline"])
  })

  it("does not count media that the model cannot take", async () => {
    const { client, uploads, calls } = scripted()
    const audio: CanonicalBlock = {
      type: "audio",
      source: { kind: "base64", format: "mp3", mediaType: "audio/mpeg", data: b64(TOTAL) },
    }
    await runWith(reqWith(audio, image(b64(ITEM))), client)
    expect(uploads.length).toBe(0)
    expect(kinds(calls[0]!)).toEqual(["inline"])
  })

  it("a valid env value turns the total rule off, an incorrect value does not", async () => {
    for (const [env, size, count] of [
      ["0", 1, 1],
      ["500", 499, 0],
      ["500", 500, 1],
      ["10kb", ITEM, 0],
      ["-1", ITEM, 0],
      ["", ITEM, 0],
    ] as const) {
      _resetMediaUploadCacheForTest()
      process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = env
      const { client, uploads } = scripted()
      await runWith(reqWith(image(b64(size))), client)
      expect([env, size, uploads.length]).toEqual([env, size, count])
    }
  })
})

describe("adapter run(): missing file", () => {
  it("a 404 for a used id leads to one inline retry with the same bytes", async () => {
    const { client, uploads, calls } = scripted({
      model: (n) => (n === 1 ? { status: 404, body: missing("file-up1") } : undefined),
    })
    expect(await runWith(reqWith(image()), client)).toBe("pong")
    expect(calls.length).toBe(2)
    expect(media(calls[1]!)).toEqual([INLINE])
    // The next turn uploads again, because the entry is evicted.
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(2)
    expect(media(calls[2]!)).toEqual([{ type: "input_image", file_id: "file-up2" }])
  })

  it("a 400 for the form of a file_id also goes inline", async () => {
    const body = errorBody("Invalid value", "input[0].content[0].file_id", "invalid_value")
    const { client, calls } = scripted({
      model: (n) => (n === 1 ? { status: 400, body } : undefined),
    })
    await runWith(reqWith(image()), client)
    expect(media(calls[1]!)).toEqual([INLINE])
  })

  it("puts only the missing file inline", async () => {
    const { client, calls } = scripted({
      model: (n) => (n === 1 ? { status: 404, body: missing("file-up1") } : undefined),
    })
    await runWith(reqWith(image(), image(b64(500, 9))), client)
    expect(media(calls[1]!)).toEqual([INLINE, { type: "input_image", file_id: "file-up2" }])
  })

  it("a second missing file sends all bytes inline one last time", async () => {
    const { client, uploads, calls } = scripted({
      model: (n) => (n <= 2 ? { status: 404, body: missing(`file-up${n}`) } : undefined),
    })
    const req = reqWith(image(), image(b64(500, 9)), image(b64(500, 7)))
    expect(await runWith(req, client)).toBe("pong")
    expect(calls.map((c) => media(c).filter((p) => p.file_id).length)).toEqual([3, 2, 0])
    expect(media(calls[2]!)[0]).toEqual(INLINE)
    // Each used id is evicted, also file-up3, which no answer named.
    await runWith(req, client)
    expect(uploads.length).toBe(6)
  })

  it("the last request throws its own error, with no request number 4", async () => {
    const { client, calls } = scripted({
      model: (n) => ({ status: 404, body: missing(`file-up${n}`) }),
    })
    const req = reqWith(image(), image(b64(500, 9)), image(b64(500, 7)))
    const err = await failed(runWith(req, client))
    expect(err?.message).toContain("OpenAI Responses API 404")
    expect(err?.message).toContain("file-up3")
    expect(calls.length).toBe(3)
  })

  it("a different error after the retry throws with its own status, text and headers", async () => {
    for (const at of [2, 3]) {
      _resetMediaUploadCacheForTest()
      const { client, calls } = scripted({
        model: (n) =>
          n < at
            ? { status: 404, body: missing(`file-up${n}`) }
            : { status: 429, body: "slow down", headers: { "retry-after": "7" } },
      })
      const err = await failed(runWith(reqWith(image(), image(b64(500, 9))), client))
      expect(err?.message).toBe("OpenAI Responses API 429: slow down")
      expect(err).toMatchObject({ errorClass: "transient", retryAfterMs: 7000 })
      expect(calls.length).toBe(at)
    }
  })

  it("a 404 for an unknown model does not retry", async () => {
    const body = errorBody("The model `x` does not exist", null, "model_not_found")
    const { client, calls } = scripted({ model: () => ({ status: 404, body }) })
    const err = await failed(runWith(reqWith(image()), client))
    expect(err?.message).toContain("does not exist")
    expect(calls.length).toBe(1)
  })
})

/** A clock with no real wait: `advance` moves the time and runs the timers. */
function fakeClock() {
  let now = 0
  const timers = new Set<{ at: number; run: () => void }>()
  const clock = {
    now: () => now,
    after(ms: number, run: () => void) {
      const timer = { at: now + ms, run }
      timers.add(timer)
      return () => void timers.delete(timer)
    },
  }
  const advance = (ms: number): void => {
    now += ms
    for (const t of timers) {
      if (t.at <= now && timers.delete(t)) t.run()
    }
  }
  return { clock, advance, timers }
}

/** Wait until `n` uploads have started and can hang. */
async function started(uploads: unknown[], n: number): Promise<void> {
  while (uploads.length < n) await Bun.sleep(1)
  await Bun.sleep(5)
}

describe("adapter run(): upload time limit", () => {
  afterEach(() => _setUploadClockForTest())

  it("after the limit, only the items that are not complete go inline", async () => {
    const { clock, advance, timers } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted({ upload: (n) => (n === 1 ? "hang" : undefined) })
    const log: string[] = []
    const req = reqWith(image(), image(b64(500, 9)))
    const run = runWith(req, client, apiKey, RESPONSES_MODEL, log)
    await started(uploads, 2)
    advance(OPENAI_UPLOAD_TIME_LIMIT_MS - 1)
    await Bun.sleep(2)
    expect(calls.length).toBe(0)
    advance(1)
    expect(await run).toBe("pong")
    expect(uploads[0]!.signal?.aborted).toBe(true)
    expect(media(calls[0]!)).toEqual([INLINE, { type: "input_image", file_id: "file-up2" }])
    expect(log.join("\n")).toContain("files.upload.error=OpenAI Files API: no answer in 20 s")
    expect(timers.size).toBe(0)
  })

  it("a transport that ignores the signal does not hold the turn", async () => {
    const { clock, advance } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted()
    const deaf = {
      request: (r: NetworkRequest) => {
        if (r.url !== FILES_URL) return client.request(r)
        uploads.push(r)
        return new Promise(() => {})
      },
    } as unknown as NetworkClient
    const run = runWith(reqWith(image()), deaf)
    await started(uploads, 1)
    advance(OPENAI_UPLOAD_TIME_LIMIT_MS)
    expect(await run).toBe("pong")
    expect(media(calls[0]!)).toEqual([INLINE])
  })

  it("pauses new uploads of that credential for 5 minutes, and keeps known ids", async () => {
    const { clock, advance } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted({ upload: (n) => (n === 1 ? "hang" : undefined) })
    const known = image(b64(500, 9))
    const run = runWith(reqWith(image(), known), client)
    await started(uploads, 2)
    advance(OPENAI_UPLOAD_TIME_LIMIT_MS)
    await run

    expect(OPENAI_UPLOAD_PAUSE_MS).toBe(300_000)
    advance(OPENAI_UPLOAD_PAUSE_MS - 1)
    await runWith(reqWith(image(), known), client)
    expect(uploads.length).toBe(2)
    expect(media(calls[1]!)).toEqual([INLINE, { type: "input_image", file_id: "file-up2" }])
    // A different credential has no pause.
    await runWith(reqWith(image()), client, { kind: "api-key", key: "sk-other" })
    expect(uploads.length).toBe(3)

    advance(1)
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(4)
    expect(media(calls[3]!)).toEqual([{ type: "input_image", file_id: "file-up4" }])
  })

  it("a user abort in the same tick as the limit throws an AbortError", async () => {
    for (const order of ["limit first", "abort first"]) {
      _resetMediaUploadCacheForTest()
      const { clock, advance } = fakeClock()
      _setUploadClockForTest(clock)
      const { client, uploads, calls } = scripted({ upload: () => "hang" })
      const ac = new AbortController()
      const run = failed(runWith({ ...reqWith(image()), signal: ac.signal }, client))
      await started(uploads, 1)
      if (order === "abort first") ac.abort()
      advance(OPENAI_UPLOAD_TIME_LIMIT_MS)
      ac.abort()
      expect([order, (await run)?.name]).toEqual([order, "AbortError"])
      expect(calls.length).toBe(0)
    }
  })

  it("a user abort ends the wait at once when the transport ignores the signal", async () => {
    const { clock, timers } = fakeClock()
    _setUploadClockForTest(clock)
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown): void => void unhandled.push(e)
    process.on("unhandledRejection", onUnhandled)
    try {
      const { client, uploads, calls } = scripted()
      const late: ((e: Error) => void)[] = []
      const deaf = {
        request: (r: NetworkRequest) => {
          if (r.url !== FILES_URL || late.length > 0) return client.request(r)
          return new Promise((_, reject) => late.push(reject))
        },
      } as unknown as NetworkClient
      const ac = new AbortController()
      const run = failed(runWith({ ...reqWith(image()), signal: ac.signal }, deaf))
      await started(late, 1)
      ac.abort()
      const first = await Promise.race([run, Bun.sleep(200).then(() => "still waits")])
      expect((first as Error).name).toBe("AbortError")
      expect(timers.size).toBe(0)
      // The next turn does not join the old upload.
      await runWith(reqWith(image()), deaf)
      expect(uploads.length).toBe(1)
      expect(media(calls[0]!)).toEqual([{ type: "input_image", file_id: "file-up1" }])
      late[0]!(new Error("late ECONNRESET"))
      await Bun.sleep(5)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("a user abort ends the wait for the upload of a different session", async () => {
    const { clock } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted()
    const open: (() => void)[] = []
    const slow = {
      request: async (r: NetworkRequest) => {
        if (r.url === FILES_URL) await new Promise<void>((res) => open.push(res))
        return client.request(r)
      },
    } as unknown as NetworkClient
    const owner = runWith(reqWith(image()), slow)
    await started(open, 1)
    const ac = new AbortController()
    const waiter = failed(runWith({ ...reqWith(image()), signal: ac.signal }, slow))
    await Bun.sleep(5)
    ac.abort()
    const first = await Promise.race([waiter, Bun.sleep(200).then(() => "still waits")])
    expect((first as Error).name).toBe("AbortError")
    // The owner still gets its file id.
    open[0]!()
    expect(await owner).toBe("pong")
    expect(uploads.length).toBe(1)
    expect(media(calls[0]!)).toEqual([{ type: "input_image", file_id: "file-up1" }])
  })

  it("an upload that starts again with a short rest of the time starts no pause", async () => {
    const { clock, advance } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted({ upload: (n) => (n <= 2 ? "hang" : undefined) })
    const ac = new AbortController()
    const owner = failed(runWith({ ...reqWith(image()), signal: ac.signal }, client))
    await started(uploads, 1)
    const waiter = runWith(reqWith(image()), client)
    await Bun.sleep(5)
    advance(OPENAI_UPLOAD_TIME_LIMIT_MS - 100)
    ac.abort()
    expect((await owner)?.name).toBe("AbortError")
    // The waiter uploads again, with 100 ms left.
    await started(uploads, 2)
    advance(100)
    expect(await waiter).toBe("pong")
    expect(media(calls[0]!)).toEqual([INLINE])
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(3)
    expect(media(calls[1]!)).toEqual([{ type: "input_image", file_id: "file-up3" }])
  })

  it("a user abort of an upload that hangs throws and starts no pause", async () => {
    const { clock } = fakeClock()
    _setUploadClockForTest(clock)
    const { client, uploads, calls } = scripted({ upload: (n) => (n === 1 ? "hang" : undefined) })
    const ac = new AbortController()
    const run = failed(runWith({ ...reqWith(image()), signal: ac.signal }, client))
    await started(uploads, 1)
    ac.abort()
    expect((await run)?.name).toBe("AbortError")
    expect(calls.length).toBe(0)
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(2)
  })
})

describe("adapter run(): upload failure and abort", () => {
  it("an upload error keeps the item inline and does not show the key", async () => {
    const fails = [
      { status: 500, body: "oops" },
      { status: 401, body: errorBody(`Incorrect API key provided: ${KEY}`) },
      { status: 200, body: "{}" },
      new Error("ECONNRESET"),
    ]
    for (const fail of fails) {
      _resetMediaUploadCacheForTest()
      const { client, uploads, calls } = scripted({ upload: () => fail })
      const log: string[] = []
      expect(await runWith(reqWith(image()), client, apiKey, RESPONSES_MODEL, log)).toBe("pong")
      expect(uploads.length).toBe(1)
      expect(calls.length).toBe(1)
      expect(media(calls[0]!)).toEqual([INLINE])
      expect(log.join("\n")).toContain("files.upload.error=")
      expect(log.join("\n")).not.toContain(KEY)
    }
  })

  it("an abort during the upload throws, and the next turn uploads again", async () => {
    const { client, uploads, calls } = scripted()
    const ac = new AbortController()
    const run = failed(runWith({ ...reqWith(image()), signal: ac.signal }, client))
    ac.abort()
    expect((await run)?.name).toBe("AbortError")
    expect(uploads[0]!.signal?.aborted).toBe(true)
    expect(calls.length).toBe(0)
    await runWith(reqWith(image()), client)
    expect(uploads.length).toBe(2)
    expect(calls.length).toBe(1)
  })
})
