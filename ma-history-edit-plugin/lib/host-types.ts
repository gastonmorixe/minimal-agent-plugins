import type {
  ModelsReadApi,
  SessionsReadApi,
  SessionsWriteApi,
} from "@minimal-agent/core/plugin-api/types/host-capabilities"
import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

export type EmitFn = (channel: string, payload?: unknown) => void

/** The calls that only the new flow makes. An old core does not have them. */
type RewindCalls = Partial<Pick<SessionsWriteApi, "rewind" | "restoreRemovedChat" | "removedChats">>

export interface HistoryEditHost {
  sessions?: {
    window(
      sid: string,
      opts: { anchor: "start" | "end"; offset?: number; limit?: number },
    ): Promise<{
      items: readonly {
        index: number
        kind: string
        userId: string | null
        parts: readonly { kind: string; text: string; toolName: string | null }[]
      }[]
      total: number
    } | null>
  } & Partial<Pick<SessionsReadApi, "records">>
  sessionsWrite?: {
    beginHistoryEdit(input: { targetUserId: string }): Promise<
      | {
          ok: true
          backupSid: string
          selectedText: string
          userPromptOrdinal: number
          totalUserPrompts: number
        }
      | { ok: false; code: string; message: string }
    >
    commitHistoryEdit(input: {
      targetUserId: string
      backupSid: string
    }): Promise<
      { ok: true; droppedRecordCount: number } | { ok: false; code: string; message: string }
    >
  } & RewindCalls
  models?: Pick<ModelsReadApi, "find" | "findForProvider">
}

export interface CommandContext {
  argv: string
  emit: EmitFn
  agent?: { sessionId: string }
  host?: HistoryEditHost
  sideband?: SidebandApi
  log?: { warn(source: string, message: string): void }
}

export interface HookContext {
  emit: EmitFn
  agent?: { sessionId: string }
  host?: HistoryEditHost
  sideband?: SidebandApi
  /** The registered commands. A command handler does not get them. */
  listCommands?: () => readonly { name: string }[]
  log?: { warn(source: string, message: string): void }
}

export interface EditorKeyPayload {
  key: string
  buffer: string
  result: { halt?: boolean; buffer?: string }
  // The facts of the new flow. An old CLI does not send them.
  turnRunning?: boolean
  compacting?: boolean
  queued?: number
  /** 1: this CLI draws the rewind panel. */
  panel?: 1
  /** Only with the key `Paste`. */
  text?: string
  termColumns?: number
  termRows?: number
}
