/**
 * LOCAL structural re-declaration of the host plugin-contract slice this
 * plugin consumes. An external plugin may NOT import host code
 * (`@minimal-agent/plugin-api` or core `src/...`), not even type-only. It
 * must be able to live in its own repository. TypeScript types are structural
 * and erased at runtime, so the real host contexts the loader passes satisfy
 * these while we type-check standalone.
 *
 * Source of truth in the host: `plugin-api/src/types/plugin.ts` (`TUIContext`,
 * `TUITrigger`, `TUIResult`, `PromptFragmentContext`) and
 * `plugin-api/src/types/host-capabilities.ts` (`PluginHost` / `LlmCompleteApi`).
 * Kept to the fields the handlers + their tests use.
 *
 * @module memory/lib/host-types
 */

/**
 * Free-form key/value pairs serialized into RFC 5424 STRUCTURED-DATA.
 * Mirror of the host's `StructuredData`.
 */
export type StructuredData = Readonly<Record<string, string | number | boolean>>

/**
 * Plugin-scoped syslog-style logger. Mirror of the host's `PluginLogger`
 * (`plugin-api/src/types/logger.ts`): eight RFC 5424 severity methods, each
 * `(source, message, sd?) => void`. Structural, so the host's real logger and
 * any test stub with this shape satisfy it.
 */
export interface PluginLogger {
  emergency(source: string, message: string, sd?: StructuredData): void
  alert(source: string, message: string, sd?: StructuredData): void
  critical(source: string, message: string, sd?: StructuredData): void
  error(source: string, message: string, sd?: StructuredData): void
  warn(source: string, message: string, sd?: StructuredData): void
  notice(source: string, message: string, sd?: StructuredData): void
  info(source: string, message: string, sd?: StructuredData): void
  debug(source: string, message: string, sd?: StructuredData): void
}

/** What triggered a TUI handler. Mirror of the host's `TUITrigger`. */
export type TUITrigger =
  | {
      type: "inline_tag"
      name: string
      attrs: Record<string, string>
      body: string
      self_closing: boolean
    }
  | {
      type: "tool"
      name: string
      input: Record<string, unknown>
      tool_use_id: string
    }

/**
 * The slice of `TUIContext` the memory tool/inline handlers read, plus the
 * fields their tests construct. Mirror of the host's `TUIContext`.
 */
export interface TUIContext {
  trigger: TUITrigger
  packageDir: string
  cwd: string
  env: Record<string, string>
  abort: AbortSignal
  stdout: NodeJS.WriteStream
  stdin: NodeJS.ReadStream
  stderr: NodeJS.WriteStream
  log: PluginLogger
}

/** The result a memory handler returns. Mirror of the relevant `TUIResult` arms. */
export type TUIResult =
  | { kind: "rendered"; ansi: string }
  | { kind: "tool_result"; content: string; is_error?: boolean; display?: string }

// ---------------------------------------------------------------------------
// Capability host (llm:complete)
// ---------------------------------------------------------------------------

/** A one-shot host-brokered completion request. Mirror of `LlmCompleteRequest`. */
export interface LlmCompleteRequest {
  model?: string
  system: string
  userText: string
  maxTokens?: number
  timeoutMs?: number
}

/** Purpose of a side call. Mirror of `LlmSidePurpose`. */
export type LlmSidePurpose = "title" | "summary" | "aux"

/** Request for {@link LlmCompleteApi.request}. Mirror of `LlmSideRequest`. */
export interface LlmSideRequest extends LlmCompleteRequest {
  purpose?: LlmSidePurpose
  thinking?: "off" | "default"
  effort?: "low" | "medium" | "high"
  abortSignal?: AbortSignal
  maxUsdPerMTokIn?: number
  maxUsdPerMTokOut?: number
  allowOtherProvider?: boolean
}

/** Token usage of one side call. Mirror of `LlmSideUsage`. */
export interface LlmSideUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

/** Stop reason of a side call. Mirror of `LlmSideStopReason`. */
export type LlmSideStopReason =
  | "end_turn"
  | "max_tokens"
  | "refusal"
  | "timeout"
  | "aborted"
  | "error"
  | (string & {})

/** Why a side call stopped before or after the send. Mirror of `LlmSideReason`. */
export type LlmSideReason =
  | "no-model"
  | "unknown-model"
  | "over-ceiling"
  | "unknown-price"
  | "other-provider"
  | "no-session-provider"
  | "auth"
  | "timeout"
  | "aborted"
  | "transport"
  | "invalid-json"

/** Result of {@link LlmCompleteApi.request}. Mirror of `LlmSideResult`. */
export interface LlmSideResult {
  text: string
  json?: unknown
  stopReason: LlmSideStopReason
  model: string
  provider: string
  usage: LlmSideUsage
  costUsd?: number
  latencyMs: number
  reason?: LlmSideReason
  detail?: string
}

/** The `llm:complete` capability. Mirror of the host's `LlmCompleteApi`. */
export interface LlmCompleteApi {
  complete(req: LlmCompleteRequest): Promise<string>
  request?(req: LlmSideRequest): Promise<LlmSideResult>
}

/** Result of {@link ModelsReadApi.utilityFor}. Mirror of `ResolvedUtilityModel`. */
export interface ResolvedUtilityModel {
  modelId: string
  providerId: string
  structured: "json_schema" | "none"
  thinkingOff?: boolean
  effort?: "low" | "medium" | "high"
  stream?: "off" | "required"
}

/** The slice of a model view this plugin reads. Mirror of `ModelView`. */
export interface ModelViewSlice {
  id: string
  providerId: string
}

/** The `models:read` capability slice. Mirror of `ModelsReadApi`. */
export interface ModelsReadApi {
  utilityFor?(providerId?: string): ResolvedUtilityModel | undefined
  /** The model of `providerId` by id or alias. `undefined` when that provider does not serve it. */
  findForProvider?(idOrAlias: string, providerId: string): ModelViewSlice | undefined
}

/** The capability host slice this plugin narrows. Mirror of `PluginHost`. */
export interface PluginHost {
  llm?: LlmCompleteApi
  models?: ModelsReadApi
}

// ---------------------------------------------------------------------------
// Hook handler context (turn.didEnd)
// ---------------------------------------------------------------------------

/**
 * Main-agent identity slice. Mirror of the host's `AgentContext`. It has no
 * provider: the live provider is in `ctx.run.providerId`. `model` is the
 * boot model and does not follow a later model switch.
 */
export interface AgentContextSlice {
  sessionId: string
  pid: number
  model?: string
}

/** Run-mode fact (`ctx.run`). Mirror of the host's `RunModeFact`. */
export interface RunModeFact {
  mode: string
  interactive: boolean
  subagent?: { id: string; role?: string; leadSid?: string }
  providerId?: string
  dryRun?: boolean
}

/** The slice of `HookHandlerContext` the summary job uses. */
export interface HookHandlerContext {
  channel: string
  packageDir: string
  cwd: string
  env: Record<string, string>
  abort: AbortSignal
  log: PluginLogger
  host?: PluginHost
  agent?: AgentContextSlice
  run?: RunModeFact
}

/** Payload of the `turn.didEnd` channel. Mirror of `TurnEndPayload`. */
export interface TurnEndPayload {
  ok: boolean
  aborted?: boolean
  error?: string
}

/**
 * The slice of `PromptFragmentContext` the memory-load fragment reads (cwd +
 * the capability host for `ctx.host.llm.complete`), plus the fields the load
 * test constructs. Mirror of the host's `PromptFragmentContext`.
 */
export interface PromptFragmentContext {
  packageDir: string
  cwd: string
  env: Record<string, string>
  sessionId?: string
  abort: AbortSignal
  stderr: NodeJS.WriteStream
  log: PluginLogger
  host?: PluginHost
  /** Prompt template access (`ctx.prompts`). Absent when the host wires no provider. */
  prompts?: PluginPrompts
}

/** The slice of `ctx.prompts` this plugin uses. Mirror of `PluginPromptsContext`. */
export interface PluginPrompts {
  render(name: string, vars?: Readonly<Record<string, string | number | boolean>>): string
  expand(text: string): string
}
