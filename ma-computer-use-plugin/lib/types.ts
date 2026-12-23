/**
 * Local type stubs mirroring minimal-agent's plugin contract.
 *
 * External plugins live outside the agent's source tree, so the in-tree
 * plugin types import that embedded plugins use isn't available. TS types are
 * structural and erased at runtime, so a local mirror lets this plugin
 * type-check standalone (bun test, editor IntelliSense) while staying
 * byte-compatible with the agent's real contract. Mirrors the same stub the
 * ma-chrome-cdp-plugin / ma-fetch-plugin keep.
 *
 * @module lib/types
 */

import type {
  PluginLogger,
  ToolAttachment,
  ToolAttachmentWire,
  ToolDispose,
  ToolRecover,
  ToolRecoveryContext,
  ToolRecoveryResult,
} from "@minimal-agent/core/plugin-api/types/plugin"
import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

export type {
  PluginLogger,
  ToolAttachment,
  ToolAttachmentWire,
  ToolDispose,
  ToolRecover,
  ToolRecoveryContext,
  ToolRecoveryResult,
}

/** Passive capture health telemetry returned by `/ping` (helperVersion 4 or newer). */
export interface PingTelemetry {
  /** Epoch ms of the most recent successful capture, or `null` if none yet. */
  lastCaptureOkAt?: number | null
  /** Number of consecutive capture timeouts observed by the daemon. */
  consecutiveTimeouts?: number
  /** PID of an in-flight capture worker subprocess, or `null` when idle. */
  activeWorkerPid?: number | null
  /** Inode number of the bound UNIX domain socket. */
  socketInode?: number
  /** Count of live session leases in `<sock>.leases/`. */
  leaseCount?: number
}

export interface ToolTrigger {
  type: "tool"
  name: string
  input: Record<string, unknown>
}

export interface TUIContext {
  trigger: ToolTrigger | { type: "inline_tag"; [k: string]: unknown }
  packageDir: string
  cwd: string
  env: Record<string, string>
  abort: AbortSignal
  stdout: NodeJS.WriteStream
  stdin: NodeJS.ReadStream
  stderr: NodeJS.WriteStream
  log?: PluginLogger
  /** The session sideband API. An old core and most tests do not give it. */
  sideband?: Pick<SidebandApi, "neutralize">
}

export type TUIResult =
  | {
      kind: "tool_result"
      content: string
      is_error?: boolean
      display?: string
      displayHeader?: string
      displayFooter?: string
      /** Binary image/document attachments delivered by core alongside `content`. */
      attachments?: ReadonlyArray<ToolAttachment | ToolAttachmentWire>
      /** Machine-readable infrastructure error code triggering core's bounded `recover()` hook. */
      infraError?: string
      /** Source facts. Core wraps `content` in a `tool-result` envelope with them. */
      envelope?: Readonly<Record<string, string | number | boolean>>
    }
  | { kind: "rendered"; ansi: string }
  | { kind: "interactive_result"; value: unknown }

export type TUIHandler = (ctx: TUIContext) => Promise<TUIResult>
