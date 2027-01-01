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
 * `plugin-api/src/types/host-capabilities.ts` (`PluginHost`, `LlmCompleteApi`,
 * `LlmForkApi`).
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
  | "unknown"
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
  /** The text before the cut of a cut reply. Absent in an older core. */
  partialText?: string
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

// ---------------------------------------------------------------------------
// Capability host (llm:fork)
// ---------------------------------------------------------------------------

/** Where the fork instruction goes. Mirror of `LlmForkTail`. */
export type LlmForkTail = "with-last-reply" | "prefix" | "merge"

/** Request for {@link LlmForkApi.forkLive}. Mirror of `LlmForkRequest`. */
export interface LlmForkRequest {
  instruction: string
  purpose: LlmSidePurpose
  /** Core default `with-last-reply`. */
  tail?: LlmForkTail
  signal?: AbortSignal
  /** Core default 120000. */
  timeoutMs?: number
  /** Absent: the model min cache size, else 1024. */
  minPrefixTokens?: number
}

/**
 * How a fork ended. Mirror of `LlmForkKind`. Only `ok`, `tool-call`,
 * `error` and `aborted` can send a request. The `string` arm keeps a kind
 * that a later core adds.
 */
export type LlmForkKind =
  | "ok"
  | "tool-call"
  | "error"
  | "aborted"
  | "tail-invalid"
  | "unavailable"
  | "unsupported"
  | "no-snapshot"
  | "stale-snapshot"
  | "prefix-too-small"
  | "privacy-blocked"
  | "prefix-changed"
  | "busy"
  | (string & {})

/** Why a fork ended with kind `error`. Mirror of `LlmForkErrorReason`. */
export type LlmForkErrorReason = "timeout" | "auth" | "transport" | "other"

/** Token usage of a fork. Slice of the core `CanonicalUsage`. */
export interface LlmForkUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
}

/** Result of {@link LlmForkApi.forkLive}. Mirror of `LlmForkResult`. Never thrown. */
export interface LlmForkResult {
  kind: LlmForkKind
  ok: boolean
  text: string
  usage?: LlmForkUsage
  costUsd?: number
  durationMs: number
  prefixHash: string
  liveInputTokens?: number
  model: string
  provider: string
  stopReason?: string
  reason?: LlmForkErrorReason
  detail?: string
  /** The text before the cut of a cut reply. Absent in an older core. */
  partialText?: string
}

/** What {@link LlmForkApi.available} reports. Mirror of `LlmForkAvailability`. */
export interface LlmForkAvailability {
  ok: boolean
  prefixHash?: string
  approxTokens?: number
  ageMs?: number
}

/**
 * The `llm:fork` capability. Mirror of `LlmForkApi`. Call each method on
 * the host object: the core provider uses `this`.
 */
export interface LlmForkApi {
  available(): LlmForkAvailability
  forkLive(req: LlmForkRequest): Promise<LlmForkResult>
}

/** The capability host slice this plugin narrows. Mirror of `PluginHost`. */
export interface PluginHost {
  llm?: LlmCompleteApi
  models?: ModelsReadApi
  /** `llm:fork`: absent when the capability is not granted. */
  llmFork?: LlmForkApi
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

/** The live target of the session. Mirror of the host's `TargetSnapshot`. */
export interface TargetSnapshot {
  credentialName?: string
  providerId?: string
  model: string
  effort?: string
}

/** Run-mode fact (`ctx.run`). Mirror of the host's `RunModeFact`. */
export interface RunModeFact {
  mode: string
  interactive: boolean
  subagent?: { id: string; role?: string; leadSid?: string }
  providerId?: string
  dryRun?: boolean
  /** The live target, read at dispatch time. Not the boot model. */
  target?: TargetSnapshot
}

/**
 * The slice of `HookHandlerContext` the summary job uses. The core `emit`
 * is not optional. The mirror makes it optional for tests.
 */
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
  emit?: (channel: string, payload?: unknown) => void
}

/** Token usage of the main turn. Slice of the core `CanonicalUsage`. */
export interface TurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
}

/**
 * Payload of the `turn.didEnd` and `turn.aborted` channels. Mirror of
 * `TurnEndPayload` (core `src/sdk/lifecycle.ts`). A normal end goes to
 * `turn.didEnd`. A user abort (`aborted: true`) and a throw (`error` set,
 * no `aborted`) go to `turn.aborted`.
 */
export interface TurnEndPayload {
  ok: boolean
  aborted?: boolean
  error?: string
  /** Usage of the main-turn responses only. Side calls and forks are not in it. */
  usage?: TurnUsage
  /** Wall time of the run, in ms. */
  durationMs?: number
  /** Price of `usage` in USD. Absent when a model has no price. */
  costUsd?: number
  /** The raw `source` run option, for example `"memory-summary"`. */
  source?: string
}

/** Payload of the `turn.willStart` channel. Mirror of `TurnWillStartPayload`. */
export interface TurnWillStartPayload {
  text: string
  sid?: string
  agentMode?: string
  /**
   * The raw plugin source of a `prompt.inject` turn, for example
   * `"memory-summary"`, with no `inject:` prefix. Only the cli fills it.
   * Absent for a typed prompt.
   */
  source?: string
}

/**
 * Payload of a `prompt.inject` emit (cli `repl-prompt-inject.ts`).
 *
 * 1. `text`: the prompt text. A blank text is ignored.
 * 2. `source`: the free-form plugin source. The cli gives it to the turn as
 *    `TurnWillStartPayload.source` and `TurnEndPayload.source`.
 * 3. `ownTurn`: set it to `true` when the inject must run in its own turn.
 *    Then the text never drains into a running turn at a tool boundary. The
 *    cli reads it only when it is exactly `true`.
 */
export interface PromptInjectPayload {
  text: string
  source?: string
  ownTurn?: true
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
