/**
 * A local copy of the core background port contract (PROPOSAL 7.4 and 7.5).
 *
 * TO BE REPLACED by `@minimal-agent/core/plugin-api/types/background` when
 * core lands it. Core does not export these types yet, so this module
 * mirrors the names and shapes of the proposal. Keep the names identical, so
 * the switch is an import change only. Do not add fields that the proposal
 * does not have.
 *
 * Pure types. No IO.
 *
 * @module lib/types
 */

/** The final result of a tool call. Mirrors core `ToolResult`. */
export interface ToolResult {
  readonly content: string
  readonly isError: boolean
  /** The public outcome of the phase 2 seam table. Opaque to ma-jobs. */
  readonly outcome?: unknown
}

/** Who asked for a promote. */
export type PromoteTrigger = "user" | "policy" | "model"

/** A promote request. */
export interface PromoteRequest {
  readonly trigger: PromoteTrigger
  readonly reason?: string
}

/** The job timeout of a promoted call: ms from the promote, or no timeout. */
export type BackgroundJobTimeout = number | "infinite"

/** The manifest `background` object of a tool, as declared. */
export interface ManifestBackgroundPolicy {
  readonly promotable?: boolean
  readonly autoPromoteAfterMs?: number | null
  readonly allowModelRequest?: boolean
  readonly jobTimeoutMs?: BackgroundJobTimeout
}

/** What core gives the job service when a call is promoted. */
export interface AdoptRequest {
  readonly sessionId: string
  readonly callId: string
  readonly tool: string
  readonly input: unknown
  /** The raw FINAL result of the call. Core runs the completion pipeline in `post()`. */
  readonly pending: Promise<ToolResult>
  readonly control: { readonly signal: AbortSignal; abort(reason: string): void }
  readonly trigger: PromoteTrigger
  readonly background: ManifestBackgroundPolicy
  /** From `ctx.call.describeHandle`, when the tool set one. */
  readonly describeHandle?: () => string
  readonly startedAt: number
}

/** The answer to an adopt. There is no refusal (E1). */
export interface AdoptResult {
  readonly ok: true
  readonly jobId: string
  readonly logPath: string
  readonly handle: ToolResult
}

/** The port that the job service provides to core. */
export interface BackgroundPort {
  adopt(req: AdoptRequest): Promise<AdoptResult>
}

/** The final status of a job, as core sees it. */
export type JobEndStatus = "done" | "failed" | "timedout" | "stopped" | "lost"

/** The status view of one job. */
export interface JobStatusView {
  readonly jobId: string
  readonly tool: string
  readonly callId?: string
  readonly status: "queued" | "running" | JobEndStatus
  readonly startedAt: number
  readonly settledAt?: number
  readonly summary: string
}

/** A job that no tool call owns. */
export interface JobStartSpec {
  readonly tool: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string>
  readonly timeoutMs: number | null
  readonly description?: string
}

/** The client that tool handlers get as `ctx.jobs`. */
export interface JobsClient {
  start(spec: JobStartSpec): Promise<{ jobId: string }>
  status(jobId: string): Promise<JobStatusView | undefined>
  stop(jobId: string, reason?: string): Promise<boolean>
  list(): Promise<readonly JobStatusView[]>
}

/** The final outcome of a job that the job service posts to core. */
export interface JobCompletion {
  readonly jobId: string
  /** Absent for a `JobsClient.start` job. */
  readonly callId?: string
  readonly tool: string
  readonly title: string
  readonly status: JobEndStatus
  /** Raw. `post()` clamps it. The full text is in `result.json` and the log. */
  readonly result: ToolResult
  readonly exitCode?: number
  readonly startedAt: number
  readonly settledAt: number
  /** For example "the harness stopped before the job finished". */
  readonly note?: string
}

/** The answer of `post()`. ma-jobs archives the job on every answer. */
export type PostAnswer = "accepted" | "duplicate" | "orphan"

/** The sink that core gives to the port provider as `ctx.agent.jobResults`. */
export interface JobResultSink {
  /** Idempotent by `jobId`. */
  post(c: JobCompletion): PostAnswer
}
