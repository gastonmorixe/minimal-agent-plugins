/**
 * Files API client and file store: multipart bytes, request shape, headers,
 * error mapping, file names and the missing-file check. No network: a fake
 * NetworkClient records each request.
 *
 * @module llm-openai/files-api.test
 */

import { describe, expect, it } from "bun:test"

import type { CanonicalBlock } from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import {
  createFileUploadCache,
  prepareFileUploads,
} from "@minimal-agent/core/plugin-api/llm/file-uploads"
import type {
  NetworkClient,
  NetworkRequest,
  NetworkResponse,
} from "@minimal-agent/core/plugin-api/net/types"

import {
  buildFilesHeaders,
  buildMultipartBody,
  clampExpiresInSeconds,
  deleteOpenAIFile,
  type FilesApiAuth,
  MAX_EXPIRES_IN_SECONDS,
  MIN_EXPIRES_IN_SECONDS,
  OpenAIFilesError,
  uploadOpenAIFile,
} from "./files-api.ts"
import {
  createOpenAIFileStore,
  credentialIdentity,
  isMissingFileError,
  OPENAI_UPLOAD_MIN_ITEM_BYTES,
  OPENAI_UPLOAD_MIN_TOTAL_BYTES,
  OPENAI_UPLOAD_THRESHOLD_ENV,
  uploadCandidateSizes,
  uploadFilename,
  uploadThresholdFromEnv,
} from "./media-upload.ts"
import { OPENAI_USER_AGENT } from "./wire-constants.ts"

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

const META = {
  object: "file",
  id: "file-abc123",
  purpose: "user_data",
  filename: "a.txt",
  bytes: 5,
  created_at: 1_798_756_584,
  expires_at: 1_798_842_984,
  status: "processed",
}

/** A fake client that answers every request with one status and body, or throws. */
function fake(status: number, body: unknown, fail?: Error) {
  const seen: NetworkRequest[] = []
  const client = {
    request: async (r: NetworkRequest): Promise<NetworkResponse> => {
      seen.push(r)
      if (fail) throw fail
      const text = typeof body === "string" ? body : JSON.stringify(body)
      return {
        ok: status < 300,
        status,
        headers: new Headers(),
        text: async () => text,
        json: async () => JSON.parse(text),
      } as unknown as NetworkResponse
    },
  } as NetworkClient
  return { client, seen }
}

const KEY = "sk-test-secret-1"
const auth: FilesApiAuth = { kind: "api-key", key: KEY }
const input = {
  bytes: new TextEncoder().encode("hello"),
  filename: "a.txt",
  mimeType: "text/plain",
  expiresInSeconds: 86_400,
}

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => undefined,
    (e: unknown) => e,
  )

describe("buildMultipartBody", () => {
  it("builds the exact bytes: purpose, expires_after, then the file", () => {
    const mp = buildMultipartBody(input, "B")
    expect(mp.contentType).toBe("multipart/form-data; boundary=B")
    expect(new TextDecoder().decode(mp.body)).toBe(
      '--B\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nuser_data\r\n' +
        '--B\r\nContent-Disposition: form-data; name="expires_after[anchor]"\r\n\r\ncreated_at\r\n' +
        '--B\r\nContent-Disposition: form-data; name="expires_after[seconds]"\r\n\r\n86400\r\n' +
        '--B\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n' +
        "Content-Type: text/plain\r\n\r\nhello\r\n--B--\r\n",
    )
  })

  it("keeps binary bytes unchanged and escapes the filename", () => {
    const bytes = new Uint8Array([0, 255, 13, 10, 45, 45])
    const mp = buildMultipartBody(
      { ...input, bytes, filename: 'a"b\r\n.png', mimeType: "image/png" },
      "X",
    )
    expect(new TextDecoder("latin1").decode(mp.body)).toContain('filename="a%22b%0D%0A.png"')
    const start = mp.body.length - "\r\n--X--\r\n".length - bytes.length
    expect(Array.from(mp.body.slice(start, start + bytes.length))).toEqual(Array.from(bytes))
  })

  it("makes a random boundary and parses back with the platform reader", async () => {
    const mp = buildMultipartBody(input)
    expect(mp.boundary).toMatch(/^----minimal-agent-[0-9a-f]{24}$/)
    expect(buildMultipartBody(input).boundary).not.toBe(mp.boundary)
    const form = await new Response(mp.body as Uint8Array<ArrayBuffer>, {
      headers: { "content-type": mp.contentType },
    }).formData()
    expect(form.get("purpose")).toBe("user_data")
    expect(form.get("expires_after[anchor]")).toBe("created_at")
    expect(form.get("expires_after[seconds]")).toBe("86400")
    const file = form.get("file") as File
    expect(file.name).toBe("a.txt")
    expect(await file.text()).toBe("hello")
  })

  it("clamps the expiry to 3600..2592000 seconds", () => {
    expect(MIN_EXPIRES_IN_SECONDS).toBe(3600)
    expect(MAX_EXPIRES_IN_SECONDS).toBe(2_592_000)
    expect(clampExpiresInSeconds(10)).toBe(3600)
    expect(clampExpiresInSeconds(1e12)).toBe(2_592_000)
    expect(clampExpiresInSeconds(7200.4)).toBe(7200)
  })
})

describe("uploadOpenAIFile / deleteOpenAIFile", () => {
  it("POSTs multipart to /v1/files with no JSON content type", async () => {
    const { client, seen } = fake(200, META)
    const meta = await uploadOpenAIFile(input, {
      auth: { ...auth, organization: "org-1", project: "proj-1" },
      networkClient: client,
    })
    expect(meta).toEqual({ id: "file-abc123", expires_at: 1_798_842_984 })
    const r = seen[0]!
    expect(r.method).toBe("POST")
    expect(r.url).toBe("https://api.openai.com/v1/files")
    const h = r.headers ?? {}
    expect(h["authorization"]).toBe(`Bearer ${KEY}`)
    expect(h["openai-organization"]).toBe("org-1")
    expect(h["openai-project"]).toBe("proj-1")
    expect(h["user-agent"]).toBe(OPENAI_USER_AGENT)
    const types = Object.entries(h).filter(([k]) => k.toLowerCase() === "content-type")
    expect(types.length).toBe(1)
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(types[0]![1])?.[1]
    expect(new TextDecoder().decode(r.body as Uint8Array)).toContain(`--${boundary}--\r\n`)
  })

  it("DELETEs by id with no body and no content type", async () => {
    const { client, seen } = fake(200, { id: META.id, object: "file", deleted: true })
    await deleteOpenAIFile(META.id, { auth, networkClient: client })
    expect(seen[0]!.method).toBe("DELETE")
    expect(seen[0]!.url).toBe(`https://api.openai.com/v1/files/${META.id}`)
    expect(seen[0]!.body).toBeUndefined()
    expect(buildFilesHeaders(auth)["content-type"]).toBeUndefined()
    expect(seen[0]!.headers?.["content-type"]).toBeUndefined()
  })

  it("maps a non-2xx answer to OpenAIFilesError and removes the key", async () => {
    const message = `Incorrect API key provided: ${KEY}, also seen as sk-test-****et-1.`
    const { client } = fake(401, { error: { type: "invalid_request_error", message } })
    const err = (await caught(
      uploadOpenAIFile(input, { auth, networkClient: client }),
    )) as OpenAIFilesError
    expect(err).toBeInstanceOf(OpenAIFilesError)
    expect(err.status).toBe(401)
    expect(err.message).toContain("Incorrect API key provided")
    expect(err.message).not.toContain("sk-test")
  })

  it("removes a key that is at the cut of a long error text", async () => {
    const { client } = fake(502, "x".repeat(190) + KEY + "y".repeat(50))
    const err = (await caught(
      uploadOpenAIFile(input, { auth, networkClient: client }),
    )) as OpenAIFilesError
    expect(err.message).not.toContain("sk-")
  })

  it("maps a transport failure, a bad JSON body and a missing id to status 0", async () => {
    const cases = [
      fake(200, META, new Error(`ECONNRESET ${KEY}`)),
      fake(200, "<html>"),
      fake(200, { object: "file" }),
    ]
    for (const { client } of cases) {
      const err = (await caught(
        uploadOpenAIFile(input, { auth, networkClient: client }),
      )) as OpenAIFilesError
      expect(err).toBeInstanceOf(OpenAIFilesError)
      expect(err.status).toBe(0)
      expect(err.message).not.toContain(KEY)
    }
  })
})

describe("createOpenAIFileStore", () => {
  const model = {
    surfaceId: "openai-responses",
    capabilities: { modalities: { text: true, image: true, pdf: true } },
  } as unknown as Parameters<typeof createOpenAIFileStore>[0]

  it("accepts the input types of the model only", () => {
    const store = createOpenAIFileStore(model, { auth, networkClient: fake(200, META).client })
    for (const m of ["image/png", "IMAGE/JPEG", "application/pdf"]) {
      expect(store.accepts(m, "x")).toBe(true)
    }
    for (const m of ["audio/mpeg", "video/mp4", "image/bmp", "application/zip"]) {
      expect(store.accepts(m, "x")).toBe(false)
    }
  })

  it("uploads with a clamped expiry and gives expires_at as epoch ms", async () => {
    const { client, seen } = fake(200, META)
    const store = createOpenAIFileStore(model, { auth, networkClient: client })
    const signal = new AbortController().signal
    const out = await store.upload({ ...input, expiresInSeconds: 10, signal })
    expect(out).toEqual({ id: META.id, expiresAt: META.expires_at * 1000 })
    expect(seen[0]!.signal).toBe(signal)
    expect(new TextDecoder().decode(seen[0]!.body as Uint8Array)).toContain("\r\n\r\n3600\r\n")
  })
})

describe("uploadFilename", () => {
  const gen = "ma-0123456789abcdef"

  it("gives a generated name the extension of its type", () => {
    expect(uploadFilename(`${gen}.vndopenxmlformatsofficedocument`, DOCX)).toBe(`${gen}.docx`)
    expect(uploadFilename(`${gen}.markdown`, "text/markdown")).toBe(`${gen}.md`)
    expect(uploadFilename(`${gen}.png`, "image/png")).toBe(`${gen}.png`)
  })

  it("keeps a source name with an extension and completes one without", () => {
    expect(uploadFilename("report.v2.docx", DOCX)).toBe("report.v2.docx")
    expect(uploadFilename("main.ts", "text/plain")).toBe("main.ts")
    expect(uploadFilename("Makefile", "text/plain")).toBe("Makefile.txt")
  })
})

describe("isMissingFileError", () => {
  const body = (message: string, param: string | null = null, code: string | null = null) =>
    JSON.stringify({ error: { message, type: "invalid_request_error", param, code } })
  const used = ["file-abc", "file-def"]

  it("matches a 404 or a 400 that names a used id", () => {
    expect(isMissingFileError(404, body("Files [file-abc] were not found"), used)).toBe(true)
    expect(isMissingFileError(404, body("Files [file-x, file-def] were not found"), used)).toBe(
      true,
    )
    expect(isMissingFileError(400, body("File file-abc is expired"), used)).toBe(true)
  })

  it("matches a 400 with a file_id param", () => {
    const b = body("Invalid value", "input[0].content[1].file_id", "invalid_value")
    expect(isMissingFileError(400, b, used)).toBe(true)
    expect(isMissingFileError(404, b, used)).toBe(false)
  })

  it("does not match other causes", () => {
    const model = body("The model `gpt-x` does not exist", null, "model_not_found")
    expect(isMissingFileError(404, model, used)).toBe(false)
    expect(isMissingFileError(404, body("Files [file-abcd] were not found"), used)).toBe(false)
    expect(isMissingFileError(400, body("bad image", "input[0].content[1]"), used)).toBe(false)
    expect(isMissingFileError(500, body("Files [file-abc] were not found"), used)).toBe(false)
    expect(isMissingFileError(404, "not json", used)).toBe(false)
  })
})

describe("credentialIdentity and threshold", () => {
  it("hashes the key, organization and project", () => {
    const ids = [
      credentialIdentity(auth),
      credentialIdentity({ ...auth, key: "sk-other" }),
      credentialIdentity({ ...auth, organization: "o" }),
      credentialIdentity({ ...auth, project: "o" }),
    ]
    expect(new Set(ids).size).toBe(4)
    expect(credentialIdentity({ ...auth })).toBe(ids[0]!)
    expect(ids.join(" ")).not.toContain("sk-")
  })

  it("reads a non-negative integer from the env, else gives undefined", () => {
    const read = (v: string) => uploadThresholdFromEnv({ [OPENAI_UPLOAD_THRESHOLD_ENV]: v })
    expect(OPENAI_UPLOAD_THRESHOLD_ENV).toBe("MINIMAL_AGENT_FILES_API_THRESHOLD_BYTES")
    expect(OPENAI_UPLOAD_MIN_TOTAL_BYTES).toBe(4 * 1024 * 1024)
    expect(OPENAI_UPLOAD_MIN_ITEM_BYTES).toBe(100 * 1024)
    expect(uploadThresholdFromEnv({})).toBeUndefined()
    expect(read("0")).toBe(0)
    expect(read(" 1048576 ")).toBe(1_048_576)
    for (const v of ["", "-1", "1.5", "10kb", "99999999999999999999"]) {
      expect(read(v)).toBeUndefined()
    }
  })
})

describe("uploadCandidateSizes", () => {
  const data = (n: number): string => Buffer.alloc(n, n).toString("base64")
  const image = (n: number, mediaType = "image/png"): CanonicalBlock => ({
    type: "image",
    source: { kind: "base64", mediaType, data: data(n) },
  })
  const blocks: CanonicalBlock[] = [
    image(100),
    image(101, "IMAGE/JPEG"),
    image(102, "image/bmp"),
    { type: "file", source: { kind: "base64", mediaType: "application/pdf", data: data(103) } },
    { type: "audio", source: { kind: "base64", format: "wav", data: data(104) } },
    { type: "video", source: { kind: "base64", mediaType: "video/mp4", data: data(105) } },
    { type: "image", source: { kind: "url", url: "https://x.test/a.png" } },
    { type: "image", source: { kind: "file_id", fileId: "file-old" } },
    { type: "text", text: "hi" },
    {
      type: "tool_result",
      toolUseId: "c1",
      content: [{ type: "text", text: "done" }, image(106)],
    } as CanonicalBlock,
  ]
  const req = { modelId: "m", messages: [{ role: "user" as const, content: blocks }] }

  it("finds the same items as prepareFileUploads", async () => {
    const some = new Set(["image/png", "image/jpeg", "application/pdf"])
    const cases: [(mime: string) => boolean, number[]][] = [
      [(m) => some.has(m), [100, 101, 103, 106]],
      [() => true, [100, 101, 102, 103, 104, 105, 106]],
      [(m) => m === "audio/wav", [104]],
    ]
    for (const [accepts, expected] of cases) {
      const uploaded: number[] = []
      await prepareFileUploads(
        req,
        {
          id: "fake",
          accepts,
          upload: async ({ bytes }) => ({ id: `file-${uploaded.push(bytes.length)}` }),
          delete: async () => {},
        },
        { credential: "c", cache: createFileUploadCache() },
      )
      expect(uploaded).toEqual(expected)
      expect(uploadCandidateSizes(req, accepts)).toEqual(expected)
    }
  })

  it("counts a repeated item each time", () => {
    const twice = { messages: [{ role: "user" as const, content: [image(100), image(100)] }] }
    expect(uploadCandidateSizes(twice, () => true)).toEqual([100, 100])
  })
})
