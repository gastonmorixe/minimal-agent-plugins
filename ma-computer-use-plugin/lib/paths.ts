/**
 * Shared filesystem locations for the computer-use daemon.
 *
 * The socket and logs live under the user's Application Support / Logs dirs so
 * they survive reboots and are per-user isolated (unlike /tmp). All are
 * overridable via env for tests and dev.
 *
 * @module lib/paths
 */

import { homedir } from "node:os"
import { join } from "node:path"

const HOME = homedir()

/**
 * Process-level test root set by `tests-preload.ts`. Prevents a test that
 * passes `env: {}` from falling back to the real Application Support or Logs
 * folders of the user.
 */
function testRootFallback(): string | undefined {
  const root = process.env.MA_CU_TEST_ROOT
  return root && root.length > 0 ? root : undefined
}

/** Directory holding the unix socket + pid file. */
export function supportDir(env: Record<string, string | undefined> = process.env): string {
  return (
    env.CUD_DIR ??
    testRootFallback() ??
    join(HOME, "Library", "Application Support", "ma-computer-use")
  )
}

/** Unix domain socket the Swift daemon listens on and the handler dials. */
export function socketPath(env: Record<string, string | undefined> = process.env): string {
  return env.CUD_SOCK ?? join(supportDir(env), "cud.sock")
}

/**
 * Spawn lock file: `<socket>.spawn.lock`. For the default socket it is in the
 * support dir. Only one TS caller at a time stops or starts a helper (review H1).
 * Distinct from `<socket>.lock` (the Swift daemon's lifetime flock).
 */
export function spawnLockPath(env: Record<string, string | undefined> = process.env): string {
  return spawnLockPathFor(socketPath(env))
}

/** Spawn lock file for an already-resolved socket path (`<sock>.spawn.lock`). */
export function spawnLockPathFor(sock: string): string {
  return `${sock}.spawn.lock`
}

/**
 * Swift daemon lifetime flock file: `<socket>.lock`.
 *
 * The TS client MUST NEVER acquire or modify this lock (only read its JSON
 * metadata to discover the owning daemon PID). Use {@link spawnLockPath} for
 * TS spawn/stop mutual exclusion.
 */
export function daemonLockPath(env: Record<string, string | undefined> = process.env): string {
  return daemonLockPathFor(socketPath(env))
}

/** Swift daemon lifetime flock file for an already-resolved socket path (`<sock>.lock`). */
export function daemonLockPathFor(sock: string): string {
  return `${sock}.lock`
}

/** Daemon log file (stdout+stderr of the helper binary). */
export function logPath(env: Record<string, string | undefined> = process.env): string {
  if (env.CUD_LOG !== undefined) return env.CUD_LOG
  const testRoot = testRootFallback()
  if (testRoot !== undefined) return join(testRoot, "daemon.log")
  return join(HOME, "Library", "Logs", "ma-computer-use", "daemon.log")
}

/** Append-only JSONL audit log of every mutating action (written by the daemon). */
export function actionLogPath(env: Record<string, string | undefined> = process.env): string {
  if (env.CUD_ACTION_LOG !== undefined) return env.CUD_ACTION_LOG
  const testRoot = testRootFallback()
  if (testRoot !== undefined) return join(testRoot, "actions.log")
  return join(HOME, "Library", "Logs", "ma-computer-use", "actions.log")
}

/** Kill-switch flag file: when present the daemon refuses mutating actions. */
export function disabledFlagPath(env: Record<string, string | undefined> = process.env): string {
  return env.CUD_DISABLED_FLAG ?? join(supportDir(env), "disabled")
}

/**
 * Path of the helper executable that the control CLI and the handler start.
 *
 * Order:
 * 1. `env.CUD_HELPER`, when set.
 * 2. `<packageDir>/native/build/ComputerUseHelper`, the one Mach-O file that
 *    `cud build` makes with `swiftc`. In a compiled CLI, it is also the copy
 *    that `extractHelper` (lib/embedded-helper.ts) writes from the embedded
 *    table.
 *
 * When path 2 does not exist, it still gives path 2, so the "not built"
 * message names it.
 * The legacy `.app` executable is NOT a fallback (review H3): a `.app` from
 * the old Xcode build has no `protocol` in its ping, so the handshake stops
 * it on each call and it can never serve this plugin.
 * The helper signature does not change the permission grants: macOS uses the
 * Accessibility, Screen Recording and Input Monitoring grants of the terminal
 * app that starts it.
 *
 * @param packageDir - the plugin folder.
 * @param env - the environment, for `CUD_HELPER`.
 */
export function helperBinary(
  packageDir: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.CUD_HELPER) return env.CUD_HELPER
  return join(packageDir, "native", "build", "ComputerUseHelper")
}

/**
 * Path of the legacy .app bundle. Only the opt-in `cud notarize` makes it and
 * signs it. The handler and `cud start` never run it.
 */
export function helperApp(packageDir: string): string {
  return join(packageDir, "native", "build", "ComputerUseHelper.app")
}
