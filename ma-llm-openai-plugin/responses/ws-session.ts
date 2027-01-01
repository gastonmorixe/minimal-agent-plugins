/**
 * Send a Responses request by WebSocket or by HTTP, and keep the continuation
 * state of each session.
 *
 * Core owns the sockets. This module selects the transport, plans a delta (see
 * `ws-continuation.ts`), and changes to HTTP when a WebSocket send fails before
 * the first event. After the first event it never sends a second request.
 *
 * The switch is {@link OPENAI_WEBSOCKET_ENV}. The default is off, and the
 * request is then the same HTTP request as before.
 *
 * @module llm/providers/openai/responses/ws-session
 */

import { createHash } from "node:crypto"

import { classifyUpstreamError, tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"
import type { RunContext } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type {
  NetworkClient,
  NetworkResponse,
  WebSocketPool,
} from "@minimal-agent/core/plugin-api/net/types"

import { isSharedSessionKey } from "../headers.ts"
import type { CanonicalRequest } from "../lib/canonical-request.ts"
import { isMissingFileError } from "../media-upload.ts"
import { setOpenAIRateLimits } from "../session-info.ts"

import type { OpenAIResponsesInputItem, OpenAIResponsesRequestBody } from "./request-body.ts"
import type { OpenAIResponsesEvent } from "./response-stream.ts"
import {
  type BodyFingerprint,
  type ContinuationRecord,
  createRecord,
  fingerprintBody,
  planDelta,
} from "./ws-continuation.ts"
import {
  codexRateLimitHeaders,
  nestedErrorText,
  ReplyGuard,
  type ResponsesErrorInfo,
  readResponsesError,
  WS_CONNECTION_LIMIT_CODE,
} from "./ws-events.ts"

/** Set this variable to `1` to use the WebSocket transport. */
export const OPENAI_WEBSOCKET_ENV = "MINIMAL_AGENT_OPENAI_WEBSOCKET"

/** After a handshake failure, a stall or 2 failures in sequence, use HTTP for this time. */
export const WS_COOLDOWN_MS = 300_000

/** Handshake header of the ChatGPT backend. The API key endpoint does not need it. */
const OAUTH_BETA = "responses_websockets=2026-02-06"

/** The reason for HTTP when {@link OPENAI_WEBSOCKET_ENV} is not `1`. */
const SWITCH_OFF = "switch off"

/** Input of {@link sendResponses}. */
export interface SendResponsesInput {
  /** The FULL wire body, after all changes of the adapter. */
  body: OpenAIResponsesRequestBody
  /** The HTTP headers. The WebSocket headers are made from them. */
  headers: Record<string, string>
  url: string
  ctx: Pick<RunContext, "auth" | "sessionId" | "debug" | "fork" | "turnSignal">
  req: Pick<CanonicalRequest, "purpose" | "signal">
  networkClient: NetworkClient
  /** Use HTTP for this send, for example for the inline retry after a missing file. */
  forceHttp?: boolean
  /** Clock in milliseconds, for tests. */
  now?: () => number
}

/** Result of {@link sendResponses}. */
export interface SentResponses {
  response: NetworkResponse
  /**
   * Put this around the parsed events, before the translator. It makes the
   * continuation record. It also throws a tagged error for a late error event.
   * For an HTTP response it gives the same events back.
   *
   * @param events - The parsed events of `response.body`.
   * @param frameLost - True when the parser lost a frame.
   */
  tap(
    events: AsyncIterable<OpenAIResponsesEvent>,
    frameLost: () => boolean,
  ): AsyncIterable<OpenAIResponsesEvent>
}

/** The state of one session and URL. */
interface Session {
  connectionKey: string
  record?: ContinuationRecord
  /** Number of the last WebSocket send. An older reply cannot write the record. */
  turn: number
  /** The guard of the last WebSocket send. It has the id of that reply. */
  guard?: ReplyGuard
  failures: number
  cooldownUntil: number
  lastUsed: number
}

/** The state for one socket pool, thus for one network client. */
class PoolState {
  readonly sessions = new Map<string, Session>()
  /** URLs that refused the upgrade with 426. */
  readonly refusedUrls = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly pool: WebSocketPool) {}

  /** Release each record with no socket, and each session with no recent use. */
  sweep(now: number): void {
    for (const [id, session] of this.sessions) {
      const socket = this.pool.status(session.connectionKey)
      if (socket?.connectionId !== session.record?.connectionId) session.record = undefined
      if (!socket && now - session.lastUsed >= WS_COOLDOWN_MS) this.sessions.delete(id)
    }
  }

  /** Sweep later too, because an idle session sends no request that can start a sweep. */
  sweepLater(now: () => number): void {
    if (this.timer || this.sessions.size === 0) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.sweep(now())
      this.sweepLater(now)
    }, WS_COOLDOWN_MS)
    this.timer.unref()
  }
}

// Core gives a new view of the network client to each request, but each view
// has the same pool object.
const states = new WeakMap<WebSocketPool, PoolState>()

function stateOf(pool: WebSocketPool): PoolState {
  let state = states.get(pool)
  if (!state) {
    state = new PoolState(pool)
    states.set(pool, state)
  }
  return state
}

/** Test seam: the state of a pool. */
export function _wsStateForTest(pool: WebSocketPool): {
  readonly sessions: ReadonlyMap<string, Readonly<Session>>
  sweep(now: number): void
} {
  return stateOf(pool)
}

/**
 * The cause for a request that must not touch the WebSocket state, or
 * undefined. A fork, a title and a compaction are not part of the live chain.
 */
function outsideChain(input: SendResponsesInput): string | undefined {
  const { body, ctx, req, networkClient } = input
  if (process.env[OPENAI_WEBSOCKET_ENV] !== "1") return SWITCH_OFF
  if (!networkClient.webSockets) return "no WebSocket transport"
  if (ctx.fork) return "fork"
  if (req.purpose) return `purpose ${req.purpose}`
  if (!ctx.sessionId || isSharedSessionKey(ctx.sessionId)) return "no session identity"
  if (ctx.auth.kind === "custom") return "custom auth"
  if (body.store !== false || body.stream !== true) return "store or stream value"
  if (body.previous_response_id !== undefined) return "caller continues a response"
  return undefined
}

function handshakeHeaders(headers: Record<string, string>, oauth: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (key !== "accept" && key !== "content-type") out[key] = value
  }
  if (oauth) {
    const beta = out["openai-beta"]
    out["openai-beta"] = beta ? `${beta}, ${OAUTH_BETA}` : OAUTH_BETA
  }
  return out
}

/** The pool key. The headers hold the credential, so the key has only their hash. */
function connectionKeyOf(
  sessionId: string,
  url: string,
  model: string,
  headers: Record<string, string>,
): string {
  const sorted = Object.entries(headers).sort(([a], [b]) => (a < b ? -1 : 1))
  const hash = createHash("sha256").update(JSON.stringify(sorted)).digest("hex")
  return JSON.stringify([sessionId, url, model, hash])
}

/** Longest server message in an error text. */
const MAX_ERROR_CHARS = 300

/**
 * The `response.create` message. The guide says that `stream` is not used. But
 * Codex sends it to the ChatGPT backend, so the message keeps it for OAuth.
 */
function createMessage(
  body: OpenAIResponsesRequestBody,
  oauth: boolean,
  delta?: { previousResponseId: string; input: OpenAIResponsesInputItem[] },
): string {
  const { stream, ...rest } = body
  return JSON.stringify({
    type: "response.create",
    ...rest,
    ...(oauth ? { stream } : {}),
    ...(delta ? { previous_response_id: delta.previousResponseId, input: delta.input } : {}),
  })
}

function fileIds(body: OpenAIResponsesRequestBody): string[] {
  if (!Array.isArray(body.input)) return []
  return body.input.flatMap((item) =>
    item.type === "message"
      ? item.content.flatMap((part) => ("file_id" in part ? [part.file_id] : []))
      : [],
  )
}

/** The same response with a body that was read already. */
function withText(response: NetworkResponse, text: string): NetworkResponse {
  return {
    status: response.status,
    headers: response.headers,
    transport: response.transport,
    ok: response.ok,
    body: new Blob([text]).stream(),
    text: async () => text,
    json: async <T>() => JSON.parse(text) as T,
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * Decide if a full HTTP request can correct an error that came before the
 * first event. Each 4xx on a delta can come from the server state, but not a
 * 401 or a 429. A missing file needs the inline retry of the adapter.
 */
function fullCanSucceed(
  status: number,
  text: string,
  delta: boolean,
  body: OpenAIResponsesRequestBody,
): boolean {
  const info = readResponsesError(parseJson(text))
  const code = info?.code ?? info?.type
  if (code === WS_CONNECTION_LIMIT_CODE) return true
  if (!delta) return false
  if (/previous[_ ]response/i.test(`${code} ${info?.message}`)) return true
  if (status === 404 && isMissingFileError(status, text, fileIds(body))) return false
  return status < 500 && status !== 401 && status !== 429
}

/**
 * Read an error event that comes after the first event.
 *
 * An error that core calls permanent stops the turn. On a delta, the cause can
 * be the server state. Such an error is thus transient: there is no record now,
 * so the next attempt sends the full input and gets the real class. The same is
 * true for a socket at its time limit.
 *
 * With no status, the code alone sets the class, as in the translator.
 *
 * @returns `error`: the error to throw, or undefined when the translator can
 * handle the event. `failure`: true for a server failure, for the cooldown.
 */
function readLateError(
  info: ResponsesErrorInfo,
  delta: boolean,
  event: OpenAIResponsesEvent,
): { error?: Error; failure: boolean } {
  const c = classifyUpstreamError({
    httpStatus: info.status,
    // The translator does not read the type. The HTTP path does.
    upstreamCode: info.status === undefined ? info.code : (info.code ?? info.type),
    retryAfter: info.headers["retry-after"] ?? null,
  })
  const atLimit = (info.code ?? info.type) === WS_CONNECTION_LIMIT_CODE
  const failure = !atLimit && c.errorClass === "transient" && c.category !== "rate_limit"
  const retryFull = atLimit || (delta && c.errorClass === "permanent" && c.category !== "billing")
  if (info.status === undefined && !retryFull) return { failure }
  // The event can hold a copy of the request, so it is not in the text.
  const code = info.code ?? info.type ?? "unknown"
  const message = info.message.slice(0, MAX_ERROR_CHARS)
  const error = new Error(`OpenAI Responses API ${info.status ?? event.type}: ${code}: ${message}`)
  // Core refreshes the token and sends again in the same attempt when it finds a
  // 401 in the text. Here the user can see a part of the reply already.
  Object.assign(error, { skipAuthRefresh: true })
  return {
    error: tagUpstreamError(
      error,
      retryFull ? { streamErrorType: "api_error", errorClass: "transient" } : c,
    ),
    failure,
  }
}

/** Data of one WebSocket send that the tap needs. */
interface WsReply {
  state: { pool: WebSocketPool; session: Session; now: () => number }
  key: string
  turn: number
  guard: ReplyGuard
  print: BodyFingerprint
  connectionId: string | undefined
  delta: boolean
  signal: AbortSignal | undefined
  /** Stop the stall watch. */
  settle: () => void
}

function noteFailure(session: Session, now: number, cooldown: boolean): void {
  session.failures++
  session.lastUsed = now
  if (cooldown || session.failures >= 2) {
    session.cooldownUntil = now + WS_COOLDOWN_MS
    session.failures = 0
  }
}

async function* tapReply(
  reply: WsReply,
  events: AsyncIterable<OpenAIResponsesEvent>,
  frameLost: () => boolean,
): AsyncIterable<OpenAIResponsesEvent> {
  const { session, pool, now } = reply.state
  const done: Array<{ index: number; item: unknown }> = []
  let opened = 0
  let ended = false
  try {
    for await (const event of events) {
      // The end of the reply before this one. Stop, as when the socket closes.
      if (reply.guard.isPrevious(event)) break
      switch (event.type) {
        case "codex.rate_limits": {
          const headers = codexRateLimitHeaders(event)
          if (headers) setOpenAIRateLimits(headers)
          break
        }
        case "response.output_item.added":
          opened++
          break
        case "response.output_item.done": {
          const { item, output_index: index } = event as { item?: unknown; output_index?: number }
          done.push({ index: index ?? done.length, item })
          break
        }
        case "response.completed": {
          ended = true
          reply.settle()
          session.failures = 0
          session.lastUsed = now()
          const { response } = event as { response?: { id?: string; output?: unknown } }
          const listed = Array.isArray(response?.output) ? response.output.length : 0
          // The ChatGPT backend can give an empty list. Each other difference
          // means that an item is missing here.
          const complete = opened === done.length && (listed === 0 || listed === done.length)
          const current = session.turn === reply.turn && session.connectionKey === reply.key
          if (complete && current && !frameLost()) {
            const items = done.toSorted((a, b) => a.index - b.index).map((entry) => entry.item)
            session.record = createRecord(
              reply.print,
              reply.connectionId ?? "",
              response?.id ?? "",
              items,
            )
          }
          break
        }
        case "response.incomplete":
          ended = true
          reply.settle()
          break
        case "response.failed":
        case "error": {
          ended = true
          reply.settle()
          const info = readResponsesError(event)
          if (!info) break
          setOpenAIRateLimits(new Headers(info.headers))
          const { error, failure } = readLateError(info, reply.delta, event)
          if (failure) noteFailure(session, now(), false)
          if (error) throw error
          break
        }
      }
      yield event
    }
    // The socket closed in the reply. Core keeps the visible part or sends again.
    if (!ended && !reply.signal?.aborted) noteFailure(session, now(), reply.guard.foreign)
  } finally {
    reply.settle()
    // The credential or the model changed during this reply. Nobody uses this socket again.
    if (session.connectionKey !== reply.key) pool.close(reply.key)
  }
}

/**
 * Send one Responses request. Use the WebSocket when it is possible, else HTTP.
 *
 * The response of a failed WebSocket send goes to the caller only when a full
 * HTTP request cannot give a better result. The caller handles it the same as
 * an HTTP response.
 *
 * @param input - The full body and the request data.
 * @returns The response, and the tap for its events.
 */
export async function sendResponses(input: SendResponsesInput): Promise<SentResponses> {
  const { body, headers, url, ctx, req, networkClient } = input
  const now = input.now ?? Date.now
  const { signal } = req
  const http = async (reason: string): Promise<SentResponses> => {
    // With the switch off, a debug log is also the same as before.
    if (reason !== SWITCH_OFF) ctx.debug?.kv("transport", `http (${reason})`)
    const response = await networkClient.request({
      label: "openai.responses",
      method: "POST",
      url,
      headers,
      body: JSON.stringify(body),
      signal,
    })
    return { response, tap: (events) => events }
  }

  const outside = outsideChain(input)
  const pool = networkClient.webSockets
  if (outside || !pool) return http(outside ?? "no WebSocket transport")

  const state = stateOf(pool)
  state.sweep(now())
  const oauth = ctx.auth.kind === "oauth"
  const wsHeaders = handshakeHeaders(headers, oauth)
  const key = connectionKeyOf(ctx.sessionId, url, body.model, wsHeaders)
  const id = JSON.stringify([ctx.sessionId, url])
  const session: Session = state.sessions.get(id) ?? {
    connectionKey: key,
    turn: 0,
    failures: 0,
    cooldownUntil: 0,
    lastUsed: 0,
  }
  state.sessions.set(id, session)
  session.lastUsed = now()
  state.sweepLater(now)
  if (session.connectionKey !== key) {
    // A busy socket has a reply in progress. Its tap closes it at the end.
    if (!pool.status(session.connectionKey)?.busy) pool.close(session.connectionKey)
    session.connectionKey = key
    session.record = undefined
  }

  const socket = pool.status(key)
  if (socket?.busy) return http("socket busy")
  // Drop the record before each send. Only a completed reply makes a new one.
  const record = session.record
  session.record = undefined
  if (input.forceHttp) return http("forced")
  if (state.refusedUrls.has(url)) return http("upgrade refused before")
  if (now() < session.cooldownUntil) return http("cooldown")
  const print = fingerprintBody(body)
  if (!print) return http("input is not a list")

  const plan = planDelta(
    record && record.connectionId === socket?.connectionId ? record : undefined,
    body,
    print,
  )
  const delta = plan.kind === "delta"
  const turn = ++session.turn
  const guard = new ReplyGuard(socket !== undefined, session.guard?.completedId)
  session.guard = guard
  ctx.debug?.kv(
    "transport",
    delta
      ? `ws delta (${plan.input.length} of ${print.inputHashes.length} items)`
      : `ws full (${plan.reason})`,
  )

  // The watchdog aborts a stalled request with a `time_limit` reason.
  const onAbort = (): void => {
    const reason = signal?.reason as { kind?: unknown } | null | undefined
    if (reason?.kind === "time_limit") noteFailure(session, now(), true)
  }
  const settle = (): void => signal?.removeEventListener("abort", onAbort)
  signal?.addEventListener("abort", onAbort, { once: true })

  let response: NetworkResponse
  try {
    response = await networkClient.request({
      label: "openai.responses",
      method: "POST",
      url,
      headers: wsHeaders,
      body: createMessage(body, oauth, delta ? plan : undefined),
      signal,
      protocol: "ws",
      allowFetchFallback: false,
      webSocket: {
        connectionKey: key,
        ...(delta && socket ? { expectConnectionId: socket.connectionId } : {}),
        classify: guard.classify,
      },
    })
  } catch (error) {
    settle()
    if (signal?.aborted || ctx.turnSignal?.aborted) throw error
    const code = (error as { code?: unknown } | null)?.code
    if (code !== "ws_busy" && code !== "ws_connection_gone") {
      noteFailure(session, now(), code === "ws_connect_failed" || code === "ws_connect_timeout")
    }
    return http(typeof code === "string" ? code : "WebSocket error")
  }

  if (response.ok) {
    const reply: WsReply = {
      state: { pool, session, now },
      key,
      turn,
      guard,
      print,
      connectionId: response.transport.connectionId,
      delta,
      signal,
      settle,
    }
    return { response, tap: (events, frameLost) => tapReply(reply, events, frameLost) }
  }

  let text: string
  try {
    text = nestedErrorText(await response.text())
  } finally {
    settle()
  }
  const { status } = response
  const failed: SentResponses = { response: withText(response, text), tap: (events) => events }
  if (response.transport.handshakeRefused) {
    // Core refreshes the credential after a 401.
    if (status === 401) return failed
    if (status === 426) state.refusedUrls.add(url)
    else noteFailure(session, now(), true)
    return http(`handshake ${status}`)
  }
  if (guard.foreign) {
    // With a cooldown, a server that does this often does not get each turn two times.
    noteFailure(session, now(), true)
    return http("frame of a different reply")
  }
  setOpenAIRateLimits(response.headers)
  if (fullCanSucceed(status, text, delta, body)) return http(`WebSocket error ${status}`)
  if (status >= 500) noteFailure(session, now(), false)
  return failed
}
