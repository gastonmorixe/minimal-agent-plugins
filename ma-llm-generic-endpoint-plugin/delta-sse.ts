/**
 * SSE reader for the delta-proxy stream. The code is in the shared core module.
 *
 * Reads until the trailing `delta.done` frame (sent after `data: [DONE]`), or
 * until one grace after the reply is complete (todo 005). Chat chunks go to the
 * OpenAI translator.
 *
 * @module llm/providers/generic-endpoint/delta-sse
 */

export {
  DELTA_DONE_GRACE_MS,
  type DeltaSseOptions,
  isUserAbort,
  one,
  parseDeltaSse,
  REPLY_END,
  readDeltaSse,
  SHORT_GRACE,
  terminalLessError,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
