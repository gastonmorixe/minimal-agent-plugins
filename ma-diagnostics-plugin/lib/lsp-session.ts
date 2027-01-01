/**
 * State of the LSP servers that must outlive one provider.
 *
 * The service pool evicts providers, and a new provider starts with no memory
 * of the old one. This object keeps what must survive: the servers that are
 * off, and the warnings that each session already has.
 *
 * One process can serve many sessions (web). The host sends a log line to the
 * session of the current async context, so this module reads the hook (logger
 * and session id) from its own async context too. A server timer keeps the
 * context of the check that started the server. The logger of that hook stays
 * valid after the hook returns.
 *
 * @module plugins/diagnostics/lib/lsp-session
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { realpathSync } from "node:fs"

import type { PluginLogger } from "@minimal-agent/core/plugin-api/types/plugin"

import { DEFAULT_CONFIG, type LspMemoryConfig } from "./config.ts"
import { type MemorySampler, sampleMemory } from "./process-memory.ts"

/** The hook call that a check belongs to. */
export interface HookScope {
  log?: PluginLogger
  sessionId?: string
}

/** One log line. `source` is stable, and `data` holds scalar values only. */
export interface LspReport {
  source: string
  message: string
  data: Readonly<Record<string, string | number | boolean>>
}

/** One server at one root. A server that is off does not stop another server at that root. */
export interface ServerRef {
  id: string
  root: string
}

/** Canonical form of a workspace root, so that a symlink gives the same key. */
export function workspaceKey(root: string): string {
  try {
    return realpathSync(root)
  } catch {
    return root
  }
}

function keyOf(server: ServerRef): string {
  return `${server.id}\0${workspaceKey(server.root)}`
}

/** Servers that are off, warnings that were sent, and the memory settings. */
export class LspSession {
  private readonly hook = new AsyncLocalStorage<HookScope>()
  private readonly off = new Map<string, LspReport>()
  /**
   * The open warnings: the servers for each session and source, the newest
   * last. A host shows only the newest warning of a source.
   */
  private readonly open = new Map<string, string[]>()

  constructor(
    readonly memory: LspMemoryConfig = DEFAULT_CONFIG.lspMemory,
    readonly sample: MemorySampler = sampleMemory,
  ) {}

  /** Run `fn` for one hook call. Warnings from its async work use `scope`. */
  run<T>(scope: HookScope, fn: () => T): T {
    return this.hook.run(scope, fn)
  }

  /** Memory limit of a server in MB. 0 means no limit. */
  limitMb(serverId: string): number {
    return this.memory.limitMbByServer[serverId] ?? this.memory.limitMb
  }

  /** The setting that gives {@link limitMb} for a server. */
  limitSetting(serverId: string): string {
    const key = serverId in this.memory.limitMbByServer ? "limitMbByServer" : "limitMb"
    return `plugins.diagnostics.lspMemory.${key}`
  }

  /** Keep `server` off until the process ends, and warn. */
  turnOff(server: ServerRef, report: LspReport): void {
    if (this.off.has(keyOf(server))) return
    this.off.set(keyOf(server), report)
    this.warnOnce(server, report)
  }

  /** True when `server` is off. Also warns the current session if it does not know it yet. */
  isOff(server: ServerRef): boolean {
    const report = this.off.get(keyOf(server))
    if (report) this.warnOnce(server, report)
    return report !== undefined
  }

  /** Warn the current session, one time for each source and server until {@link recover}. */
  warnOnce(server: ServerRef, report: LspReport): void {
    const { log, sessionId = "" } = this.hook.getStore() ?? {}
    const id = `${sessionId}\0${report.source}`
    const servers = this.open.get(id) ?? []
    if (!log || servers.includes(keyOf(server))) return
    this.open.set(id, [...servers, keyOf(server)])
    log.warn(report.source, report.message, report.data)
  }

  /**
   * End the warning of `report.source` for `server`, if the current session has
   * it. A host clears its status line by source, so the notice goes out only
   * when that line shows this server. The line is then empty, so the other
   * servers can warn again.
   */
  recover(server: ServerRef, report: LspReport): void {
    const { log, sessionId = "" } = this.hook.getStore() ?? {}
    const id = `${sessionId}\0${report.source}`
    const servers = this.open.get(id)
    if (!log || !servers?.includes(keyOf(server))) return
    if (servers.at(-1) !== keyOf(server)) {
      this.open.set(
        id,
        servers.filter((key) => key !== keyOf(server)),
      )
      return
    }
    this.open.delete(id)
    log.notice(report.source, report.message, { ...report.data, recovery: true })
  }
}
