/**
 * SSE reader for the delta-proxy stream.
 *
 * Reads until the trailing `delta.done` frame (sent after `data: [DONE]`), or
 * until one grace after the reply is complete (todo 005). Chat chunks go to the
 * OpenAI translator.
 *
 * @module llm/providers/generic-endpoint/delta-sse
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { OpenAIChatChunk } from "@minimal-agent/core/plugin-api/llm/openai-chat"
import { assertDecodableEncoding } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import type { DeltaDone } from "./delta-codec.ts"
import { deltaFrameError, TERMINAL_LESS_TAG } from "./delta-errors.ts"

const MAX_SSE_BUFFER_LENGTH = 5 * 1024 * 1024
const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b
const PLAINTEXT_ENCODINGS: ReadonlySet<string> = new Set(["", "identity"])

function looksGzipped(chunk: Uint8Array): boolean {
  return chunk.length >= 2 && chunk[0] === GZIP_MAGIC_0 && chunk[1] === GZIP_MAGIC_1
}

/**
 * Cancel a reader and do not wait: a cancel that never settles must not hold a
 * complete reply. The lock goes when the cancel settles.
 */
function cancelAndRelease(reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): void {
  const release = () => reader.releaseLock()
  // Cancel while the reader is attached. The upstream can be gone already.
  void reader.cancel(reason).then(release, release)
}

function replayStream(
  first: Uint8Array,
  rest: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  let sentFirst = false
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true
        controller.enqueue(first)
        return
      }
      const { done, value } = await rest.read()
      if (done) {
        rest.releaseLock()
        controller.close()
        return
      }
      if (value !== undefined) controller.enqueue(value)
    },
    cancel(reason) {
      cancelAndRelease(rest, reason)
    },
  })
}

function inflateGzip(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decompressor = new DecompressionStream("gzip") as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >
  return stream.pipeThrough(decompressor)
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

async function openPlaintextReader(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const source = body.getReader()
  const encoding = (contentEncoding ?? "").trim().toLowerCase()
  if (PLAINTEXT_ENCODINGS.has(encoding)) return source
  let head: Uint8Array | undefined
  try {
    while (true) {
      const { done, value } = await source.read()
      if (done) {
        source.releaseLock()
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close()
          },
        }).getReader()
      }
      if (value === undefined || value.length === 0) continue
      head = head === undefined ? value : concatBytes(head, value)
      // A 1-byte first chunk may be the gzip magic prefix: wait for 2 bytes.
      if (head.length < 2) continue
      if (looksGzipped(head)) {
        return inflateGzip(replayStream(head, source)).getReader()
      }
      return replayStream(head, source).getReader()
    }
  } catch (err) {
    cancelAndRelease(source, err)
    throw err
  }
}

function parseDeltaSseLine(
  rawLine: string,
  onDeltaDone: (done: DeltaDone) => void,
): OpenAIChatChunk | undefined {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
  if (!line.startsWith("data:")) return undefined
  const data = line.slice(5).trim()
  if (data.length === 0 || data === "[DONE]") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return undefined
  }
  if (parsed !== null && typeof parsed === "object") {
    const frame = parsed as { type?: unknown; error?: unknown }
    if (frame.type === "delta.done") {
      onDeltaDone(parsed as DeltaDone)
      return undefined
    }
    // Some servers put `error: null` on normal chunks.
    if (frame.error) throw deltaFrameError(frame.error)
  }
  return parsed as OpenAIChatChunk
}

function isDoneLine(rawLine: string): boolean {
  const line = rawLine.trim()
  return line.startsWith("data:") && line.slice(5).trim() === "[DONE]"
}

/**
 * The longest wait for `delta.done` after the reply is complete. The proxy
 * commits the turn (up to its 3 s disk wait) before it sends `delta.done`. A
 * shorter grace loses it, and the next turn sends the full history. It must
 * stay below the post-stop grace of the core watchdog (10 s).
 */
export const DELTA_DONE_GRACE_MS = 4000

/**
 * The waits for a server that sends no `delta.done`: a server that is not the
 * delta proxy, or a proxy whose upstream holds its socket. First at most 2 s
 * for usage or `[DONE]`, then 250 ms.
 */
export const SHORT_GRACE = { graceMs: 2000, doneGraceMs: 250 } as const

/**
 * How long after `finish_reason` a reply waits for `[DONE]` before it counts as
 * ended. Short: until the codec sends `message_stop`, the watchdog limits are on.
 */
const SETTLE_MS = 50

/**
 * Yielded one time by {@link readDeltaSse}: the reply is complete, and only
 * `delta.done` or late chunks can follow.
 */
export const REPLY_END: unique symbol = Symbol("delta reply end")

/** Options of {@link readDeltaSse}. */
export interface DeltaSseOptions {
  /** Total wait after the reply is complete. Default {@link DELTA_DONE_GRACE_MS}. */
  graceMs?: number
  /**
   * The wait that replaces the rest of `graceMs` at the first usage chunk and
   * at the first `[DONE]`. Default: `graceMs` does not change.
   */
  doneGraceMs?: number
  /** A signal that aborts after `ms`. Tests inject a fast one. */
  timeout?: (ms: number) => AbortSignal
}

/**
 * True when the host stopped the request. The watchdog gives a plain abort for
 * a user stop and for its own limits, so the reason cannot separate those two.
 * But after `message_stop` its limits are off, and its only own abort is the
 * typed post-stop close. A `TimeoutError` is a time limit, never a user.
 */
export function isUserAbort(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false
  const reason = signal.reason as { kind?: unknown; name?: unknown } | null | undefined
  return reason?.kind !== "post_stop_close" && reason?.name !== "TimeoutError"
}

/** The error event of an answer with no `finish_reason` and no `delta.done`. */
export function terminalLessError(): CanonicalEvent {
  return {
    type: "stream_error",
    retryable: true,
    category: "api",
    upstreamType: TERMINAL_LESS_TAG,
    cause: new Error("Delta proxy stream closed with no finish_reason and no delta.done"),
  }
}

/** A stream of one value. */
export async function* one<T>(value: T): AsyncIterable<T> {
  yield value
}

/** Resolve with `value` when `signal` aborts. */
function whenAborted<T>(signal: AbortSignal, value: T): Promise<T> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(value)
    signal.addEventListener("abort", () => resolve(value), { once: true })
  })
}

function assertBufferLimit(buffer: string): void {
  if (buffer.length <= MAX_SSE_BUFFER_LENGTH) return
  throw new Error(
    `stream_error: SSE line exceeded maximum length of ${MAX_SSE_BUFFER_LENGTH} bytes`,
  )
}

/**
 * Read a delta-proxy SSE stream. Yields the chat chunks, and {@link REPLY_END}
 * at `[DONE]` or a short time after `finish_reason`.
 *
 * The reply is complete at the first `finish_reason` or `[DONE]`. From there
 * one grace runs, see {@link DeltaSseOptions}. The stream ends at `delta.done`,
 * at EOF, or when the grace ends. A failed read or an `error` frame is then
 * also the end, not an error. Before that point both throw.
 *
 * @returns True when the grace ended the stream.
 */
export async function* readDeltaSse(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  onDeltaDone: (done: DeltaDone) => void,
  opts: DeltaSseOptions = {},
): AsyncGenerator<OpenAIChatChunk | typeof REPLY_END, boolean, undefined> {
  assertDecodableEncoding(contentEncoding)
  const reader = await openPlaintextReader(body, contentEncoding)
  const graceMs = opts.graceMs ?? DELTA_DONE_GRACE_MS
  // AbortSignal.timeout is not a raw timer (core timer inventory, S43).
  const timeout = opts.timeout ?? ((ms: number) => AbortSignal.timeout(ms))
  const decoder = new TextDecoder()
  let buffer = ""
  let eof = false
  let last = false
  let endSent = false
  let expired = false
  let usageSeen = false
  let doneSeen = false
  // One read stays pending across the settle timer, so no bytes are lost.
  let pending: ReturnType<typeof reader.read> | undefined
  // Set when the reply is complete.
  let grace: Promise<"grace"> | undefined
  let settle: Promise<"settle"> | undefined
  const startGrace = (ms: number) => {
    grace = whenAborted(timeout(ms), "grace")
  }
  const onDone = (done: DeltaDone) => {
    last = true
    onDeltaDone(done)
  }

  try {
    while (!last) {
      pending ??= reader.read()
      const out = await Promise.race([
        pending,
        ...(grace ? [grace] : []),
        ...(settle && !endSent ? [settle] : []),
      ])
      if (out === "grace") {
        expired = true
        break
      }
      if (out === "settle") {
        endSent = true
        yield REPLY_END
        continue
      }
      pending = undefined
      if (out.done) {
        eof = true
        break
      }
      buffer += decoder.decode(out.value, { stream: true })
      assertBufferLimit(buffer)
      let newlineIndex = buffer.indexOf("\n")
      while (newlineIndex >= 0 && !last) {
        const rawLine = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        newlineIndex = buffer.indexOf("\n")
        if (isDoneLine(rawLine)) {
          if (!grace || (!doneSeen && opts.doneGraceMs !== undefined)) {
            startGrace(opts.doneGraceMs ?? graceMs)
          }
          doneSeen = true
          if (!endSent) {
            endSent = true
            yield REPLY_END
          }
          continue
        }
        const chunk = parseDeltaSseLine(rawLine, onDone)
        if (chunk === undefined) continue
        yield chunk
        if (chunk.choices?.[0]?.finish_reason && !grace) {
          startGrace(graceMs)
          if (SETTLE_MS < graceMs) settle = whenAborted(timeout(SETTLE_MS), "settle")
        }
        if (grace && chunk.usage && !usageSeen && !doneSeen && opts.doneGraceMs !== undefined) {
          usageSeen = true
          startGrace(opts.doneGraceMs)
        }
      }
    }
    if (!last) {
      buffer += decoder.decode()
      assertBufferLimit(buffer)
      const chunk = parseDeltaSseLine(buffer, onDone)
      if (chunk !== undefined) yield chunk
    }
  } catch (err) {
    if (!grace) throw err
  } finally {
    if (eof) reader.releaseLock()
    else cancelAndRelease(reader)
  }
  return expired
}

/**
 * The chat chunks of {@link readDeltaSse}, without the {@link REPLY_END} mark.
 */
export async function* parseDeltaSse(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  onDeltaDone: (done: DeltaDone) => void,
  graceMs: number = DELTA_DONE_GRACE_MS,
): AsyncIterable<OpenAIChatChunk> {
  for await (const frame of readDeltaSse(body, contentEncoding, onDeltaDone, { graceMs })) {
    if (frame !== REPLY_END) yield frame
  }
}
