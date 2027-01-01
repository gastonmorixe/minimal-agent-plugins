/**
 * A finished worker that still saves a refreshed login must survive the end of
 * its lead.
 *
 * Only the worker knows that a refresh runs. So from the end of its work it
 * keeps a marker file next to its result file while a refresh is active. A lead
 * that exits does not kill a finished worker with a valid marker. The lead
 * watch of that worker then waits for the save, up to {@link LOGIN_SAVE_LIMIT_MS}.
 *
 * A marker has the pid of its worker and an end time, so a marker that a dead
 * worker left behind has no effect.
 *
 * @module sub-agents/lib/login-save
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"

// A namespace import: an older core has no `hasActiveCredentialRefresh`, and a
// missing named import stops the load of the plugin (see `thinking-policy.ts`).
import * as auth from "@minimal-agent/core/host/auth-strategies"

import { ENV_RESULT_PATH } from "./spawn.ts"

/**
 * The longest life of a finished worker with no lead. It is more than the 25 s
 * that the CLI waits for a refresh at its end, and less than the time after
 * which a live lead kills a finished worker (`FINISHED_EXIT_WAIT_MS`).
 */
export const LOGIN_SAVE_LIMIT_MS = 28_000
const POLL_MS = 100

/** The core functions that this module calls. An older core can lack them. */
type RefreshState = Partial<Pick<typeof auth, "hasActiveCredentialRefresh">>

/** Test seams of {@link startLoginSave}. */
export interface LoginSaveDeps {
  /** True while a login refresh runs. Default: the core state of this process. */
  readonly refreshActive?: () => boolean
  readonly now?: () => number
}

/** The login save of a finished worker. */
export interface LoginSave {
  /** True while a refresh runs and the limit did not pass. */
  readonly active: () => boolean
  /** Make the marker file agree with {@link active}. A timer also calls it. */
  readonly sync: () => void
  /** Stop the timer and remove the marker. */
  readonly stop: () => void
}

/** The marker file of worker session `sid`. */
export function loginSavePath(sessionsDir: string, sid: string): string {
  return `${sessionsDir}/${sid}.login-save.json`
}

/** The pid in the marker of worker session `sid`, or `undefined` with no marker or after its end time. */
export function loginSavePid(
  sessionsDir: string,
  sid: string,
  now: number = Date.now(),
): number | undefined {
  try {
    const m = JSON.parse(readFileSync(loginSavePath(sessionsDir, sid), "utf-8")) as {
      pid?: unknown
      until?: unknown
    }
    // A kill of pid 0 or of a negative pid goes to a process group.
    const valid = Number.isInteger(m.pid) && (m.pid as number) > 0
    return valid && typeof m.until === "number" && now < m.until ? (m.pid as number) : undefined
  } catch {
    return undefined
  }
}

let current: LoginSave | undefined

/**
 * The work of this worker ended: keep its marker from now on. The first call
 * starts the limit, and a later call only updates the marker. It does nothing
 * in a lead.
 */
export function startLoginSave(
  env: Readonly<Record<string, string | undefined>>,
  deps: LoginSaveDeps = {},
): void {
  const resultPath = env[ENV_RESULT_PATH]?.trim()
  if (!resultPath) return
  current ??= createLoginSave(resultPath.replace(/\.result\.json$/, ".login-save.json"), deps)
  current.sync()
}

/** True while this finished worker saves a login. False in a worker that still works. */
export function isSavingLogin(): boolean {
  return current?.active() ?? false
}

/** Forget the state of this process (tests). */
export function resetLoginSave(): void {
  current?.stop()
  current = undefined
}

function createLoginSave(path: string, deps: LoginSaveDeps): LoginSave {
  const core: RefreshState = auth
  const refreshActive = deps.refreshActive ?? (() => core.hasActiveCredentialRefresh?.() ?? false)
  const now = deps.now ?? Date.now
  const until = now() + LOGIN_SAVE_LIMIT_MS
  let marked = false
  const active = (): boolean => now() < until && refreshActive()
  const mark = (on: boolean): void => {
    if (on === marked) return
    try {
      if (on) {
        // A rename, so the lead never reads a part of the marker.
        // A new file, so the write never follows a link.
        rmSync(`${path}.tmp`, { force: true })
        writeFileSync(`${path}.tmp`, JSON.stringify({ pid: process.pid, until }), { flag: "wx" })
        renameSync(`${path}.tmp`, path)
      } else {
        rmSync(path, { force: true })
      }
      marked = on
    } catch {
      // The next poll tries again. With no marker, the lead kills as before.
    }
  }
  const sync = (): void => mark(active())
  const timer = setInterval(sync, POLL_MS)
  // Never keep a finished worker alive only for its marker.
  timer.unref?.()
  const clear = (): void => mark(false)
  process.once("exit", clear)
  return {
    active,
    sync,
    stop: () => {
      clearInterval(timer)
      process.removeListener("exit", clear)
      clear()
    },
  }
}
