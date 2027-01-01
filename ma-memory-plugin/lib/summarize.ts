/**
 * Memory summarizer: the LLM wrapper.
 *
 * One job: take the raw text of a `memory.md` file and return a short
 * markdown summary for the system prompt.
 *
 * ## Invariant: do not break
 *
 * The signature is `(memoryMd, opts) -> summary`. There is no
 * `previousSummary` parameter. Never add one.
 *
 * Why: a summary of a summary loses more data on each regen. The input is
 * always `memory.md` (the source of truth). So there is exactly one lossy
 * step between the source and the view, for any number of regens.
 *
 * @module memory/lib/summarize
 */

// The host owns auth, send and drain. This file calls only the injected
// `ctx.host.llm.request` (capability `llm:complete`). It imports no core code.
import { errorText } from "./error-text.ts"
import type { LlmSideRequest, LlmSideResult } from "./host-types.ts"

/**
 * Timeout of the side call, in ms (SPEC 5.4.3). Core clamps each side call
 * to 30000 ms (`MAX_SIDE_TIMEOUT_MS` in `src/plugins/host/providers/llm-side.ts`).
 * A larger value has no effect. Core enforces the limit and returns
 * `stopReason: "timeout"`.
 */
export const DEFAULT_TIMEOUT_MS = 30_000

/** Max output tokens of the side call (SPEC 5.4.3). */
export const SUMMARY_MAX_TOKENS = 8192

/** Renders one prompt asset of this plugin (`ctx.prompts.render`). */
export type RenderFn = (
  name: string,
  vars?: Readonly<Record<string, string | number | boolean>>,
) => string

/**
 * One side call through the host (`ctx.host.llm.request`, capability
 * `llm:complete`). The host does auth, send and drain. The job injects the
 * real `request`. Tests inject a fake.
 */
export type RequestFn = (req: LlmSideRequest) => Promise<LlmSideResult>

/** Configuration for one summarize() call. */
export interface SummarizeOptions {
  /** Model id used for the LLM call. Must be resolved by the caller. */
  model: string
  /**
   * Scope label, only used to seed the system prompt with the right
   * framing ("this codebase" vs "this user across projects").
   */
  scope: "global" | "project"
  /** Max wall-clock ms before the call stops. Defaults to {@link DEFAULT_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Maps to the side request `thinking`. */
  thinking?: "off" | "default"
  /** Side-call price ceiling, USD per 1M input tokens. */
  maxUsdPerMTokIn?: number
  /** Side-call price ceiling, USD per 1M output tokens. */
  maxUsdPerMTokOut?: number
  /** Abort signal of the background job. */
  abortSignal?: AbortSignal
  /** Let the host use a model of another provider (a configured model). */
  allowOtherProvider?: boolean
}

/** Result of {@link summarize}: the summary text and the model that wrote it. */
export interface SummarizeResult {
  /** Trimmed summary text. */
  text: string
  /** Provider id from the side call result. */
  provider: string
  /** Model id from the side call result. */
  model: string
}

/**
 * Injectable dependencies. Production callers pass the host
 * `ctx.host.llm.request`; tests inject a fake.
 */
export interface SummarizeDeps {
  /** Side call (`ctx.host.llm.request`, capability `llm:complete`). */
  requestFn?: RequestFn
  /** Prompt renderer (`ctx.prompts.render`). */
  render: RenderFn
}

/**
 * Thrown by {@link summarize} on each failure. The caller then keeps the
 * last good summary or injects the bullets.
 *
 * `kind` tells the caller what failed. `sent` is true when the request
 * went to the provider (a paid call), and false for a refusal before the
 * send.
 */
export class SummarizeError extends Error {
  readonly kind:
    | "no-model"
    | "auth-failed"
    | "send-failed"
    | "over-ceiling"
    | "timeout"
    | "empty-output"
    | "too-short"
    | "too-long"
  readonly sent: boolean
  constructor(
    kind: SummarizeError["kind"],
    message: string,
    options?: { cause?: unknown; sent?: boolean },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "SummarizeError"
    this.kind = kind
    this.sent = options?.sent ?? false
  }
}

/** Side call reasons of a refusal before the send (no paid call). */
const PRE_SEND_REASONS: ReadonlySet<string> = new Set([
  "no-model",
  "unknown-model",
  "over-ceiling",
  "unknown-price",
  "other-provider",
  "no-session-provider",
  "auth",
  "aborted",
])

/** Typed diagnostic id emitted when the `prompts.template` provider is missing. */
export const PROMPT_PROVIDER_MISSING_ID = "memory.prompt_provider_missing"

/** Core error name (CoreError static kind) for a missing template provider. */
const PROVIDER_MISSING_KIND = "PromptTemplateProviderMissingError"

/**
 * True when `e` (or its `cause` chain) is core's missing-provider error.
 * Matches by `kind` or `name` because a plugin cannot import core `src/`.
 */
export function isPromptProviderMissing(e: unknown): boolean {
  let cur: unknown = e
  for (let i = 0; i < 4 && cur instanceof Error; i++) {
    const k = (cur as { kind?: unknown }).kind
    if (k === PROVIDER_MISSING_KIND || cur.name === PROVIDER_MISSING_KIND) return true
    cur = cur.cause
  }
  return false
}

/** Error a render function throws when `ctx.prompts` is undefined. */
export function providerMissingError(): Error {
  const err = new Error("prompts.template provider is not available")
  err.name = PROVIDER_MISSING_KIND
  return err
}

/**
 * Floor and ceiling on output length, as a fraction of input length.
 * The summary must compress *and* not vanish.
 */
export const MIN_OUTPUT_RATIO = 0.05
export const MAX_OUTPUT_RATIO = 1.0

/**
 * Build the system prompt sent to the model. Exported for tests. The prose
 * lives in `plugins/memory/prompts/`; the scope branch (which framing line)
 * stays here as control flow. See `src/prompts/README.md`.
 *
 * @param scope - Which memory scope is being summarized.
 * @returns The rendered summarizer system prompt.
 */
export function buildSystemPrompt(scope: "global" | "project", render: RenderFn): string {
  const framingFile = scope === "global" ? "framing.global.md" : "framing.project.md"
  const scopeFraming = render(framingFile)
  return render("summarize.tmpl.md", { scopeFraming })
}

/**
 * Compress the raw `memory.md` text into a structured summary.
 *
 * Throws {@link SummarizeError} on each failure: auth, network, timeout,
 * empty, too short or too long output. The caller catches it and keeps the
 * last good summary or injects the bullets.
 */
export async function summarize(
  memoryMd: string,
  opts: SummarizeOptions,
  deps: SummarizeDeps,
): Promise<SummarizeResult> {
  const request = deps.requestFn
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  if (!request) {
    throw new SummarizeError(
      "send-failed",
      "no llm:complete capability granted (host.llm.request missing)",
    )
  }
  if (!opts.model) {
    throw new SummarizeError("no-model", "no summary model resolved")
  }

  let output: string
  let provider = ""
  let model = ""
  try {
    const req: LlmSideRequest = {
      model: opts.model,
      system: buildSystemPrompt(opts.scope, deps.render),
      userText: memoryMd,
      maxTokens: SUMMARY_MAX_TOKENS,
      timeoutMs,
      purpose: "summary",
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.maxUsdPerMTokIn !== undefined ? { maxUsdPerMTokIn: opts.maxUsdPerMTokIn } : {}),
      ...(opts.maxUsdPerMTokOut !== undefined ? { maxUsdPerMTokOut: opts.maxUsdPerMTokOut } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      ...(opts.allowOtherProvider ? { allowOtherProvider: true } : {}),
    }
    const res = await request(req)
    if (res.reason === "over-ceiling" || res.reason === "unknown-price") {
      throw new SummarizeError("over-ceiling", `side call refused: ${res.reason}`)
    }
    if (res.stopReason === "timeout") {
      throw new SummarizeError("timeout", `LLM call exceeded ${timeoutMs}ms`, { sent: true })
    }
    // A cut reply with text: the length checks below decide. A refusal here makes
    // the job pay again after each wait, with no end.
    const cutText = res.partialText
    // `unknown`: the server gave no stop reason. The length checks below decide.
    if (cutText === undefined && !["end_turn", "max_tokens", "unknown"].includes(res.stopReason)) {
      const why = res.reason ?? res.stopReason
      const sent = !PRE_SEND_REASONS.has(res.reason ?? "")
      throw new SummarizeError("send-failed", `LLM side call stopped: ${why}`, { sent })
    }
    output = cutText ?? res.text
    provider = res.provider
    model = res.model || opts.model
  } catch (e) {
    if (e instanceof SummarizeError) throw e
    throw new SummarizeError("send-failed", `LLM call failed: ${errorText(e)}`, {
      cause: e,
      sent: true,
    })
  }

  // Sanity checks.
  const trimmed = output.trim()
  if (trimmed.length === 0) {
    throw new SummarizeError("empty-output", "LLM returned empty response", { sent: true })
  }
  const inputLen = memoryMd.length
  const outputLen = trimmed.length
  if (outputLen < inputLen * MIN_OUTPUT_RATIO) {
    throw new SummarizeError(
      "too-short",
      `output ${outputLen} chars is < ${Math.floor(inputLen * MIN_OUTPUT_RATIO)} (${MIN_OUTPUT_RATIO * 100}% of input ${inputLen})`,
      { sent: true },
    )
  }
  if (outputLen > inputLen * MAX_OUTPUT_RATIO) {
    throw new SummarizeError(
      "too-long",
      `output ${outputLen} chars exceeds input ${inputLen}: did not compress`,
      { sent: true },
    )
  }

  return { text: trimmed, provider, model }
}
