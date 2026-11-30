/**
 * The slice of the plugin tool contract that the job tools read.
 *
 * A plugin does not import host runtime code, and TypeScript types are
 * erased at run time, so a local structural slice type-checks the handlers
 * and stays compatible with the host `TUIContext` and `TUIResult` of
 * `@minimal-agent/core/plugin-api/types/plugin`.
 *
 * @module lib/host-types
 */

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

/** The slice of the session sideband API that the job tools use. */
export type ToolSideband = Pick<SidebandApi, "ready" | "render" | "neutralize">

/** The context of a tool handler call. Only the fields that the tools read. */
export interface ToolContext {
  /** What triggered the handler. A tool call has `type: "tool"` and the input. */
  readonly trigger: { readonly type: string; readonly input?: unknown }
  /** The agent working directory. */
  readonly cwd: string
  /** The plugin-scoped environment. */
  readonly env: Record<string, string>
  /** Aborts when the user aborts the turn or the call times out. */
  readonly abort: AbortSignal
  /** The agent identity. The tools need the session id. */
  readonly agent?: { readonly sessionId: string }
  /** The session sideband API. Without it, the tools write plain text. */
  readonly sideband?: ToolSideband
}

/** The result of a tool handler. */
export interface ToolOutput {
  readonly kind: "tool_result"
  /** The text for the model. */
  readonly content: string
  readonly is_error?: boolean
  /** A one-line label for the transcript. */
  readonly displayHeader?: string
}

/** A tool handler. */
export type ToolHandler = (ctx: ToolContext) => Promise<ToolOutput>
