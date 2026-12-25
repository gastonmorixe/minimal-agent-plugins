/**
 * The input session of one `batch` (Wave 1C). The helper stops the input of the
 * agent when the user uses the keyboard or the mouse. A session lets a batch
 * wait for a quiet user one time only, and the helper then sees the user also
 * between two inputs.
 *
 * The session id stays in the plugin: the model never gets it or sends it.
 *
 * @module lib/input-session
 */

import { type ProbeResult, type SocketFetch, useRunning } from "./client.ts"
import { errorBody, isErrorBody } from "./render.ts"

/** The time limit of the `end` request. The helper also ends an idle session itself. */
export const END_SESSION_TIMEOUT_MS = 1_000

/**
 * The codes of `InputStop` in HumanActivity.swift that a client can get,
 * `helper_changed` from {@link helperChanged}, and `no_window_server` from
 * WindowServer.swift.
 */
const STOP_CODES: ReadonlySet<unknown> = new Set([
  "helper_changed",
  "yielded_to_human",
  "secure_input",
  "session_expired",
  "permission_denied_403",
  "human_detector_unavailable",
  "client_gone",
  "no_window_server",
])

/** True when the helper stopped the input. Do not send the request again. */
export function isInputStop(body: unknown): boolean {
  return (
    body !== null && typeof body === "object" && STOP_CODES.has((body as { code?: unknown }).code)
  )
}

/** The effects of an {@link InputSession}. */
export interface InputSessionDeps {
  socketFetch: SocketFetch
  signal?: AbortSignal
  /**
   * Send `end` to the helper. It must not use the abort signal of the call,
   * because it also runs after an abort. It must not throw.
   */
  endInputSession: (id: string) => Promise<void>
  /** Ping the helper. */
  probe?: () => Promise<ProbeResult>
  /** The pid of the helper that the call started with. Undefined: no check before `begin`. */
  pid?: number | undefined
}

/**
 * Ping and judge again directly before the first input. A `wait` before it can
 * take 30 s, and an older client can start its own helper in that time.
 *
 * @returns The error body when the helper changed or does not answer, else null.
 */
async function helperChanged(deps: InputSessionDeps): Promise<Record<string, unknown> | null> {
  if (deps.probe === undefined || deps.pid === undefined) return null
  const p = await deps.probe()
  if (p.kind === "answer" && p.info.pid === deps.pid && useRunning(p.info, {}).ok) return null
  const what =
    p.kind === "timeout"
      ? "the helper did not answer a ping before the first input"
      : "the helper stopped or another one replaced it during this batch"
  return {
    ok: false,
    code: "helper_changed",
    error: `${what}. No input was sent. Read the screen again, then send the input steps in a new call`,
  }
}

/** The input session of one batch. */
export interface InputSession {
  /** The transport that adds the session id to each body while the session is open. */
  readonly socketFetch: SocketFetch
  /** True between a good `begin` and `end`. */
  isOpen: () => boolean
  /**
   * Open the session. The helper waits for a quiet user.
   *
   * @param stepRan - A step of the batch ran before, so its refs can be old.
   * @returns The error body of the step, or null when the input can start.
   */
  begin: (stepRan: boolean) => Promise<Record<string, unknown> | null>
  /** End the session. No effect when it is not open, so `end` goes out one time. */
  end: () => Promise<void>
}

/** Make the session of one batch. It sends nothing before `begin`. */
export function createInputSession(deps: InputSessionDeps): InputSession {
  let id: string | undefined

  return {
    socketFetch: (route, body, opts) =>
      deps.socketFetch(route, id === undefined ? body : { ...body, inputSession: id }, opts),
    isOpen: () => id !== undefined,
    begin: async (stepRan) => {
      const changed = await helperChanged(deps)
      if (changed) return changed
      const res = await deps.socketFetch(
        "inputSession",
        { op: "begin" },
        deps.signal ? { signal: deps.signal } : undefined,
      )
      if (isErrorBody(res.status, res.body)) return errorBody(res.status, res.body)
      const { session, humanSeen, userInput } = (res.body ?? {}) as Record<string, unknown>
      if (typeof session !== "string" || session === "") {
        return { ok: false, error: "the helper gave no input session, so no input was sent" }
      }
      id = session
      // Only a clear `false` proves that the earlier results are still good.
      if (!stepRan || humanSeen === false) return null
      // An older helper gives no class.
      const kind = typeof userInput === "string" ? userInput : "unknown"
      return {
        ok: false,
        code: "yielded_to_human",
        error: `the user was active before the first input, so the results of the earlier steps can be old. Last input of the user: ${kind.replaceAll("_", " ")}. No input was sent. Read the screen again`,
        userInput: kind,
      }
    },
    end: async () => {
      if (id === undefined) return
      const open = id
      id = undefined
      await deps.endInputSession(open)
    },
  }
}
