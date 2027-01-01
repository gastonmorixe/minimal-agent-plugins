/**
 * OpenAI Files API client: upload and delete. API key only. The ChatGPT login
 * uses `files-api-chatgpt.ts`.
 *
 * - Upload: `POST /v1/files`, multipart/form-data with the fields `purpose`,
 *   `expires_after[anchor]`, `expires_after[seconds]` and `file`.
 * - Delete: `DELETE /v1/files/{file_id}`.
 *
 * Each file uses `purpose=user_data`. It works for `input_image.file_id` and
 * for `input_file.file_id`. Requests go through the host `NetworkClient`. The
 * multipart body is built by hand because `NetworkRequest.body` is
 * `string | Uint8Array`.
 *
 * Docs: https://developers.openai.com/api/reference/resources/files/methods/create/
 *
 * @module llm/providers/openai/files-api
 */

import { randomBytes } from "node:crypto"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient, NetworkRequestInput } from "@minimal-agent/core/plugin-api/net/types"

import { buildOpenAIHeaders } from "./headers.ts"
import { FILES_URL } from "./wire-constants.ts"

/** The only credential kind that the Files API takes. */
export type FilesApiAuth = Extract<ProviderAuth, { kind: "api-key" }>

/** Dependencies of a Files API call. */
export interface FilesApiDeps {
  auth: FilesApiAuth
  networkClient: NetworkClient
  signal?: AbortSignal
}

/** One file to upload. */
export interface FileUploadInput {
  bytes: Uint8Array
  filename: string
  mimeType: string
  /** Clamped to {@link MIN_EXPIRES_IN_SECONDS}..{@link MAX_EXPIRES_IN_SECONDS}. */
  expiresInSeconds: number
}

/** The fields of the upload answer that the plugin uses. */
export interface OpenAIFileMetadata {
  id: string
  /** Expiry in epoch seconds, when the server gives one. */
  expires_at?: number
}

/** Lowest `expires_after[seconds]` the API accepts (one hour). */
export const MIN_EXPIRES_IN_SECONDS = 3600
/** Highest `expires_after[seconds]` the API accepts (thirty days). */
export const MAX_EXPIRES_IN_SECONDS = 2_592_000

/** Clamp an expiry to the accepted range and round it to whole seconds. */
export function clampExpiresInSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return MAX_EXPIRES_IN_SECONDS
  return Math.min(MAX_EXPIRES_IN_SECONDS, Math.max(MIN_EXPIRES_IN_SECONDS, Math.round(seconds)))
}

/** A non-2xx Files API answer, or a transport failure (`status` 0). */
export class OpenAIFilesError extends Error {
  /** HTTP status, or 0 for a network failure or a bad response body. */
  readonly status: number

  /**
   * Make a Files API error.
   *
   * @param status - HTTP status, or 0 for a transport failure.
   * @param message - Error message, with no key in it.
   * @param options - Standard error options (cause).
   */
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "OpenAIFilesError"
    this.status = status
  }
}

// ---------------------------------------------------------------------------
// Multipart
// ---------------------------------------------------------------------------

/** The multipart body plus the matching `content-type` header value. */
export interface MultipartBody {
  body: Uint8Array
  boundary: string
  contentType: string
}

/**
 * Escape a filename for a `Content-Disposition` quoted string, the way the
 * WHATWG multipart encoder does: `"` to `%22`, CR to `%0D`, LF to `%0A`.
 */
function escapeFilename(name: string): string {
  return name.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A")
}

/**
 * Build the multipart/form-data body of an upload (RFC 7578). The same input
 * and boundary give the same bytes.
 *
 * @param input - The file bytes, filename, MIME type and expiry.
 * @param boundary - The boundary token. A random one is made when absent.
 * @returns The body bytes, the boundary, and the `content-type` header value.
 */
export function buildMultipartBody(input: FileUploadInput, boundary?: string): MultipartBody {
  const b = boundary ?? `----minimal-agent-${randomBytes(12).toString("hex")}`
  const field = (name: string, value: string): string =>
    `--${b}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  const enc = new TextEncoder()
  const head = enc.encode(
    field("purpose", "user_data") +
      field("expires_after[anchor]", "created_at") +
      field("expires_after[seconds]", String(clampExpiresInSeconds(input.expiresInSeconds))) +
      `--${b}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${escapeFilename(input.filename)}"\r\n` +
      `Content-Type: ${input.mimeType}\r\n\r\n`,
  )
  const tail = enc.encode(`\r\n--${b}--\r\n`)
  const body = new Uint8Array(head.length + input.bytes.length + tail.length)
  body.set(head, 0)
  body.set(input.bytes, head.length)
  body.set(tail, head.length + input.bytes.length)
  return { body, boundary: b, contentType: `multipart/form-data; boundary=${b}` }
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/**
 * Headers for a Files API call: the API header set (with organization and
 * project) and no JSON `content-type`.
 */
export function buildFilesHeaders(auth: FilesApiAuth): Record<string, string> {
  const headers = buildOpenAIHeaders({ auth })
  delete headers["content-type"]
  return headers
}

/** Read `error.message` and `error.param` from an OpenAI error body. */
export function parseOpenAIErrorBody(text: string): { message?: string; param?: string } {
  try {
    const { error } = JSON.parse(text) as { error?: { message?: unknown; param?: unknown } }
    return {
      ...(typeof error?.message === "string" && { message: error.message }),
      ...(typeof error?.param === "string" && { param: error.param }),
    }
  } catch {
    return {}
  }
}

/** Remove the key, and each masked form of a key, from an error text. */
function redactKey(text: string, key: string): string {
  return text.replaceAll(key, "[redacted]").replace(/\bsk-[\w*.-]+/g, "[redacted]")
}

/** One request for {@link requestFiles}. */
export interface FilesRequest
  extends Pick<
    NetworkRequestInput,
    "label" | "method" | "url" | "headers" | "body" | "signal" | "capture"
  > {
  networkClient: NetworkClient
  /** Removes the secrets from an error text. */
  redact: (text: string) => string
}

/** Send one request and return the parsed JSON, or throw {@link OpenAIFilesError}. */
export async function requestFiles(call: FilesRequest): Promise<unknown> {
  const { networkClient, redact, ...request } = call
  let response: Awaited<ReturnType<NetworkClient["request"]>>
  try {
    response = await networkClient.request(request)
  } catch (err) {
    const msg = redact(err instanceof Error ? err.message : String(err))
    throw new OpenAIFilesError(0, `OpenAI Files API request failed: ${msg}`, { cause: err })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "")
    const { message } = parseOpenAIErrorBody(text)
    // Redact before the cut. Else a part of a secret at the cut stays.
    const detail = message === undefined ? redact(text).slice(0, 200) : redact(message)
    throw new OpenAIFilesError(response.status, `OpenAI Files API ${response.status}: ${detail}`)
  }
  try {
    return await response.json()
  } catch (err) {
    throw new OpenAIFilesError(0, "OpenAI Files API: response is not JSON", { cause: err })
  }
}

/** Send one request with the API key. */
function callFiles(
  deps: FilesApiDeps,
  label: string,
  method: "POST" | "DELETE",
  url: string,
  multipart?: MultipartBody,
): Promise<unknown> {
  const headers = buildFilesHeaders(deps.auth)
  if (multipart) headers["content-type"] = multipart.contentType
  return requestFiles({
    networkClient: deps.networkClient,
    label,
    method,
    url,
    headers,
    ...(multipart ? { body: multipart.body } : {}),
    signal: deps.signal,
    redact: (text) => redactKey(text, deps.auth.key),
  })
}

/**
 * Upload one file. `POST /v1/files` with a multipart body.
 *
 * @param input - The file bytes, filename, MIME type and expiry.
 * @param deps - Auth, network client, and an optional signal.
 * @returns The file id and its expiry.
 */
export async function uploadOpenAIFile(
  input: FileUploadInput,
  deps: FilesApiDeps,
): Promise<OpenAIFileMetadata> {
  const raw = await callFiles(
    deps,
    "openai.files.upload",
    "POST",
    FILES_URL,
    buildMultipartBody(input),
  )
  const meta = raw as { id?: unknown; expires_at?: unknown } | null
  if (typeof meta?.id !== "string" || meta.id === "") {
    throw new OpenAIFilesError(0, "OpenAI Files API: response has no file id")
  }
  return {
    id: meta.id,
    ...(typeof meta.expires_at === "number" && { expires_at: meta.expires_at }),
  }
}

/**
 * Delete one file. `DELETE /v1/files/{file_id}`.
 *
 * @param id - The file id.
 * @param deps - Auth, network client, and an optional signal.
 */
export async function deleteOpenAIFile(id: string, deps: FilesApiDeps): Promise<void> {
  await callFiles(deps, "openai.files.delete", "DELETE", `${FILES_URL}/${encodeURIComponent(id)}`)
}
