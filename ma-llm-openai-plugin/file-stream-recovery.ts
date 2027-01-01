/**
 * Recovery from a file that the ChatGPT backend cannot load. The backend reports
 * it after HTTP 200, as an `error` event in the reply stream:
 * "Invalid input: Unable to load `file_id` in input content." (live, 2027-01-01).
 * So the check of the HTTP status in the adapter does not see it.
 *
 * Only a request with uploaded file ids uses this module.
 *
 * @module llm/providers/openai/file-stream-recovery
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { isUnloadableFileMessage } from "./media-upload.ts"
import type { OpenAIResponsesEvent } from "./responses/response-stream.ts"
import { readResponsesError } from "./responses/ws-events.ts"

type WireEvents = AsyncIterable<OpenAIResponsesEvent>

/** The parts of the adapter that {@link recoverUnloadableFile} uses. */
export interface UnloadableFileSteps {
  /** Read the reply. `watch` goes around the parsed wire events. */
  read(watch: (events: WireEvents) => WireEvents): Promise<AsyncIterable<CanonicalEvent>>
  /** Remove the file ids of the request from the upload cache. */
  evict(): void
  /** Send the request again with all bytes inline, and read that reply. */
  resend(): Promise<AsyncIterable<CanonicalEvent>>
}

/**
 * Give the events of a reply to the caller. It holds back no event.
 *
 * When the backend cannot load a file, evict the file ids. If the caller has no
 * event yet, send the request again inline. Else let the error go on, and the
 * next attempt uploads again.
 *
 * @param steps - How to read, evict and send again.
 * @yields The events of the reply, or of the second reply.
 */
export async function* recoverUnloadableFile(
  steps: UnloadableFileSteps,
): AsyncIterable<CanonicalEvent> {
  let started = false
  const again = new Error("The backend cannot load a file. Send all bytes inline.")
  async function* watch(events: WireEvents): WireEvents {
    for await (const event of events) {
      if (event.type === "error" && isUnloadableFileMessage(readResponsesError(event)?.message)) {
        steps.evict()
        if (!started) throw again
      }
      yield event
    }
  }
  try {
    for await (const event of await steps.read(watch)) {
      started = true
      yield event
    }
    return
  } catch (error) {
    if (error !== again) throw error
  }
  yield* await steps.resend()
}
