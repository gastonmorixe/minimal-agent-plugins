/**
 * SSE reader for the delta-proxy stream.
 *
 * Reads until the trailing `delta.done` frame (sent after `data: [DONE]`),
 * or until a grace deadline passes when the provider keeps the socket open
 * (todo 005), while chat chunks are forwarded to the OpenAI translator.
 *
 * @module llm/providers/generic-endpoint/delta-sse
 */

import type { OpenAIChatChunk } from "@minimal-agent/core/plugin-api/llm/openai-chat"
import { assertDecodableEncoding } from "@minimal-agent/core/plugin-api/utils/sse-parser"

import type { DeltaDone } from "./delta-codec.ts"
import { deltaFrameError } from "./delta-errors.ts"

const MAX_SSE_BUFFER_LENGTH = 5 * 1024 * 1024
const GZIP_MAGIC_0 = 0x1f
const GZIP_MAGIC_1 = 0x8b
const PLAINTEXT_ENCODINGS: ReadonlySet<string> = new Set(["", "identity"])

function looksGzipped(chunk: Uint8Array): boolean {
  return chunk.length >= 2 && chunk[0] === GZIP_MAGIC_0 && chunk[1] === GZIP_MAGIC_1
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
    async cancel(reason) {
      try {
        await rest.cancel(reason)
      } finally {
        rest.releaseLock()
      }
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
    try {
      await source.cancel(err)
    } finally {
      source.releaseLock()
    }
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

/**
 * How long the delta parser waits after `data: [DONE]` for the trailing
 * `delta.done` frame. The proxy sends `[DONE]` and then commits the turn (up to
 * its 3 s disk wait) before it sends `delta.done`, so this must be longer than
 * 3 s: a shorter grace loses `delta.done` and the next turn sends the full
 * history (todo 005 review B). It stays below the stream idle timeout.
 */
export const DELTA_DONE_GRACE_MS = 4000

/**
 * How long the delta parser waits after a `finish_reason` chunk for the rest
 * of the reply (`[DONE]`, `delta.done`). A provider that sends `finish_reason`
 * and then keeps the socket open, with no `[DONE]`, would otherwise hold the
 * turn until the stream watchdog fires and the request is sent again
 * (todo 005 review B). Same length as {@link DELTA_DONE_GRACE_MS}: the proxy
 * can still be committing.
 */
export const DELTA_FINISH_GRACE_MS = DELTA_DONE_GRACE_MS

/**
 * Parse a delta-proxy SSE stream, capturing the trailing `delta.done` after
 * `[DONE]`.
 *
 * Enforces identity/gzip encoding, handles chunk boundaries and `\r\n` / `\n`,
 * skips `[DONE]` without stopping early, invokes `onDeltaDone` for `delta.done`
 * frames, throws on an `error` frame, and yields all other frames as OpenAI Chat
 * chunks.
 *
 * The stream ends at `delta.done`; after `[DONE]` without one it ends after
 * {@link DELTA_DONE_GRACE_MS}, and after a `finish_reason` chunk without them
 * it ends after {@link DELTA_FINISH_GRACE_MS}. In both cases it cancels the
 * wire from our side when it stops early (todo 005).
 */
export async function* parseDeltaSse(
  body: ReadableStream<Uint8Array>,
  contentEncoding: string | null | undefined,
  onDeltaDone: (done: DeltaDone) => void,
  graceMs: number = DELTA_DONE_GRACE_MS,
): AsyncIterable<OpenAIChatChunk> {
  assertDecodableEncoding(contentEncoding)
  const reader = await openPlaintextReader(body, contentEncoding)
  const decoder = new TextDecoder()
  let buffer = ""
  let eof = false
  // Set after the first `[DONE]` or `finish_reason`: reads stop at this time
  // if `delta.done` has not arrived. `delta.done` extends it to the catch-up
  // after a `[DONE]` that came before it.
  let deadline = 0
  let finishDeadline = 0
  let doneSeen = false
  let finished = false
  const now = () => Date.now()
  const extend = () => {
    const t = now()
    if (deadline === 0 && finishDeadline === 0) {
      deadline = t + graceMs
    } else if (doneSeen && deadline < t + graceMs) {
      // `[DONE]` came before `delta.done`: wait the full commit grace again.
      deadline = t + graceMs
    }
  }

  try {
    while (true) {
      let result: { done: boolean; value?: Uint8Array }
      const end = Math.max(deadline, finishDeadline)
      if (end > 0) {
        const left = end - now()
        if (left <= 0) break
        // AbortSignal.timeout is not a raw timer (core timer inventory, S43).
        const timer = AbortSignal.timeout(left)
        const wait = new Promise<{ done: true; value?: undefined }>((resolve) => {
          const stop = () => resolve({ done: true })
          if (timer.aborted) return stop()
          timer.addEventListener("abort", stop, { once: true })
        })
        result = await Promise.race([reader.read(), wait])
        if (result.done && timer.aborted) break
      } else {
        result = await reader.read()
      }
      const { done, value } = result
      if (done) {
        eof = true
        break
      }
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > MAX_SSE_BUFFER_LENGTH) {
        throw new Error(
          `stream_error: SSE line exceeded maximum length of ${MAX_SSE_BUFFER_LENGTH} bytes`,
        )
      }
      let newlineIndex = buffer.indexOf("\n")
      while (newlineIndex >= 0) {
        const rawLine = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        const data = rawLine.trim()
        if (data.startsWith("data:") && data.slice(5).trim() === "[DONE]") {
          doneSeen = true
          extend()
        }
        let seen: DeltaDone | undefined
        const chunk = parseDeltaSseLine(rawLine, (done) => {
          seen = done
          onDeltaDone(done)
        })
        if (chunk !== undefined) {
          yield chunk
          const fr = chunk.choices?.[0]?.finish_reason
          if (fr != null && fr !== "") {
            // The reply is complete; the proxy still sends `[DONE]` and then
            // `delta.done` after its commit. Do not wait for EOF if they never
            // come.
            if (deadline === 0 && finishDeadline === 0)
              finishDeadline = now() + DELTA_FINISH_GRACE_MS
          }
        }
        if (seen !== undefined) {
          // `delta.done` is the last frame of the reply: stop here.
          finished = true
          break
        }
        newlineIndex = buffer.indexOf("\n")
      }
      if (finished) break
    }
    if (!finished) {
      buffer += decoder.decode()
      if (buffer.length > MAX_SSE_BUFFER_LENGTH) {
        throw new Error(
          `stream_error: SSE line exceeded maximum length of ${MAX_SSE_BUFFER_LENGTH} bytes`,
        )
      }
      if (buffer.length > 0) {
        const chunk = parseDeltaSseLine(buffer, onDeltaDone)
        if (chunk !== undefined) yield chunk
      }
    }
  } finally {
    if (!eof) {
      try {
        await reader.cancel()
      } catch {
        // The upstream is already gone.
      }
    }
    reader.releaseLock()
  }
}
