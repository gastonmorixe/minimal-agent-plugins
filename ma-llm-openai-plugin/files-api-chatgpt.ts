/**
 * File upload for the ChatGPT login. It is on by default. The files stay on the
 * ChatGPT account, and we know no call that deletes them. To opt out, see
 * `OPENAI_CHATGPT_UPLOADS_ENV` in `media-upload.ts`. The public Files API does not take this
 * login, so the upload goes to the ChatGPT backend in 3 steps, as in Codex
 * (`codex-rs/codex-api/src/files.rs`):
 *
 * 1. `POST /backend-api/files` gives a `file_id` and an `upload_url`.
 * 2. `PUT` of the bytes to the `upload_url`, which is on a storage host.
 * 3. `POST /backend-api/files/{file_id}/uploaded` until the status is `success`.
 *    An id with no `success` gives an error in the middle of the reply stream, so
 *    the id is not used before that.
 *
 * Secrets: the credential goes only to `chatgpt.com`. The `upload_url` holds a
 * signature, which lets its owner write the file. So step 2 uses `fetch` and not
 * the host `NetworkClient`: net-dbg and the wire observers of the client record
 * the full URL of each request. No error of this module holds a URL.
 *
 * @module llm/providers/openai/files-api-chatgpt
 */

import { STICKY_INLINE_STATUSES } from "@minimal-agent/core/plugin-api/llm/file-uploads"
import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import { abortableSleep } from "@minimal-agent/core/plugin-api/utils/retry"

import { type FileUploadInput, OpenAIFilesError, requestFiles } from "./files-api.ts"
import { buildOpenAIHeaders } from "./headers.ts"
import { CHATGPT_FILES_URL, CHATGPT_ORIGIN } from "./wire-constants.ts"

/** The credential of a ChatGPT login. */
export type ChatGPTAuth = Extract<ProviderAuth, { kind: "oauth" }>

/** Dependencies of an upload with the ChatGPT login. */
export interface ChatGPTFilesDeps {
  auth: ChatGPTAuth
  networkClient: NetworkClient
  signal?: AbortSignal
}

/**
 * The upload service refused or failed, and not because of one file. The next
 * upload would probably fail too, so the caller pauses the uploads of the login.
 * The status is 0, because core stops all uploads for good after a 403 or 404.
 */
export class ChatGPTUploadsUnavailable extends OpenAIFilesError {
  /**
   * Make the error.
   *
   * @param message - Error message, with no secret in it.
   */
  constructor(message: string) {
    super(0, message)
    this.name = "ChatGPTUploadsUnavailable"
  }
}

/** Wait between two requests of step 3, the same as Codex. */
const FINALIZE_RETRY_MS = 250
/** Most requests of step 3: 20 s of waits, the time limit of all uploads. */
const FINALIZE_MAX_TRIES = 80

/**
 * The ChatGPT account id of a login that can upload files, or undefined. A login
 * with a base URL on a different host gets no upload, because its credential and
 * its files do not belong to `chatgpt.com`.
 */
export function chatGPTFilesAccount(auth: ChatGPTAuth): string | undefined {
  if (!auth.baseUrl || !URL.canParse(auth.baseUrl)) return undefined
  if (new URL(auth.baseUrl).origin !== CHATGPT_ORIGIN) return undefined
  const header = Object.entries(auth.headers ?? {}).find(
    ([name]) => name.toLowerCase() === "chatgpt-account-id",
  )
  return header?.[1].trim() || undefined
}

/**
 * The ChatGPT user id in the access token, or undefined. It is the claim that
 * `auth.ts` reads from the id token. Codex also reads the membership id from the
 * access token. All of them stay the same after a token refresh.
 */
export function chatGPTUserId(auth: ChatGPTAuth): string | undefined {
  try {
    const payload = Buffer.from(auth.token.split(".")[1] ?? "", "base64url").toString("utf8")
    const claims = (JSON.parse(payload) as Record<string, unknown> | null)?.[
      "https://api.openai.com/auth"
    ] as Record<string, unknown> | null | undefined
    const ids = [claims?.chatgpt_user_id, claims?.user_id, claims?.chatgpt_account_user_id]
    return ids.find((id): id is string => typeof id === "string" && id !== "")
  } catch {
    return undefined
  }
}

/**
 * The error of a request to `chatgpt.com`, for core and for the pause.
 *
 * - 429, and 403 or 404 in step 1: the service refuses uploads now. Pause.
 * - 401: possibly only an expired token. The host refreshes it for the model call.
 * - 403 or 404 in step 3: about one file.
 *
 * It makes a new error with no `cause`, because a raw error can hold a secret.
 */
function backendError(err: unknown, step: "create" | "finalize"): unknown {
  if (!(err instanceof OpenAIFilesError)) return err
  const { status, message } = err
  const refused = status === 403 || status === 404
  if (status === 429 || (step === "create" && refused)) {
    return new ChatGPTUploadsUnavailable(message)
  }
  return new OpenAIFilesError(status === 401 || refused ? 0 : status, message)
}

/** Send one JSON request with the credential to `chatgpt.com`. */
async function callBackend(
  deps: ChatGPTFilesDeps,
  step: "create" | "finalize",
  url: string,
  body: object,
): Promise<Record<string, unknown>> {
  const raw = await requestFiles({
    networkClient: deps.networkClient,
    signal: deps.signal,
    label: `openai.chatgpt.${step}.files.upload`,
    method: "POST",
    url,
    headers: buildOpenAIHeaders({ auth: deps.auth }),
    body: JSON.stringify(body),
    // The answers hold a signed URL, so no capture can keep them.
    capture: { responseBody: false },
    redact: (text) =>
      text.replaceAll(deps.auth.token, "[redacted]").replace(/\bhttps?:\/\/\S+/gi, "[url]"),
  }).catch((err: unknown) => {
    throw backendError(err, step)
  })
  return (raw ?? {}) as Record<string, unknown>
}

/** Step 2: send the bytes to the storage host, with no credential. */
async function putBytes(
  uploadUrl: unknown,
  uploadHeaders: unknown,
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<void> {
  const url = typeof uploadUrl === "string" && URL.canParse(uploadUrl) ? new URL(uploadUrl) : null
  if (url?.protocol !== "https:") {
    throw new OpenAIFilesError(0, "ChatGPT file upload: the upload URL is not an https URL")
  }
  const headers: Record<string, string> = { "x-ms-blob-type": "BlockBlob" }
  for (const [name, value] of Object.entries(uploadHeaders ?? {})) {
    if (typeof value === "string") headers[name.toLowerCase()] = value
  }
  let response: Response
  try {
    response = await fetch(url, {
      method: "PUT",
      headers,
      body: bytes as Uint8Array<ArrayBuffer>,
      signal,
      redirect: "error",
    })
  } catch {
    // No message and no `cause`: an error of `fetch` can hold the URL.
    throw new ChatGPTUploadsUnavailable(
      "ChatGPT file upload: the request to the storage host failed",
    )
  }
  await response.body?.cancel().catch(() => {})
  if (!response.ok) {
    const { status } = response
    const message = `ChatGPT file upload: storage host status ${status}`
    // 400, 413 and 415 are about this file. Core then keeps it inline.
    throw STICKY_INLINE_STATUSES.has(status)
      ? new OpenAIFilesError(status, message)
      : new ChatGPTUploadsUnavailable(message)
  }
}

/** Step 3: tell the backend that the bytes are there, and wait until it is ready. */
async function finalize(deps: ChatGPTFilesDeps, id: string, body: object): Promise<void> {
  const url = `${CHATGPT_FILES_URL}/${encodeURIComponent(id)}/uploaded`
  for (let tries = 1; tries <= FINALIZE_MAX_TRIES; tries++) {
    const answer = await callBackend(deps, "finalize", url, body)
    if (answer.status === "success") return
    if (answer.status !== "retry") {
      // `error` is about this file, and 400 makes core keep it inline for good.
      // For a status that we do not know, a later turn tries again.
      const refused = answer.status === "error"
      throw new OpenAIFilesError(
        refused ? 400 : 0,
        `ChatGPT file upload: the backend ${refused ? "refused the file" : "gave an unknown status"}`,
      )
    }
    await abortableSleep(FINALIZE_RETRY_MS, deps.signal)
  }
  throw new OpenAIFilesError(0, "ChatGPT file upload: the file is not ready")
}

/**
 * Upload one file with the ChatGPT login. It throws
 * {@link ChatGPTUploadsUnavailable} when the next upload would probably fail too,
 * else {@link OpenAIFilesError}.
 *
 * @param input - The file bytes, filename and MIME type. The backend takes no expiry.
 * @param deps - Auth, network client, and an optional signal.
 * @returns The file id.
 */
export async function uploadChatGPTFile(
  input: Pick<FileUploadInput, "bytes" | "filename">,
  deps: ChatGPTFilesDeps,
): Promise<{ id: string }> {
  const create = { file_name: input.filename, file_size: input.bytes.length, use_case: "codex" }
  const made = await callBackend(deps, "create", CHATGPT_FILES_URL, create)
  const id = made.file_id
  if (typeof id !== "string" || id === "") {
    throw new OpenAIFilesError(0, "ChatGPT file upload: the answer has no file id")
  }
  await putBytes(made.upload_url, made.upload_headers, input.bytes, deps.signal)
  // Codex sends the create request again when the backend asks for it.
  const body = made.pdf_c2pa_reservation === true ? { pdf_c2pa_create_request: create } : {}
  await finalize(deps, id, body)
  return { id }
}
