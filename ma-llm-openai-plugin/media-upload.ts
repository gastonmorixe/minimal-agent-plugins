/**
 * File upload for inline media in an outgoing Responses call.
 *
 * {@link createOpenAIFileStore} (API key, `files-api.ts`) and
 * {@link createChatGPTFileStore} (ChatGPT login, `files-api-chatgpt.ts`)
 * implement the core `ProviderFileStore` contract. {@link uploadTarget} selects
 * the store, the credential identity and the rule. The shared core pass
 * `prepareFileUploads` does the rest. It finds each base64 image or document
 * at or above the minimum size, uploads it one time, and changes the source to
 * `{kind:"file_id"}` in a COPY of the request. Images in a `tool_result` are
 * uploaded too. The canonical messages (and so the transcript) keep the
 * base64, so a file id is never saved.
 *
 * Rule: a request with less than {@link OPENAI_UPLOAD_MIN_TOTAL_BYTES} of media
 * uploads nothing. Else each item of {@link OPENAI_UPLOAD_MIN_ITEM_BYTES} or
 * more is uploaded. {@link OPENAI_UPLOAD_THRESHOLD_ENV} replaces the two values.
 * {@link OPENAI_CHATGPT_UPLOADS_ENV} turns off the uploads of the ChatGPT login, and
 * it wins over the threshold.
 *
 * Errors: an upload error never stops the turn. The item stays inline. Core
 * holds the rules for a new try (`file-uploads.ts`). Only an abort throws.
 * {@link OPENAI_UPLOAD_TIME_LIMIT_MS} limits the time of the uploads.
 *
 * Expiry: each upload with an API key asks for
 * {@link OPENAI_UPLOAD_EXPIRES_IN_SECONDS}. The ChatGPT backend takes no expiry. When
 * a file is gone, the model call fails with a 404 or a 400. The adapter then sends the
 * missing files inline (see {@link retryInlineAfterMissingFile}).
 *
 * @module llm/providers/openai/media-upload
 */

import { createHash } from "node:crypto"

import type {
  CanonicalBlock,
  ToolResultContentBlock,
} from "@minimal-agent/core/plugin-api/llm/canonical-messages"
import {
  createFileUploadCache,
  evictMissingFiles,
  type FileUploadInput,
  type PreparedFileUploads,
  type ProviderFileStore,
  prepareFileUploads,
  restoreInline,
  type UploadedFile,
} from "@minimal-agent/core/plugin-api/llm/file-uploads"
import type { ProviderAuth, RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

import {
  deleteOpenAIFile,
  type FilesApiAuth,
  type FilesApiDeps,
  OpenAIFilesError,
  parseOpenAIErrorBody,
  uploadOpenAIFile,
} from "./files-api.ts"
import {
  type ChatGPTFilesDeps,
  ChatGPTUploadsUnavailable,
  chatGPTFilesAccount,
  chatGPTUserId,
  uploadChatGPTFile,
} from "./files-api-chatgpt.ts"
import { openAIInputMimeTypes } from "./input-formats.ts"
import type { CanonicalRequest } from "./lib/canonical-request.ts"
import type { ModelEntry } from "./lib/host-types.ts"

/**
 * Lowest total of decoded media bytes in a request for an upload. Below it, all
 * items stay inline. Speed test of 2026-12-31 (`BENCH.md`, "Many small images"):
 *
 * - 2.1 to 2.3 MB in total (20 x 100 KB, 10 x 230 KB): no clear difference
 *   between `file_id` and inline.
 * - 5 MB (10 x 500 KB) and 7 MB (30 x 230 KB) in total: `file_id` was clearly
 *   faster.
 *
 * 4 MB is a judgment between these measured points. On a slow uplink a lower
 * value is better. {@link OPENAI_UPLOAD_THRESHOLD_ENV} can set that.
 */
export const OPENAI_UPLOAD_MIN_TOTAL_BYTES = 4 * 1024 * 1024

/**
 * Lowest decoded size of one item for an upload, when the total is high enough.
 * The upload of a very small item costs a request and removes few bytes. The
 * value is a judgment from the same speed test. Items of 230 KB were clearly
 * faster with `file_id` at 7 MB in total. Items of 100 KB were measured only at
 * 2.1 MB in total, with no clear difference.
 */
export const OPENAI_UPLOAD_MIN_ITEM_BYTES = 100 * 1024

/** The default upload rule of one kind of credential. */
interface UploadRule {
  minTotalBytes: number
  minItemBytes: number
}
const API_KEY_RULE: UploadRule = {
  minTotalBytes: OPENAI_UPLOAD_MIN_TOTAL_BYTES,
  minItemBytes: OPENAI_UPLOAD_MIN_ITEM_BYTES,
}
/** The ChatGPT login has the rule of the API key. Change it here for this login only. */
const CHATGPT_RULE: UploadRule = API_KEY_RULE

/**
 * Env var with the lowest decoded size of one item for an upload. A valid value
 * replaces {@link OPENAI_UPLOAD_MIN_ITEM_BYTES} and turns off the rule for the
 * total, so `0` uploads each item. The Anthropic plugin reads the same variable.
 * A value that is not a non-negative integer is ignored.
 */
export const OPENAI_UPLOAD_THRESHOLD_ENV = "MINIMAL_AGENT_FILES_API_THRESHOLD_BYTES"

/**
 * Env var to opt out of uploads with the ChatGPT login: set it to `0`. Uploads are
 * on by default. Each value other than `1`, `true`, `on` and `yes` also turns them
 * off, because the files stay on the ChatGPT account and we know no call that
 * deletes them. Case and spaces around the value have no effect, and an empty value
 * is the same as no value. The API key does not read this variable.
 */
export const OPENAI_CHATGPT_UPLOADS_ENV = "MINIMAL_AGENT_OPENAI_CHATGPT_UPLOADS"

/** The value of {@link OPENAI_UPLOAD_THRESHOLD_ENV}, or undefined. Read on each call. */
export function uploadThresholdFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[OPENAI_UPLOAD_THRESHOLD_ENV]?.trim()
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw)
    if (Number.isSafeInteger(n)) return n
  }
  return undefined
}

/**
 * The decoded size of each inline item that core can upload, in request order.
 * Core does not export its search, so this function follows the rules of
 * `prepareFileUploads`: each block of a message and each block in a
 * `tool_result`. An item that occurs two times counts two times, because inline
 * sends it two times.
 *
 * @param req - The canonical request.
 * @param accepts - True for a MIME type that the store accepts.
 * @returns The sizes in bytes.
 */
export function uploadCandidateSizes(
  req: Pick<CanonicalRequest, "messages">,
  accepts: (mime: string) => boolean,
): number[] {
  const sizes: number[] = []
  const visit = (block: CanonicalBlock | ToolResultContentBlock): void => {
    switch (block.type) {
      case "image":
      case "file":
      case "audio":
      case "video": {
        const { source } = block
        if (source.kind !== "base64") return
        const mime = source.mediaType ?? ("format" in source ? `audio/${source.format}` : "")
        // This reads only the length of the text. It decodes nothing.
        if (accepts(mime.toLowerCase())) sizes.push(Buffer.byteLength(source.data, "base64"))
        return
      }
      case "tool_result":
        block.content.forEach(visit)
        return
      default:
    }
  }
  for (const msg of req.messages) msg.content.forEach(visit)
  return sizes
}

/** Lifetime of an upload: 24 h (the upload cache is per process). */
export const OPENAI_UPLOAD_EXPIRES_IN_SECONDS = 86_400

/**
 * Time limit for all uploads of one request, in milliseconds. The uploads run
 * in parallel. An item that is not complete at the limit goes inline.
 */
export const OPENAI_UPLOAD_TIME_LIMIT_MS = 20_000

/**
 * After an upload that used the full time limit, start no upload for that
 * credential for this time. Else a connection that hangs adds the full time
 * limit to each turn. The same pause follows {@link ChatGPTUploadsUnavailable}.
 */
export const OPENAI_UPLOAD_PAUSE_MS = 300_000

/** The time source of the upload limit and of the pause. */
export interface UploadClock {
  /** Milliseconds from a fixed start. */
  now(): number
  /** Run `run` after `ms`. Returns a function that cancels it. */
  after(ms: number, run: () => void): () => void
}

const systemClock: UploadClock = {
  now: () => performance.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}
let clock = systemClock

/** Test seam: replace the clock. With no argument, use the system clock again. */
export function _setUploadClockForTest(next: UploadClock = systemClock): void {
  clock = next
}

/** End of the upload pause for each credential identity, in clock time. */
const pausedUntil = new Map<string, number>()

/** The upload cache of this plugin (one per process). */
const uploadCache = createFileUploadCache()

/** Test seam: drop every cached upload, disabled credential and pause. */
export function _resetMediaUploadCacheForTest(): void {
  pausedUntil.clear()
  uploadCache.uploads.clear()
  uploadCache.disabled.clear()
}

/**
 * A stable identity for the credential that is not the secret: a hash of the
 * key, the organization and the project.
 */
export function credentialIdentity(auth: FilesApiAuth): string {
  const parts = [auth.key, auth.organization ?? "", auth.project ?? ""]
  return `api-key:${createHash("sha256").update(parts.join("\n")).digest("hex")}`
}

/**
 * A stable identity for a ChatGPT login: a hash of the account id and the user
 * id, because two users can be in one workspace account. Without a user id, the
 * account id is the identity. The access token is not a part of it, because it
 * changes at each refresh.
 */
export function chatGPTCredentialIdentity(accountId: string, userId?: string): string {
  const parts = userId === undefined ? [accountId] : [accountId, userId]
  return `chatgpt:${createHash("sha256").update(parts.join("\n")).digest("hex")}`
}

/** True when `text` holds `id` as a full token, not as a part of a longer id. */
function namesId(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) {
    const around = `${text[at - 1] ?? ""}${text[at + id.length] ?? ""}`
    if (!/[\w-]/.test(around)) return true
  }
  return false
}

/**
 * True when a Responses error is about a file id that the request used.
 *
 * - A deleted or unknown id gives a 404 with `code: null` and `param: null`.
 *   Only the message names the id: "Files [file-...] were not found".
 * - An id with an incorrect form gives a 400 with a `param` that ends with
 *   `.file_id`.
 *
 * A 404 for a different cause, such as an unknown model, gives false. Core
 * makes a 400 and a 404 permanent, so a missed match stops the turn.
 *
 * @param status - The HTTP status.
 * @param body - The response body.
 * @param usedIds - The file ids that the request used.
 * @returns True for a missing-file error.
 */
export function isMissingFileError(
  status: number,
  body: string,
  usedIds: Iterable<string>,
): boolean {
  if (status !== 404 && status !== 400) return false
  const { message = "", param = "" } = parseOpenAIErrorBody(body)
  if (status === 400 && param.endsWith(".file_id")) return true
  for (const id of usedIds) if (namesId(message, id)) return true
  return false
}

/**
 * True for the message of the ChatGPT backend about a file that it cannot load.
 * It is an `error` event after HTTP 200. On a WebSocket it can come as a 400.
 */
export function isUnloadableFileMessage(message: string | undefined): boolean {
  return message?.includes("Unable to load `file_id`") === true
}

/**
 * The same check for the ChatGPT backend. An unknown id gives a 400 with the
 * `param` "url" and the message "Failed to download file. File URL is invalid."
 * (live answer of 2027-01-01). It names no file, so the retry sends all files
 * inline.
 */
export function isMissingChatGPTFileError(
  status: number,
  body: string,
  usedIds: Iterable<string>,
): boolean {
  if (isMissingFileError(status, body, usedIds)) return true
  const { message = "", param } = parseOpenAIErrorBody(body)
  if (status !== 400) return false
  if (isUnloadableFileMessage(message)) return true
  return param === "url" && message.startsWith("Failed to download file")
}

/** File name extension for each type that the Responses API takes. */
const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "text/html": "html",
  "text/css": "css",
  "application/json": "json",
  "application/xml": "xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}

/**
 * The file name to upload. Core generates `ma-<hash>.<subtype>` for a file
 * with no name, and that extension is incorrect for an Office file. Give a
 * generated name the extension of its type. Add the extension to a source
 * name that has none. Keep each other name.
 */
export function uploadFilename(filename: string, mimeType: string): string {
  const ext = EXTENSION_BY_MIME[mimeType]
  if (!ext) return filename
  const generated = /^(ma-[0-9a-f]{16})\.\w+$/.exec(filename)?.[1]
  if (generated) return `${generated}.${ext}`
  return /\.\w+$/.test(filename) ? filename : `${filename}.${ext}`
}

/**
 * The OpenAI {@link ProviderFileStore}. `accepts` reads the input MIME list of
 * the bound model. The `modelId` argument is not used, because the store is
 * made for one model on each call.
 *
 * @param model - The target model.
 * @param deps - Auth and network client. The core pass gives the signal.
 * @returns The store.
 */
export function createOpenAIFileStore(
  model: Pick<ModelEntry, "capabilities" | "surfaceId">,
  deps: Omit<FilesApiDeps, "signal">,
): UploadTarget["store"] {
  const accepted = new Set(openAIInputMimeTypes(model.capabilities, model.surfaceId))
  return {
    id: "openai",
    accepts: (mime) => accepted.has(mime.toLowerCase()),
    async upload({ signal, ...input }): Promise<UploadedFile> {
      const filename = uploadFilename(input.filename, input.mimeType)
      const meta = await uploadOpenAIFile({ ...input, filename }, { ...deps, signal })
      return meta.expires_at === undefined
        ? { id: meta.id }
        : { id: meta.id, expiresAt: meta.expires_at * 1000 }
    },
    delete: (id, signal) => deleteOpenAIFile(id, { ...deps, signal }),
    isMissingFileError,
  }
}

/**
 * The {@link ProviderFileStore} of the ChatGPT login. The backend has no known
 * call to delete a file.
 *
 * @param model - The target model.
 * @param deps - Auth and network client. The core pass gives the signal.
 * @returns The store.
 */
export function createChatGPTFileStore(
  model: Pick<ModelEntry, "capabilities" | "surfaceId">,
  deps: Omit<ChatGPTFilesDeps, "signal">,
): UploadTarget["store"] {
  const accepted = new Set(openAIInputMimeTypes(model.capabilities, model.surfaceId))
  return {
    id: "openai-chatgpt",
    accepts: (mime) => accepted.has(mime.toLowerCase()),
    upload: ({ signal, bytes, filename, mimeType }) =>
      uploadChatGPTFile(
        { bytes, filename: uploadFilename(filename, mimeType) },
        { ...deps, signal },
      ),
    async delete() {
      throw new OpenAIFilesError(0, "ChatGPT file upload: the backend has no delete call")
    },
    isMissingFileError: isMissingChatGPTFileError,
  }
}

/** The wire copy of a request, its file ids, and the missing-file check of their store. */
export interface PreparedUploads extends PreparedFileUploads {
  isMissing: typeof isMissingFileError
}

/** Where the media of a request goes, and when. */
interface UploadTarget {
  store: ProviderFileStore & { isMissingFileError: typeof isMissingFileError }
  credential: string
  rule: UploadRule
}

/** False when the user opted out with {@link OPENAI_CHATGPT_UPLOADS_ENV}. */
function chatGPTUploadsOn(debug: RunContext["debug"]): boolean {
  const value = (process.env[OPENAI_CHATGPT_UPLOADS_ENV] ?? "").trim().toLowerCase()
  if (["", "1", "true", "on", "yes"].includes(value)) return true
  if (!["0", "false", "off", "no"].includes(value)) {
    debug?.kv("files.upload.env", `${OPENAI_CHATGPT_UPLOADS_ENV}: unknown value, uploads are off`)
  }
  return false
}

/** The upload target of a credential, or undefined when it can upload no file. */
function uploadTarget(
  model: Pick<ModelEntry, "capabilities" | "surfaceId">,
  auth: ProviderAuth,
  networkClient: NetworkClient,
  debug: RunContext["debug"],
): UploadTarget | undefined {
  if (auth.kind === "api-key") {
    const store = createOpenAIFileStore(model, { auth, networkClient })
    return { store, credential: credentialIdentity(auth), rule: API_KEY_RULE }
  }
  const account = auth.kind === "oauth" ? chatGPTFilesAccount(auth) : undefined
  if (auth.kind !== "oauth" || account === undefined || !chatGPTUploadsOn(debug)) return undefined
  const store = createChatGPTFileStore(model, { auth, networkClient })
  return {
    store,
    credential: chatGPTCredentialIdentity(account, chatGPTUserId(auth)),
    rule: CHATGPT_RULE,
  }
}

/** The error of a user abort. Core and the agent loop read its name. */
function abortError(): Error {
  return new DOMException("The operation was aborted.", "AbortError")
}

/**
 * Wait for `work`, but reject with an `AbortError` as soon as `signal` aborts,
 * also when `work` ignores the signal. A late result or error of `work` has no
 * effect.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError())
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

/**
 * Upload one file, but stop when the user or `limit` aborts. The timeout error
 * has status 0 and no `cause`: core reads the `cause` chain, and an
 * `AbortError` there means an abort by the user.
 */
async function uploadInTime(
  store: ProviderFileStore,
  input: FileUploadInput,
  limit: AbortSignal,
): Promise<UploadedFile> {
  const user = input.signal
  const signal = user ? AbortSignal.any([user, limit]) : limit
  try {
    return await untilAborted(store.upload({ ...input, signal }), signal)
  } catch (err) {
    // The abort of the user comes first, also when the limit is in the same tick.
    if (user?.aborted) throw abortError()
    if (!limit.aborted) throw err
    const seconds = OPENAI_UPLOAD_TIME_LIMIT_MS / 1000
    throw new OpenAIFilesError(0, `OpenAI Files API: no answer in ${seconds} s`)
  }
}

/**
 * Upload qualifying inline media and return a wire copy of the request with
 * `file_id` sources. The input request is never changed. An upload failure
 * does not throw. Only an abort of `req.signal` throws, and it ends the wait at
 * once. A credential that can upload no file gives the same request back.
 *
 * @param req - The canonical request (not mutated).
 * @param model - The target model (its input MIME list gates the uploads).
 * @param auth - The credential of the run.
 * @param networkClient - The host network client.
 * @param debug - The debug sink of the run.
 * @returns The wire request and the file ids it uses.
 */
export async function prepareMediaUploads(
  req: CanonicalRequest,
  model: Pick<ModelEntry, "id" | "capabilities" | "surfaceId">,
  auth: ProviderAuth,
  networkClient: NetworkClient,
  debug?: RunContext["debug"],
): Promise<PreparedUploads> {
  const unchanged = { req, used: new Map(), cache: uploadCache, isMissing: isMissingFileError }
  const target = uploadTarget(model, auth, networkClient, debug)
  if (!target) return unchanged
  const { store, credential, rule } = target
  const minItemBytes = uploadThresholdFromEnv()
  if (minItemBytes === undefined) {
    const sizes = uploadCandidateSizes(req, (mime) => store.accepts(mime, model.id))
    const total = sizes.reduce((sum, size) => sum + size, 0)
    if (total < rule.minTotalBytes) return unchanged
  }
  const limit = new AbortController()
  // Core starts the first uploads before `prepareFileUploads` returns its
  // promise, so they have the full time. Core starts an upload later only when a
  // different session aborted a shared one. That upload has less time, so its
  // timeout does not show that the connection hangs.
  let firstPass = true
  let fullTimePending = 0
  const pause = (): void => {
    pausedUntil.set(credential, clock.now() + OPENAI_UPLOAD_PAUSE_MS)
  }
  const cancelTimer = clock.after(OPENAI_UPLOAD_TIME_LIMIT_MS, () => {
    if (fullTimePending > 0) pause()
    limit.abort()
  })
  const uploadOne = async (input: FileUploadInput): Promise<UploadedFile> => {
    try {
      return await uploadInTime(store, input, limit.signal)
    } catch (err) {
      if (err instanceof ChatGPTUploadsUnavailable) pause()
      throw err
    }
  }
  const limited: ProviderFileStore = {
    ...store,
    // A pause stops only new uploads. A file id in the cache stays in use.
    async upload(input) {
      if (clock.now() < (pausedUntil.get(credential) ?? 0)) {
        throw new OpenAIFilesError(0, "OpenAI Files API: uploads are paused after a failure")
      }
      if (!firstPass) return uploadOne(input)
      fullTimePending++
      try {
        return await uploadOne(input)
      } finally {
        fullTimePending--
      }
    },
  }
  try {
    const work = prepareFileUploads(req, limited, {
      credential,
      thresholdBytes: minItemBytes ?? rule.minItemBytes,
      expiresInSeconds: OPENAI_UPLOAD_EXPIRES_IN_SECONDS,
      modelId: model.id,
      cache: uploadCache,
      onError: (err) =>
        debug?.kv("files.upload.error", err instanceof Error ? err.message : String(err)),
    })
    firstPass = false
    // This wait can also be for the upload of a different session, which does not
    // read the signal of this request.
    const prepared = await (req.signal ? untilAborted(work, req.signal) : work)
    return { ...prepared, isMissing: store.isMissingFileError }
  } finally {
    cancelTimer()
  }
}

/** Remove each file id of a request from the upload cache. */
export function evictUploads(prepared: PreparedUploads): void {
  // A text that names no id evicts each used file.
  if (prepared.used.size > 0) evictMissingFiles(prepared, "")
}

/**
 * When a Responses error is about a missing file of the request, evict the
 * file from the upload cache and return the next request to send, with the
 * file ids that it still uses. Only the evicted files go back inline. Return
 * null for a different error, or when the failed request used no file id.
 *
 * @param original - The canonical request (base64 sources).
 * @param prepared - The failed request and the file ids that it used.
 * @param status - The HTTP status of the Responses call.
 * @param body - The error response body.
 * @param all - Evict each used file and send all bytes inline.
 * @returns The next request and its file ids, or null.
 */
export function retryInlineAfterMissingFile(
  original: CanonicalRequest,
  prepared: PreparedUploads,
  status: number,
  body: string,
  all: boolean,
): PreparedUploads | null {
  const { used } = prepared
  if (used.size === 0 || !prepared.isMissing(status, body, used.keys())) return null
  // A text that names no id evicts each used file.
  const evicted = evictMissingFiles(prepared, all ? "" : body)
  return {
    ...prepared,
    req: all ? original : restoreInline(original, prepared.req, evicted),
    used: new Map([...used].filter(([id]) => !evicted.has(id))),
  }
}
