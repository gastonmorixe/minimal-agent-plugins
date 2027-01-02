/**
 * Local type stubs mirroring minimal-agent's plugin contract.
 *
 * Why local copies?
 *   External plugins don't sit inside the agent's source tree, so they can't
 *   import `@minimal-agent/plugin-api` or `../../../src`, and a plugin should
 *   not reach into the agent's modules anyway. It talks to the host only
 *   through the context the loader passes in. TypeScript types are structural
 *   and erased at runtime, so a local mirror lets us type-check this plugin
 *   standalone (bun test, editor IntelliSense) while staying byte-compatible
 *   with the agent's real contract.
 *
 * Source of truth in the host: `plugin-api/src/types/plugin.ts` and
 * `plugin-api/src/types/host-capabilities.ts`. Keep the fields we use narrow;
 * update here if the host contract changes.
 *
 * @module lib/host-types
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import type { Transport } from "./transport.ts"

// ---------------------------------------------------------------------------
// Shared identity
// ---------------------------------------------------------------------------

/**
 * Boot-time identity of the host agent, shared with every handler context.
 * Mirror of `AgentContext`. We read `sessionId` (whose presence + inbox this
 * is), `pid` (liveness), `model`, and `version`.
 */
export interface AgentContext {
  /** Per-process session uuid. Same value the host's `getSessionId()` returns. */
  readonly sessionId: string
  /** Agent process id. */
  readonly pid: number
  /** Resolved model id the agent runs on. */
  readonly model: string
  /** Agent semver. */
  readonly version: string
}

// ---------------------------------------------------------------------------
// Host capability surface (the subset we declare in the manifest)
// ---------------------------------------------------------------------------

/** One row of the global session index (`sessions:read`). */
export interface SessionIndexEntry {
  readonly sid: string
  readonly createdAt: string
  readonly cwd: string
  readonly model: string
}

/** Liveness verdict the host computes (`sessions:read` meta). We surface it as a fallback. */
export type HostSessionLiveness =
  | {
      readonly status: "live"
      readonly source: string
      readonly pid?: number
      readonly since?: string
    }
  | { readonly status: "dead"; readonly source: string; readonly reason: string }
  | { readonly status: "unknown"; readonly source: string; readonly reason: string }

/** Always-available session metadata (`sessions:read` meta). Narrowed to what we read. */
export interface SessionMetaView {
  readonly sid: string
  readonly createdAt: string | null
  readonly cwd: string | null
  readonly model: string | null
  readonly agentVersion: string | null
  readonly recordCount: number
  readonly counts: Readonly<Record<string, number>>
  readonly firstPromptChars: number
  readonly firstPromptParts: readonly string[] | null
  readonly lastActivity: string | null
  readonly liveness: HostSessionLiveness
  readonly hasTasks: boolean
  readonly blobCount: number
}

/** One record in a {@link RecordWindow}. */
export interface RecordView {
  readonly index: number
  readonly kind: string
  readonly ts: string | null
  readonly previewChars: number
  readonly parts: readonly BodyPart[]
}

/** One piece of a record body, data only (core adds no prefix text). */
export interface BodyPart {
  readonly kind: string
  readonly text: string
  readonly toolName: string | null
  readonly role?: string
}

/** A stable, lazy window into a session's records (`sessions:read` window). */
export interface RecordWindow {
  readonly sid: string
  readonly items: readonly RecordView[]
  readonly total: number
  readonly firstIndex: number | null
  readonly lastIndex: number | null
}

/** Options for {@link SessionsReadApi.window}. */
export interface WindowOpts {
  readonly anchor: "start" | "end"
  readonly offset?: number
  readonly limit?: number
  readonly previewChars?: number
}

/** `sessions:read` — read-only access to the session store. Narrowed to what we call. */
export interface SessionsReadApi {
  list(opts?: {
    cwd?: string
    query?: string
    limit?: number
    offset?: number
  }): Promise<{ items: readonly SessionIndexEntry[]; total: number }>
  /** Fast saved-title lookup. Optional on hosts that predate this method. */
  title?(sid: string): string | null
  meta(sid: string): Promise<SessionMetaView | null>
  window(sid: string, opts: WindowOpts): Promise<RecordWindow | null>
}

/**
 * `intercom:transport` (host-brokered, NOT YET WIRED IN CORE) — the registry a
 * decoupled transport-provider plugin (the future `minimal-agent-cloud`) uses to
 * hand Intercom a remote {@link Transport} WITHOUT either plugin importing the
 * other. Same dependency-inversion shape core already uses for provider plugins
 * (`ProviderPlugin.register(ctx)` + a host registrar): the cloud plugin calls
 * `register(remoteTransport)`, Intercom calls `list()` and folds the results
 * into its {@link CompositeTransport}.
 *
 * This is a STUB declaration for A5: the host does not populate
 * `transportRegistry` yet (the core capability lands in a later pass — my other
 * lane), so today `ctx.host?.transportRegistry` is always `undefined` and
 * Intercom falls back to local-only. Declaring it now lets the wiring compile
 * and be ready, and documents the exact seam the cloud plugin fills.
 *
 * The registry traffics in objects satisfying Intercom's {@link Transport} shape
 * structurally; the cloud plugin re-declares the same shape locally (the
 * "re-declare the slice you consume as a local structural interface" rule) and
 * implements it. The host is a neutral broker that just holds + returns them.
 */
export interface TransportRegistryApi {
  /** A transport-provider plugin registers its remote transport here. */
  register(transport: Transport): void
  /** Intercom reads every registered remote transport to build its Composite. */
  list(): Transport[]
}

/**
 * The frozen capability host handed to the plugin as `ctx.host`. Only the
 * namespaces the manifest declared are populated; the rest are `undefined`,
 * so we always narrow before use.
 *
 * We declare `sessions` (the one capability the manifest requests today) and
 * `transportRegistry` (the stubbed remote-transport injection seam — absent
 * until the core capability is wired, so always narrowed before use). The host
 * populates other namespaces (clock, logger, ...) when granted, but this plugin
 * doesn't use them, so we don't re-declare their contracts here (a stale local
 * copy of a contract we never call is just drift waiting to happen). For
 * diagnostics the handlers use the always-present `ctx.log`, not `host.logger`.
 */
export interface PluginHost {
  readonly capabilities: readonly string[]
  readonly sessions?: SessionsReadApi
  /**
   * Remote-transport registry (`intercom:transport`). STUB: undefined until the
   * core capability is wired. Narrow before use (`if (ctx.host?.transportRegistry)`).
   */
  readonly transportRegistry?: TransportRegistryApi
}

// ---------------------------------------------------------------------------
// Tool handler context
// ---------------------------------------------------------------------------

/** A tool trigger: the model called one of this plugin's tools. */
export interface ToolTrigger {
  type: "tool"
  /** The tool name as declared in the manifest (`Peers`, `Send`, `Inbox`). */
  name: string
  /** Raw input the model produced. Validate before use. */
  input: Record<string, unknown>
  /** The tool_use id from the wire protocol. */
  tool_use_id?: string
}

/**
 * Runtime context passed to a tool-call handler. Mirror of `TUIContext`,
 * narrowed to the fields we consume.
 */
export interface TUIContext {
  trigger: ToolTrigger | { type: "inline_tag"; [k: string]: unknown }
  /** Absolute path to the plugin's own directory. */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment dict. */
  env: Record<string, string>
  /** Cancelled when the user aborts the turn or a timeout fires. */
  abort: AbortSignal
  stdout: NodeJS.WriteStream
  stdin: NodeJS.ReadStream
  stderr: NodeJS.WriteStream
  /** Boot-time agent identity. Optional only on the legacy back-compat path. */
  agent?: AgentContext
  /** Frozen capability host (only declared namespaces populated). */
  host?: PluginHost
}

/** A handler's return value. Mirror of `TUIResult`. */
export type TUIResult =
  | {
      kind: "tool_result"
      /** Sent back to the model. */
      content: string
      is_error?: boolean
      /** Optional ANSI body rendered in the transcript (no truncation). */
      display?: string
      /** Optional header content slot (after the icon+label). */
      displayHeader?: string
      /** Optional footer content slot (after the closing glyph). */
      displayFooter?: string
    }
  | { kind: "rendered"; ansi: string }
  | { kind: "interactive_result"; value: unknown }

export type TUIHandler = (ctx: TUIContext) => Promise<TUIResult>

// ---------------------------------------------------------------------------
// Live-area slot context
// ---------------------------------------------------------------------------

/**
 * Runtime context passed to a live-area slot handler. Mirror of
 * `LiveAreaHandlerContext`, narrowed to what we use.
 *
 * A slot is invoked at REPL start and then every `refreshMs`. It returns a
 * string (the row to paint), `null` (clear the row), or throws (clear + log).
 */
export interface LiveAreaHandlerContext {
  /** Absolute path to the plugin's own directory. */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts when the per-invocation timeout fires or the REPL is closing. */
  abort: AbortSignal
  stderr: NodeJS.WriteStream
  /** Monotonically increasing tick counter for this slot (0 on first call). */
  tick: number
  /**
   * Logical frame time (epoch ms). For a periodic tick it is a whole second,
   * and it can be up to about 400 ms in the future (the host calls the slot
   * before the frame). Use it for display text only. Undefined on an older host.
   */
  nowMs?: number
  /**
   * Fire-and-forget emit onto the shared plugin event bus. We use it to wake
   * an idle peer between turns via `emit("prompt.inject", {text, source})`.
   * Optional and best-effort: `undefined` (or a no-op) when constructed
   * without a bus (some tests).
   */
  emit?: (channel: string, payload?: unknown) => void
  /** Boot-time agent identity. Optional only on the legacy back-compat path. */
  agent?: AgentContext
  /** Capability host for the slot's declared `sessions:read` capability. */
  host?: PluginHost
}

export type LiveAreaHandler = (
  ctx: LiveAreaHandlerContext,
) => Promise<string | null> | string | null

// ---------------------------------------------------------------------------
// Event subscription context
// ---------------------------------------------------------------------------

/**
 * Runtime context passed to an event-subscription handler. Mirror of
 * `EventHandlerContext`, narrowed. We subscribe to `turn.didStart`,
 * `turn.didEnd`, and `agent.willStop` to enrich our presence record.
 */
export interface EventHandlerContext<TPayload = unknown> {
  /** The event name that triggered this invocation. */
  event: string
  /** Payload provided by the emitter. Shape is event-specific. */
  payload: TPayload
  /** Absolute path to the plugin's own directory. */
  packageDir: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Re-emit on the same bus. */
  emit: (event: string, payload?: unknown) => void
  /** Aborts when the agent is shutting down. */
  abort: AbortSignal
  stderr: NodeJS.WriteStream
  /** Boot-time agent identity. Optional only on the legacy back-compat path. */
  agent?: AgentContext
  /** Frozen capability host (only declared namespaces populated). */
  host?: PluginHost
}

export type EventHandler<TPayload = unknown> = (
  ctx: EventHandlerContext<TPayload>,
) => void | Promise<void>

/**
 * Origin of the text in a `prompt.submitted` payload. Mirror of the host's
 * `PromptSource`. `inject` = text from a `prompt.inject` emit (intercom,
 * sub-agents, cron, background jobs, cloud). Absent on older hosts.
 */
export type PromptSource = "user" | "command" | "expand" | "recovery" | "continue" | "inject"

/** Payload of the `prompt.submitted` event. Mirror of `PromptSubmittedPayload`, narrowed. */
export interface PromptSubmittedPayload {
  /** The prompt text (for `expand`, the expanded text). */
  text: string
  /** The working directory at submit time. */
  cwd: string
  /** The session id, or `null` when the host has no session yet. */
  sid: string | null
  /** Origin of the text. Absent on older hosts. */
  source?: PromptSource
}

// ---------------------------------------------------------------------------
// Hook handler context (editor.key, turn.willStart, ...)
// ---------------------------------------------------------------------------

/**
 * Runtime context passed to a hooks[] handler. Mirror of the host's
 * `HookHandlerContext`, narrowed to what mention + future intercom hooks use.
 *
 * Chain hooks (e.g. `turn.willStart`) receive `(payload, ctx)` and may return
 * `{payload}` to rewrite or `{halt: true}` to veto. Broadcast-sync hooks
 * (e.g. `editor.key`) mutate a mutable `result` on the payload in place.
 */
export interface HookHandlerContext {
  /** Channel name being dispatched (e.g. "editor.key", "turn.willStart"). */
  channel?: string
  /** Absolute path to the plugin's own directory. */
  packageDir?: string
  /** The agent's current working directory. */
  cwd: string
  /** Plugin-scoped environment. */
  env: Record<string, string>
  /** Aborts on bus disposal. */
  abort?: AbortSignal
  /** Listener priority post-clamping. */
  priority?: number
  /** The session sideband API. It renders the peer tags. */
  sideband?: SidebandApi
  /**
   * Emit on the agent bus. Routed by target channel shape (sync / async).
   * Used by editor.key to fan out to editor.footer.set / editor.buffer.styles /
   * editor.buffer.set.
   */
  emit: (channel: string, payload?: unknown) => void
  stderr?: NodeJS.WriteStream
  /** Boot-time agent identity. Optional only on the legacy back-compat path. */
  agent?: AgentContext
  /** Frozen capability host (only declared namespaces populated). */
  host?: PluginHost
}

/**
 * Result a chain-hook listener may return. `void` is pass-through.
 * `{payload}` rewrites the threaded payload; `{halt: true}` short-circuits.
 */
export type ChainResult<T> =
  | void
  | { payload: T }
  | { payload: T; halt: true }
  | { halt: true; reason?: string }

export type HookHandler = (payload: unknown, ctx: HookHandlerContext) => unknown

// ---------------------------------------------------------------------------
// Turn-attachment context (the `turnAttachments` manifest port)
// ---------------------------------------------------------------------------

/**
 * A model-facing content block. The host's turn-attachment registry expects
 * `toAttachment(): ContentBlock | null`; a text block satisfies that union
 * structurally, so we emit one without importing host code.
 */
export interface AttachmentTextBlock {
  type: "text"
  text: string
}

/**
 * Context handed to a turn-attachment factory at instantiation. Mirror of
 * the host's `TurnAttachmentContext`. Deliberately small.
 */
export interface TurnAttachmentContext {
  /** The host reports the outcome of each block to the producer. */
  deliveryReceipts?: true
  /** The live session id, or `null` when no session is plumbed through. */
  sessionId: string | null
  /** The loader's event bus, when present. Typed `unknown` by the host on purpose. */
  bus?: unknown
  /** The session sideband API. It renders the inbox tag. */
  sideband?: SidebandApi
}

/** The producer shape the host drains once per `Agent.run` at the user-content seam. */
export interface TurnAttachmentProducer {
  toAttachment(): AttachmentTextBlock | null
  /**
   * The outcome of a block that `toAttachment` returned, by object identity.
   * The host calls it only when the context has `deliveryReceipts`.
   */
  onDelivery?(block: AttachmentTextBlock, outcome: "answered" | "discarded"): void
}

export type TurnAttachmentFactory = (ctx: TurnAttachmentContext) => TurnAttachmentProducer
