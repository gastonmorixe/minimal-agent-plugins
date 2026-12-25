/**
 * The leases of this process: `<sock>.leases/<pid>`, one for each socket that a
 * call used. The helper stops 10 s after the last lease goes away
 * (`LeaseMonitor` in native/Sources/DaemonState.swift).
 *
 * @module lib/session-lease
 */

import { statSync } from "node:fs"
import { join } from "node:path"

import {
  createSessionLeaseHandle,
  leaseDirForSocket,
  type SessionLeaseHandle,
} from "@minimal-agent/core/plugin-api/utils/daemon-lease"

/** Active session leases held by this process, keyed by socket path. */
const sessionLeases = new Map<string, SessionLeaseHandle>()

/** Whether the process-exit lease cleanup safety net is currently attached. */
let exitHookAttached = false

/** The helper removes a lease file that is 24 h old. One hour before, it no longer counts here. */
const LEASE_FRESH_MS = 23 * 3_600_000

/**
 * True when the helper stays for the lease file of this process on `sock`. When
 * it is false, a call must write the lease and ping again.
 */
export function hasFreshLease(sock: string): boolean {
  const file = join(leaseDirForSocket(sock), String(process.pid))
  const mtimeMs = statSync(file, { throwIfNoEntry: false })?.mtimeMs
  return mtimeMs !== undefined && Date.now() - mtimeMs < LEASE_FRESH_MS
}

/** Acquire or refresh this process's session lease for `sock`. */
export function touchSessionLease(sock: string): void {
  const existing = sessionLeases.get(sock)
  if (existing) {
    existing.refresh()
    return
  }
  sessionLeases.set(sock, createSessionLeaseHandle(sock))
  if (!exitHookAttached) {
    exitHookAttached = true
    // For an exit with no `dispose()` of the plugin.
    process.on("exit", releaseSessionLeases)
  }
}

/** Release all session leases held by this process. It sends no signal to the helper. */
export function releaseSessionLeases(): void {
  if (exitHookAttached) {
    exitHookAttached = false
    process.off("exit", releaseSessionLeases)
  }
  for (const handle of sessionLeases.values()) handle.dispose()
  sessionLeases.clear()
}
