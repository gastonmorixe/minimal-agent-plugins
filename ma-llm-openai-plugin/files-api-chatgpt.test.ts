/**
 * File upload with the ChatGPT login: the 3 steps of the client, and the full
 * `openaiAdapter.run()`. No network: a fake NetworkClient answers for
 * `chatgpt.com`, and a fake `fetch` answers for the storage host.
 *
 * @module llm-openai/files-api-chatgpt.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  NetworkClient,
  NetworkRequestInput,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import { isNonStreamSideProbeLabel } from "../node_modules/@minimal-agent/core/src/network/delta-proxy-transport.ts"

import { bootstrapOpenAI, openaiAdapter } from "./adapter.ts"
import { readOpenAIOAuthAuth } from "./auth.ts"
import { OpenAIFilesError } from "./files-api.ts"
import { type ChatGPTAuth, chatGPTFilesAccount, uploadChatGPTFile } from "./files-api-chatgpt.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import {
  _resetMediaUploadCacheForTest,
  _setUploadClockForTest,
  OPENAI_CHATGPT_UPLOADS_ENV,
  OPENAI_UPLOAD_MIN_TOTAL_BYTES,
  OPENAI_UPLOAD_PAUSE_MS,
  OPENAI_UPLOAD_THRESHOLD_ENV,
  OPENAI_UPLOAD_TIME_LIMIT_MS,
} from "./media-upload.ts"
import { fixture } from "./openai.test-helpers.ts"
import { completed, FakeClient, isDelta, rejected } from "./responses/ws-fake-client.ts"
import { OPENAI_WEBSOCKET_ENV } from "./responses/ws-session.ts"
import { CHATGPT_FILES_URL, FILES_URL } from "./wire-constants.ts"

const TOKEN = "oat-secret-1"
const login = (account: string | undefined, accessToken = TOKEN): ChatGPTAuth =>
  readOpenAIOAuthAuth({
    accessToken,
    ...(account && { accountId: account }),
  }) as ChatGPTAuth
const auth = login("acct-1")
const SIGNATURE = "sig-secret-9"
const UPLOAD_URL = `https://storage.test/files/1?sig=${SIGNATURE}`

type StepName = "create" | "put" | "finalize"
const STEPS: StepName[] = ["create", "put", "finalize"]
type Answer = { status?: number; body?: unknown } | Error | "hang" | undefined
type Script = Partial<Record<StepName | "model", (n: number) => Answer>>

interface Put {
  url: string
  headers: Record<string, string>
  bytes: Uint8Array
  redirect: string | undefined
}

const realFetch = globalThis.fetch
const ENV = [OPENAI_CHATGPT_UPLOADS_ENV, OPENAI_UPLOAD_THRESHOLD_ENV, OPENAI_WEBSOCKET_ENV]
let savedEnv: (string | undefined)[]

beforeEach(() => {
  savedEnv = ENV.map((name) => process.env[name])
  for (const name of ENV) delete process.env[name]
  process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "10"
  _resetMediaUploadCacheForTest()
})
afterEach(() => {
  globalThis.fetch = realFetch
  _setUploadClockForTest()
  ENV.forEach((name, i) => {
    if (savedEnv[i] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[i]
  })
})

/** Throw, or wait for the abort like the real transport, or go on. */
async function act(step: Answer, signal: AbortSignal | null | undefined): Promise<void> {
  if (step instanceof Error) throw step
  if (step !== "hang") return
  await new Promise((_, reject) => {
    signal?.addEventListener("abort", () =>
      reject(new DOMException("The operation was aborted.", "AbortError")),
    )
  })
}

/** The backend and the storage host. Files get the ids `file_up1`, `file_up2` and so on. */
function backend(script: Script = {}) {
  const posts: NetworkRequestInput[] = []
  const puts: Put[] = []
  const calls: NetworkRequestInput[] = []
  const seen: StepName[] = []
  const count = (step: StepName) => seen.filter((s) => s === step).length
  const reply = async (step: StepName, signal: AbortSignal | null | undefined, ok: unknown) => {
    seen.push(step)
    const answer = script[step]?.(count(step))
    await act(answer, signal)
    const { status = step === "put" ? 201 : 200, body = ok } = (answer ?? {}) as Exclude<
      Answer,
      Error | "hang" | undefined
    >
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  }
  const client: NetworkClient = {
    async request(input) {
      if (input.url.startsWith(CHATGPT_FILES_URL)) {
        posts.push(input)
        const create = input.url === CHATGPT_FILES_URL
        const ok = create
          ? { status: "success", file_id: `file_up${count("create") + 1}`, upload_url: UPLOAD_URL }
          : { status: "success", download_url: UPLOAD_URL }
        const res = await reply(create ? "create" : "finalize", input.signal, ok)
        return res as unknown as NetworkResponse
      }
      calls.push(input)
      const answer = script.model?.(calls.length) as { status?: number; body?: string } | undefined
      const res = new Response(answer?.body ?? fixture("responses-pong.sse"), {
        status: answer?.status ?? 200,
      })
      return res as unknown as NetworkResponse
    },
  }
  globalThis.fetch = (async (url: URL | string, init: RequestInit = {}) => {
    puts.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init.headers)),
      bytes: init.body as Uint8Array,
      redirect: init.redirect,
    })
    return reply("put", init.signal, "")
  }) as typeof fetch
  return { client, posts, puts, calls, seen }
}

const caught = (p: Promise<unknown>): Promise<Error | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => e as Error,
  )
const bodyOf = (r: NetworkRequestInput) => JSON.parse(r.body as string) as Record<string, unknown>
const input = { bytes: new TextEncoder().encode("hello"), filename: "a.png" }

describe("uploadChatGPTFile", () => {
  it("sends the 3 steps, and the credential only to chatgpt.com", async () => {
    const b = backend()
    expect(await uploadChatGPTFile(input, { auth, networkClient: b.client })).toEqual({
      id: "file_up1",
    })
    expect(b.seen).toEqual(STEPS)
    expect(b.posts.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://chatgpt.com/backend-api/files",
      "POST https://chatgpt.com/backend-api/files/file_up1/uploaded",
    ])
    expect(b.posts.map(bodyOf)).toEqual([
      { file_name: "a.png", file_size: 5, use_case: "codex" },
      {},
    ])
    for (const r of b.posts) {
      expect(r.headers).toMatchObject({
        authorization: `Bearer ${TOKEN}`,
        "ChatGPT-Account-ID": "acct-1",
        "content-type": "application/json",
      })
      // Core does not take the request as the primary stream.
      expect(r.label).toEndWith(".files.upload")
      expect(isNonStreamSideProbeLabel(r.label)).toBe(true)
      // The answers hold a signed URL, so no capture keeps them.
      expect(r.capture).toEqual({ responseBody: false })
    }
    expect(b.puts).toEqual([
      {
        url: UPLOAD_URL,
        headers: { "x-ms-blob-type": "BlockBlob" },
        bytes: input.bytes,
        redirect: "error",
      },
    ])
  })

  it("adds the upload headers of the backend and answers a PDF reservation", async () => {
    const b = backend({
      create: () => ({
        body: {
          file_id: "file_x",
          upload_url: UPLOAD_URL,
          upload_headers: { "X-Ms-Version": "2024", bad: 1 },
          pdf_c2pa_reservation: true,
        },
      }),
    })
    await uploadChatGPTFile(input, { auth, networkClient: b.client })
    expect(b.puts[0]!.headers).toEqual({ "x-ms-blob-type": "BlockBlob", "x-ms-version": "2024" })
    expect(bodyOf(b.posts[1]!)).toEqual({ pdf_c2pa_create_request: bodyOf(b.posts[0]!) })
  })

  it("refuses an upload URL that is not https, and sends no bytes", async () => {
    for (const upload_url of [UPLOAD_URL.replace("https", "http"), "nonsense", undefined]) {
      const b = backend({ create: () => ({ body: { file_id: "file_x", upload_url } }) })
      const err = await caught(uploadChatGPTFile(input, { auth, networkClient: b.client }))
      expect(err).toBeInstanceOf(OpenAIFilesError)
      expect(err?.message).toContain("not an https URL")
      expect(err?.message).not.toContain(SIGNATURE)
      expect(b.seen).toEqual(["create"])
    }
  })

  it("repeats step 3 while the backend says retry", async () => {
    const b = backend({ finalize: (n) => (n === 1 ? { body: { status: "retry" } } : undefined) })
    await uploadChatGPTFile(input, { auth, networkClient: b.client })
    expect(b.seen).toEqual(["create", "put", "finalize", "finalize"])
  })

  it("gives a status that core can use, and no secret in the error", async () => {
    const detail = { detail: `bad ${TOKEN} at ${UPLOAD_URL}` }
    const cases: [Script, number][] = [
      [{ create: () => ({ status: 401, body: detail }) }, 0],
      [{ create: () => ({ status: 403, body: detail }) }, 0],
      [{ create: () => ({ status: 404, body: detail }) }, 0],
      [{ create: () => ({ status: 429, body: detail }) }, 0],
      // The token is at the cut of a long text.
      [{ create: () => ({ status: 500, body: "x".repeat(190) + TOKEN + "y".repeat(50) }) }, 500],
      [{ create: () => new Error(`reset ${TOKEN} ${UPLOAD_URL}`) }, 0],
      [{ create: () => ({ status: 413, body: detail }) }, 413],
      [{ create: () => ({ status: 500, body: detail }) }, 500],
      [{ create: () => ({ body: {} }) }, 0],
      [{ create: () => ({ body: "<html>" }) }, 0],
      [{ put: () => ({ status: 403, body: UPLOAD_URL }) }, 0],
      [{ put: () => ({ status: 413, body: UPLOAD_URL }) }, 413],
      [{ put: () => new Error(`cannot connect to ${UPLOAD_URL}`) }, 0],
      [{ finalize: () => ({ status: 401, body: detail }) }, 0],
      [{ finalize: () => ({ status: 403, body: detail }) }, 0],
      [{ finalize: () => ({ status: 404, body: detail }) }, 0],
      [{ finalize: () => ({ status: 429, body: detail }) }, 0],
      [{ finalize: () => ({ body: { status: "error", error_message: UPLOAD_URL } }) }, 400],
      [{ finalize: () => ({ body: { status: "processing" } }) }, 0],
      [{ finalize: () => ({ body: {} }) }, 0],
    ]
    for (const [script, status] of cases) {
      const b = backend(script)
      const err = await caught(uploadChatGPTFile(input, { auth, networkClient: b.client }))
      expect(err).toBeInstanceOf(OpenAIFilesError)
      expect((err as OpenAIFilesError).status).toBe(status)
      expect(err?.message).not.toContain(SIGNATURE)
      expect(err?.message).not.toContain(TOKEN.slice(0, 6))
      expect(err?.cause).toBeUndefined()
    }
  })
})

describe("chatGPTFilesAccount", () => {
  it("gives the account only for a login on chatgpt.com", () => {
    expect(chatGPTFilesAccount(auth)).toBe("acct-1")
    expect(chatGPTFilesAccount(login(undefined))).toBeUndefined()
    for (const baseUrl of [
      undefined,
      "nonsense",
      "http://chatgpt.com/backend-api/codex",
      "https://chatgpt.com.evil.test/backend-api/codex",
      "https://evil.test/chatgpt.com",
      "https://chatgpt.com:8443/backend-api/codex",
    ]) {
      expect(chatGPTFilesAccount({ ...auth, baseUrl })).toBeUndefined()
    }
  })
})

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

const MODEL = "gpt-5.4-nano"
const reg = makeTestRegistry()
bootstrapOpenAI(reg as unknown as Parameters<typeof bootstrapOpenAI>[0])

/** Base64 of `n` bytes that differ by `seed`. */
const b64 = (n: number, seed = 1): string =>
  Buffer.from(new Uint8Array(n).map((_, i) => i * 31 + seed)).toString("base64")
const DATA = b64(2000)
const image = (data = DATA): CanonicalBlock => ({
  type: "image",
  source: { kind: "base64", mediaType: "image/png", data },
})
const INLINE = { type: "input_image", image_url: `data:image/png;base64,${DATA}` }
const reqWith = (...content: CanonicalBlock[]): CanonicalRequest => ({
  modelId: MODEL,
  messages: [{ role: "user", content: [...content, { type: "text", text: "what is it?" }] }],
})

async function* eventsOf(
  req: CanonicalRequest,
  networkClient: NetworkClient,
  runAuth: ProviderAuth = auth,
  log: string[] = [],
): AsyncGenerator<CanonicalEvent> {
  const debug = {
    header: (s: string) => log.push(s),
    kv: (k: string, v: unknown) => log.push(`${k}=${String(v)}`),
    headers: () => {},
    body: () => {},
  }
  const ctx = { auth: runAuth, sessionId: "s1", networkClient, debug }
  yield* openaiAdapter.run(
    req,
    reg.resolveModel(MODEL),
    ctx as unknown as Parameters<typeof openaiAdapter.run>[2],
  )
}

/** The text of the reply. */
async function run(...args: Parameters<typeof eventsOf>): Promise<string> {
  let text = ""
  for await (const ev of eventsOf(...args)) if (ev.type === "text_delta") text += ev.text
  return text
}

/** The image and file parts of a model request, in wire order. */
const media = (r: NetworkRequestInput) =>
  (bodyOf(r).input as { content?: Record<string, unknown>[] }[])
    .flatMap((i) => i.content ?? [])
    .filter((p) => p.type === "input_image" || p.type === "input_file")
const fileId = (id: string) => ({ type: "input_image", file_id: id })
/** The live answer for an unknown id (2027-01-01). It names no file. */
const MISSING = {
  message: "Failed to download file. File URL is invalid.",
  type: "invalid_request_error",
  param: "url",
  code: "invalid_value",
}
const missing = { status: 400, body: JSON.stringify({ error: MISSING }) }

describe("adapter run(): the opt-out of uploads with the ChatGPT login", () => {
  const half = OPENAI_UPLOAD_MIN_TOTAL_BYTES / 2
  const large = reqWith(image(b64(half)), image(b64(half, 2)))
  const inline = [b64(half), b64(half, 2)].map((data) => ({
    type: "input_image",
    image_url: `data:image/png;base64,${data}`,
  }))

  it("uploads by default and for 1, true, on and yes", async () => {
    delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
    for (const value of [undefined, "", "  ", "1", "true", "ON", " yes "]) {
      _resetMediaUploadCacheForTest()
      if (value === undefined) delete process.env[OPENAI_CHATGPT_UPLOADS_ENV]
      else process.env[OPENAI_CHATGPT_UPLOADS_ENV] = value
      const b = backend()
      const log: string[] = []
      await run(large, b.client, auth, log)
      expect([value, b.puts.length]).toEqual([value, 2])
      expect(media(b.calls[0]!).every((p) => p.file_id)).toBe(true)
      expect(log.join("\n")).not.toContain(OPENAI_CHATGPT_UPLOADS_ENV)
    }
  })

  it("each other value sends no upload request, and all bytes go inline", async () => {
    for (const threshold of [undefined, "0"]) {
      if (threshold === undefined) delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
      else process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = threshold
      for (const value of ["0", "false", "OFF", " no ", "disabled", "2"]) {
        process.env[OPENAI_CHATGPT_UPLOADS_ENV] = value
        const b = backend()
        const log: string[] = []
        expect(await run(large, b.client, auth, log)).toBe("pong")
        expect([threshold, value, b.seen]).toEqual([threshold, value, []])
        expect(b.calls.map(media)).toEqual([inline])
        // Only an unknown value writes a debug line, and the line does not show it.
        const notices = log.filter((line) => line.includes(OPENAI_CHATGPT_UPLOADS_ENV))
        const unknown = value === "disabled" || value === "2"
        expect(notices).toEqual(
          unknown
            ? [`files.upload.env=${OPENAI_CHATGPT_UPLOADS_ENV}: unknown value, uploads are off`]
            : [],
        )
      }
    }
  })

  it("the opt-out also applies to an id that is in the cache", async () => {
    const b = backend()
    await run(reqWith(image()), b.client)
    process.env[OPENAI_CHATGPT_UPLOADS_ENV] = "0"
    await run(reqWith(image()), b.client)
    expect(b.calls.map(media)).toEqual([[fileId("file_up1")], [INLINE]])
  })

  it("the API key does not read the variable", async () => {
    process.env[OPENAI_CHATGPT_UPLOADS_ENV] = "0"
    const b = backend()
    const client: NetworkClient = {
      request: (r) =>
        r.url === FILES_URL
          ? Promise.resolve(Response.json({ id: "file-key1" }) as unknown as NetworkResponse)
          : b.client.request(r),
    }
    await run(reqWith(image()), client, { kind: "api-key", key: "sk-1" })
    expect(media(b.calls[0]!)).toEqual([fileId("file-key1")])
  })
})

describe("adapter run(): upload with the ChatGPT login", () => {
  it("uploads one time, and a new token of the same account keeps the id", async () => {
    const b = backend()
    const req = reqWith(image())
    const before = structuredClone(req)
    const log: string[] = []
    expect(await run(req, b.client, auth, log)).toBe("pong")
    await run(req, b.client, login("acct-1", "oat-secret-2"), log)
    expect(b.seen).toEqual(STEPS)
    expect(b.calls.map(media)).toEqual([[fileId("file_up1")], [fileId("file_up1")]])
    expect(Buffer.from(b.puts[0]!.bytes).toString("base64")).toBe(DATA)
    expect(req).toEqual(before)
    expect(log.join("\n")).not.toContain(SIGNATURE)
  })

  it("never uses an id of one account, or of the API key, for a different one", async () => {
    const b = backend()
    const keyUploads: NetworkRequestInput[] = []
    const client: NetworkClient = {
      request(r) {
        if (r.url !== FILES_URL) return b.client.request(r)
        keyUploads.push(r)
        return Promise.resolve(Response.json({ id: "file-key1" }) as unknown as NetworkResponse)
      },
    }
    const apiKey: ProviderAuth = { kind: "api-key", key: "acct-1" }
    for (const a of [auth, login("acct-2"), apiKey, auth, apiKey]) {
      await run(reqWith(image()), client, a)
    }
    expect(b.calls.map((c) => media(c)[0]!.file_id)).toEqual([
      "file_up1",
      "file_up2",
      "file-key1",
      "file_up1",
      "file-key1",
    ])
    expect(b.posts.map((r) => r.headers!["ChatGPT-Account-ID"])).toEqual([
      "acct-1",
      "acct-1",
      "acct-2",
      "acct-2",
    ])
    expect(keyUploads.length).toBe(1)
  })

  it("two users of one account do not share an id, and a new token keeps it", async () => {
    const jwt = (claims: object, n: number): string =>
      ["h", Buffer.from(JSON.stringify(claims)).toString("base64url"), `s${n}`].join(".")
    const user = (id: string, n: number, claim = "chatgpt_user_id") =>
      login("acct-1", jwt({ exp: n, "https://api.openai.com/auth": { [claim]: id } }, n))
    const b = backend()
    for (const a of [
      user("user-1", 1),
      user("user-2", 2),
      user("user-1", 3),
      user("user-2", 4, "user_id"),
      // No user id in the token: only the account is the identity.
      login("acct-1", jwt({ exp: 1 }, 5)),
      login("acct-1", "opaque"),
      login("acct-1", "a.!!.c"),
    ]) {
      await run(reqWith(image()), b.client, a)
    }
    expect(b.calls.map((c) => media(c)[0]!.file_id)).toEqual([
      "file_up1",
      "file_up2",
      "file_up1",
      "file_up2",
      "file_up3",
      "file_up3",
      "file_up3",
    ])
  })

  it("sends a tool image as input_image.file_id", async () => {
    const b = backend()
    const req: CanonicalRequest = {
      modelId: MODEL,
      messages: [
        { role: "user", content: [{ type: "text", text: "take a screenshot" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Shot", input: {} }] },
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "c1", content: [image()] } as CanonicalBlock],
        },
      ],
    }
    await run(req, b.client)
    expect(media(b.calls[0]!)).toEqual([fileId("file_up1")])
    expect(b.calls[0]!.body as string).not.toContain(DATA)
  })

  it("follows the default rule: no upload below the total", async () => {
    delete process.env[OPENAI_UPLOAD_THRESHOLD_ENV]
    const b = backend()
    const half = OPENAI_UPLOAD_MIN_TOTAL_BYTES / 2
    await run(reqWith(image(b64(half)), image(b64(half - 1, 2))), b.client)
    expect(b.seen).toEqual([])
    expect(media(b.calls[0]!).every((p) => p.image_url)).toBe(true)
    await run(reqWith(image(b64(half)), image(b64(half, 2))), b.client)
    expect(b.puts.length).toBe(2)
    expect(new Set(media(b.calls[1]!).map((p) => p.file_id))).toEqual(
      new Set(["file_up1", "file_up2"]),
    )
  })

  it("a login with a different host or with no account stays inline", async () => {
    const b = backend()
    const custom = { ...auth, baseUrl: "https://proxy.test/backend-api/codex" }
    for (const a of [custom, login(undefined)]) await run(reqWith(image()), b.client, a)
    expect(b.seen).toEqual([])
    expect(b.calls.map(media)).toEqual([[INLINE], [INLINE]])
    expect(b.calls[0]!.url).toBe("https://proxy.test/backend-api/codex/responses")
  })

  it("a failure in step 1 or 3 goes inline, and the next turn uploads again", async () => {
    for (const step of ["create", "finalize"]) {
      for (const fail of [
        { status: 401, body: TOKEN },
        { status: 500, body: UPLOAD_URL },
        new Error(`reset ${UPLOAD_URL} ${TOKEN}`),
      ]) {
        _resetMediaUploadCacheForTest()
        const b = backend({ [step]: (n: number) => (n === 1 ? fail : undefined) })
        const log: string[] = []
        expect(await run(reqWith(image()), b.client, auth, log)).toBe("pong")
        expect(media(b.calls[0]!)).toEqual([INLINE])
        expect(log.join("\n")).toContain("files.upload.error=")
        expect(log.join("\n")).not.toContain(SIGNATURE)
        expect(log.join("\n")).not.toContain(TOKEN)
        await run(reqWith(image()), b.client)
        expect(media(b.calls[1]!)).toEqual([fileId("file_up2")])
      }
    }
  })

  it("a failure of the service pauses the uploads of the login for 5 minutes", async () => {
    const cases: [StepName, Answer][] = [
      ["create", { status: 403, body: "<html>" }],
      ["create", { status: 404 }],
      ["create", { status: 429 }],
      ["put", { status: 403, body: UPLOAD_URL }],
      ["put", { status: 503 }],
      ["put", new Error(`reset ${UPLOAD_URL}`)],
      ["finalize", { status: 429 }],
    ]
    for (const [step, fail] of cases) {
      _resetMediaUploadCacheForTest()
      let now = 0
      _setUploadClockForTest({ now: () => now, after: () => () => {} })
      const b = backend({ [step]: (n: number) => (n === 1 ? fail : undefined) })
      const log: string[] = []
      expect(await run(reqWith(image()), b.client, auth, log)).toBe("pong")
      const sent = b.seen.length
      now = OPENAI_UPLOAD_PAUSE_MS - 1
      await run(reqWith(image()), b.client, auth, log)
      expect([step, b.seen.length]).toEqual([step, sent])
      expect(b.calls.map(media)).toEqual([[INLINE], [INLINE]])
      expect(log.join("\n")).not.toContain(SIGNATURE)
      // A different login has no pause.
      await run(reqWith(image()), b.client, login("acct-2"))
      expect(media(b.calls[2]!)).toEqual([fileId("file_up2")])
      now = OPENAI_UPLOAD_PAUSE_MS
      await run(reqWith(image()), b.client)
      expect(media(b.calls[3]!)).toEqual([fileId("file_up3")])
    }
  })

  it("one bad file stays inline for good and starts no pause", async () => {
    const cases: [StepName, Answer][] = [
      ["create", { status: 413 }],
      ["create", { status: 400 }],
      ["put", { status: 400 }],
      ["put", { status: 413 }],
      ["finalize", { status: 400 }],
      ["finalize", { body: { status: "error" } }],
    ]
    for (const [step, fail] of cases) {
      _resetMediaUploadCacheForTest()
      const b = backend({ [step]: (n: number) => (n === 1 ? fail : undefined) })
      await run(reqWith(image()), b.client)
      await run(reqWith(image(), image(b64(500, 9))), b.client)
      expect(media(b.calls[1]!)).toEqual([INLINE, fileId("file_up2")])
    }
  })
})

describe("adapter run(): time limit and abort with the ChatGPT login", () => {
  for (const step of STEPS) {
    const hang = { [step]: (n: number) => (n === 1 ? ("hang" as const) : undefined) }
    const until = async (b: ReturnType<typeof backend>) => {
      while (b.seen.at(-1) !== step) await Bun.sleep(1)
    }

    it(`${step}: after the limit the turn goes inline, and uploads pause`, async () => {
      let atLimit = (): void => {}
      _setUploadClockForTest({
        now: () => 0,
        after(ms, fire) {
          expect(ms).toBe(OPENAI_UPLOAD_TIME_LIMIT_MS)
          atLimit = fire
          return () => {}
        },
      })
      const b = backend(hang)
      const turn = run(reqWith(image()), b.client)
      await until(b)
      expect(b.calls.length).toBe(0)
      atLimit()
      expect(await turn).toBe("pong")
      const sent = b.seen.length
      // A new token of the same account does not end the pause.
      await run(reqWith(image()), b.client, login("acct-1", "oat-secret-2"))
      expect(b.seen.length).toBe(sent)
      expect(b.calls.map(media)).toEqual([[INLINE], [INLINE]])
    })

    it(`${step}: a user abort throws, and the next turn uploads again`, async () => {
      const b = backend(hang)
      const ac = new AbortController()
      const turn = caught(run({ ...reqWith(image()), signal: ac.signal }, b.client))
      await until(b)
      ac.abort()
      expect((await turn)?.name).toBe("AbortError")
      expect(b.calls.length).toBe(0)
      await run(reqWith(image()), b.client)
      expect(media(b.calls[0]!)).toEqual([fileId("file_up2")])
    })
  }
})

describe("adapter run(): missing file with the ChatGPT login", () => {
  const other = b64(500, 9)

  it("by HTTP: one retry with all files inline, and the next turn uploads again", async () => {
    const b = backend({ model: (n) => (n === 1 ? missing : undefined) })
    const req = reqWith(image(), image(other))
    expect(await run(req, b.client)).toBe("pong")
    expect(b.calls.length).toBe(2)
    expect(media(b.calls[0]!).every((p) => p.file_id)).toBe(true)
    expect(media(b.calls[1]!)).toEqual([
      INLINE,
      { type: "input_image", image_url: `data:image/png;base64,${other}` },
    ])
    await run(req, b.client)
    expect(b.puts.length).toBe(4)
  })

  it("the same answer after the inline retry throws, with no more requests", async () => {
    const b = backend({ model: () => missing })
    const err = await caught(run(reqWith(image()), b.client))
    expect(err?.message).toContain("OpenAI Responses API 400")
    expect(b.calls.length).toBe(2)
  })

  it("a different 400, or this answer with no uploaded file, does not retry", async () => {
    const bad = JSON.stringify({ error: { ...MISSING, message: "Invalid value", param: "input" } })
    const b = backend({ model: () => ({ status: 400, body: bad }) })
    expect(await caught(run(reqWith(image()), b.client))).toBeDefined()
    expect(b.calls.length).toBe(1)
    process.env[OPENAI_UPLOAD_THRESHOLD_ENV] = "5000"
    const inline = backend({ model: () => missing })
    expect(await caught(run(reqWith(image()), inline.client))).toBeDefined()
    expect(inline.calls.length).toBe(1)
  })

  it("the API key does not use the rule of the ChatGPT backend", async () => {
    const b = backend({ model: () => missing })
    const client: NetworkClient = {
      request: (r) =>
        r.url === FILES_URL
          ? Promise.resolve(Response.json({ id: "file-key1" }) as unknown as NetworkResponse)
          : b.client.request(r),
    }
    const apiKey: ProviderAuth = { kind: "api-key", key: "sk-1" }
    expect(await caught(run(reqWith(image()), client, apiKey))).toBeDefined()
    expect(b.calls.map(media)).toEqual([[fileId("file-key1")]])
  })

  it("with the WebSocket: an error event leads to an inline retry by HTTP", async () => {
    process.env[OPENAI_WEBSOCKET_ENV] = "1"
    const b = backend()
    const fake = new FakeClient()
    fake.steps.push(rejected(400, MISSING))
    const client: NetworkClient = {
      webSockets: fake.webSockets,
      request: (r) => (r.url.startsWith(CHATGPT_FILES_URL) ? b.client.request(r) : fake.request(r)),
    }
    await run(reqWith(image()), client)
    expect(b.seen).toEqual(STEPS)
    expect(fake.sent.map((r) => r.protocol === "ws")).toEqual([true, false])
    expect(media(fake.sent[0]!)).toEqual([fileId("file_up1")])
    expect(media(fake.sent[1]!)).toEqual([INLINE])
  })

  it("with the WebSocket: a close before the first event also ends inline", async () => {
    process.env[OPENAI_WEBSOCKET_ENV] = "1"
    const b = backend({ model: (n) => (n === 1 ? missing : undefined) })
    const fake = new FakeClient()
    fake.steps.push({ fail: "ws_closed_before_event" })
    const client: NetworkClient = {
      webSockets: fake.webSockets,
      request: (r) => (r.protocol === "ws" ? fake.request(r) : b.client.request(r)),
    }
    expect(await run(reqWith(image()), client)).toBe("pong")
    expect(fake.sent.length).toBe(1)
    expect(b.calls.map(media)).toEqual([[fileId("file_up1")], [INLINE]])
  })
})

/** The live event for a file that the backend cannot load (2027-01-01), after HTTP 200. */
const UNLOADABLE = {
  type: "error",
  error: {
    message: "Invalid input: Unable to load `file_id` in input content.",
    type: "invalid_request_error",
    param: "input",
    code: null,
  },
}
const CREATED = { type: "response.created", response: { id: "resp_1", model: MODEL } }
const sse = (...events: object[]) => ({
  body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
})

describe("adapter run(): a file that the backend cannot load", () => {
  const types = async (...args: Parameters<typeof eventsOf>): Promise<string[]> => {
    const out: string[] = []
    for await (const ev of eventsOf(...args)) out.push(ev.type)
    return out
  }

  it("as the first event: sends all inline one time, and the caller sees only the good reply", async () => {
    const good = await types(reqWith(), backend().client)
    for (const before of [[], [{ type: "codex.rate_limits" }, { type: "response.queued" }]]) {
      _resetMediaUploadCacheForTest()
      const b = backend({ model: (n) => (n === 1 ? sse(...before, UNLOADABLE) : undefined) })
      const req = reqWith(image(), image(b64(500, 9)))
      expect(await types(req, b.client)).toEqual(good)
      expect(b.calls.length).toBe(2)
      expect(media(b.calls[0]!).every((p) => p.file_id)).toBe(true)
      expect(media(b.calls[1]!).every((p) => p.image_url)).toBe(true)
      // The next turn does not use the old ids.
      await run(req, b.client)
      const ids = media(b.calls[2]!).map((p) => p.file_id)
      expect(new Set(ids)).toEqual(new Set(["file_up3", "file_up4"]))
    }
  })

  it("after an event went out: the error goes on, and the next turn uploads again", async () => {
    const b = backend({ model: (n) => (n === 1 ? sse(CREATED, UNLOADABLE) : undefined) })
    expect(await types(reqWith(image()), b.client)).toEqual(["message_start", "stream_error"])
    expect(b.calls.length).toBe(1)
    await run(reqWith(image()), b.client)
    expect(media(b.calls[1]!)).toEqual([fileId("file_up2")])
  })

  it("the inline request throws its own HTTP error, and a second event goes on", async () => {
    const busy = backend({
      model: (n) => (n === 1 ? sse(UNLOADABLE) : { status: 503, body: "busy" }),
    })
    const err = await caught(run(reqWith(image()), busy.client))
    expect(err?.message).toBe("OpenAI Responses API 503: busy")
    const b = backend({ model: () => sse(UNLOADABLE) })
    expect(await types(reqWith(image()), b.client)).toEqual(["stream_error"])
    expect(b.calls.length).toBe(2)
  })

  it("a different error event does not retry and keeps the ids", async () => {
    const other = { type: "error", error: { message: "Invalid input", param: "input" } }
    const b = backend({ model: (n) => (n === 1 ? sse(other) : undefined) })
    expect(await types(reqWith(image()), b.client)).toEqual(["stream_error"])
    await run(reqWith(image()), b.client)
    expect(b.calls.map(media)).toEqual([[fileId("file_up1")], [fileId("file_up1")]])
  })

  it("with no uploaded id, or with the API key, the event goes to the caller", async () => {
    const b = backend({ model: () => sse(UNLOADABLE) })
    const client: NetworkClient = {
      request: (r) =>
        r.url === FILES_URL
          ? Promise.resolve(Response.json({ id: "file-key1" }) as unknown as NetworkResponse)
          : b.client.request(r),
    }
    const apiKey: ProviderAuth = { kind: "api-key", key: "sk-1" }
    for (const [req, a] of [
      [reqWith(), auth],
      [reqWith(), apiKey],
      [reqWith(image()), apiKey],
    ] as const) {
      expect(await types(req, client, a)).toEqual(["stream_error"])
    }
    expect(b.calls.length).toBe(3)
  })

  it("holds back no event, with and without uploaded ids", async () => {
    for (const req of [reqWith(), reqWith(image())]) {
      const b = backend()
      let body!: ReadableStreamDefaultController<Uint8Array>
      const push = (...events: object[]) =>
        body.enqueue(new TextEncoder().encode(sse(...events).body))
      const client: NetworkClient = {
        async request(r) {
          if (r.url.startsWith(CHATGPT_FILES_URL)) return b.client.request(r)
          const stream = new ReadableStream<Uint8Array>({ start: (c) => void (body = c) })
          push(CREATED)
          return new Response(stream) as unknown as NetworkResponse
        },
      }
      const events = eventsOf(req, client)
      // Each event arrives while the stream is open and has no later event.
      expect((await events.next()).value?.type).toBe("message_start")
      const part = { item_id: "m", output_index: 0, content_index: 0 }
      push({
        type: "response.content_part.added",
        ...part,
        part: { type: "output_text", text: "" },
      })
      expect((await events.next()).value?.type).toBe("text_start")
      push({ type: "response.output_text.delta", ...part, delta: "hi" })
      expect((await events.next()).value).toMatchObject({ type: "text_delta", text: "hi" })
      body.close()
      for await (const _ of events) {
        // drain
      }
    }
  })

  it("with the WebSocket: full, delta and late event all recover", async () => {
    process.env[OPENAI_WEBSOCKET_ENV] = "1"
    const setup = (model: Script["model"]) => {
      _resetMediaUploadCacheForTest()
      const b = backend({ model })
      const fake = new FakeClient()
      const client: NetworkClient = {
        webSockets: fake.webSockets,
        request: (r) => (r.protocol === "ws" ? fake.request(r) : b.client.request(r)),
      }
      return { b, fake, client }
    }
    // A full send: the transport makes a 400 from the event.
    const full = setup(undefined)
    full.fake.steps.push({ events: [UNLOADABLE] })
    expect(await run(reqWith(image()), full.client)).toBe("pong")
    expect(full.b.calls.map(media)).toEqual([[INLINE]])

    // A delta: first a full HTTP request with the ids, then all inline.
    const delta = setup((n) => (n === 1 ? sse(UNLOADABLE) : undefined))
    const talk = reqWith(image())
    delta.fake.steps.push({ events: completed("resp_1", []) }, { events: [UNLOADABLE] })
    await run(talk, delta.client)
    talk.messages.push({ role: "user", content: [{ type: "text", text: "sure?" }] })
    expect(await run(talk, delta.client)).toBe("pong")
    expect(delta.fake.ws.map(isDelta)).toEqual([false, true])
    expect(delta.b.calls.map(media)).toEqual([[fileId("file_up1")], [INLINE]])

    // After an event went out: the error goes on, and the next turn has a new id.
    const late = setup(undefined)
    late.fake.steps.push({ events: [CREATED, UNLOADABLE] })
    expect(await types(reqWith(image()), late.client)).toEqual(["message_start", "stream_error"])
    await run(reqWith(image()), late.client)
    expect(media(late.fake.sent.at(-1) ?? late.b.calls[0]!)).toEqual([fileId("file_up2")])
  })
})
