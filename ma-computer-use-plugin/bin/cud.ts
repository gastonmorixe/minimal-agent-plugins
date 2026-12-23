#!/usr/bin/env -S bun --config=/dev/null --no-env-file --no-install --tsconfig-override=/dev/null
/**
 * Control CLI for the ComputerUseHelper daemon (one Swift Mach-O binary).
 *
 *   cud build           compile native/build/ComputerUseHelper atomically with swiftc, run --selftest
 *   cud notarize        legacy, opt-in: Release .app + Developer ID sign + notarize
 *   cud start           launch the helper binary as a detached daemon
 *   cud stop            terminate the daemon scoped to the active socket
 *   cud restart         stop + start under the spawn lock (needed after a permission grant)
 *   cud status          report running + ping the socket
 *   cud logs [N]        tail the daemon log
 *   cud perms           print permission status (runs the binary --check)
 *   cud prompt          fire permission prompts + open Settings (runs --prompt)
 *   cud disable         set the kill switch (daemon refuses mutating actions)
 *   cud enable          clear the kill switch
 *
 * Mirrors ma-chrome-cdp-plugin/bin/cdpd.ts. `build` uses plain `swiftc`, writes
 * to a temp file in `native/build/`, signs and self-tests it, then atomically
 * renames into `ComputerUseHelper` so a running Mach-O is never overwritten in
 * place. `start`, `stop`, and `restart` coordinate strictly on
 * `<sock>.spawn.lock` and target only the PID owning `SOCK` (never global
 * `pkill -x ComputerUseHelper`).
 *
 * @module bin/cud
 */

import { spawn, spawnSync } from "node:child_process"
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { PING_TIMEOUT_MS, readDaemonLockPid, stopPidWithEscalation } from "../lib/client.ts"
import {
  disabledFlagPath,
  helperApp,
  helperBinary,
  logPath,
  socketPath,
  spawnLockPath,
  supportDir,
} from "../lib/paths.ts"
import { acquireLockWait, pidAlive, SpawnLockBusyError } from "../lib/spawn-lock.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = dirname(HERE)
const NATIVE_DIR = `${PACKAGE_DIR}/native`

/**
 * Signing values for xcodegen (`${MA_CU_*}` in native/project.yml), used only by
 * the legacy `notarize` command. Placeholder defaults.
 */
function signingEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    MA_CU_TEAM_ID: process.env.MA_CU_TEAM_ID ?? "TEAMID0000",
    MA_CU_BUNDLE_ID: process.env.MA_CU_BUNDLE_ID ?? "dev.example.computeruse",
  }
}

const APP = helperApp(PACKAGE_DIR)
/** Output of `cud build`: one Mach-O file. */
const BUILD_BIN = join(NATIVE_DIR, "build", "ComputerUseHelper")

/** The `swiftc` target arch for this machine. */
function swiftArch(): string {
  return process.arch === "x64" ? "x86_64" : "arm64"
}

/** Every `.swift` file in native/Sources, sorted, as full paths. */
function swiftSources(): string[] {
  const dir = join(NATIVE_DIR, "Sources")
  return readdirSync(dir)
    .filter((f) => f.endsWith(".swift"))
    .sort()
    .map((f) => join(dir, f))
}

function removeIfPresent(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // ignore
  }
}

/**
 * Compile the helper with plain `swiftc` into a temporary file in
 * `native/build/`, optionally sign it, run `--selftest`, and atomically
 * `renameSync` into `ComputerUseHelper` so a running Mach-O binary is never
 * overwritten in place.
 */
function build(): void {
  const buildDir = join(NATIVE_DIR, "build")
  mkdirSync(buildDir, { recursive: true })
  const tmpBin = join(buildDir, `.ComputerUseHelper.tmp.${process.pid}.${Date.now()}`)
  const sources = swiftSources()
  const target = `${swiftArch()}-apple-macos14`
  console.log(`Compiling ${sources.length} Swift files (swiftc, ${target})...`)

  const cc = spawnSync(
    "swiftc",
    ["-O", "-target", target, "-module-name", "ComputerUseHelper", ...sources, "-o", tmpBin],
    { cwd: NATIVE_DIR, stdio: "inherit" },
  )
  if (cc.status !== 0) {
    removeIfPresent(tmpBin)
    console.error("swiftc failed")
    process.exit(cc.status ?? 1)
  }

  const identity = process.env.MA_CU_SIGN_IDENTITY ?? ""
  if (identity !== "") {
    console.log(`Signing with MA_CU_SIGN_IDENTITY: ${identity}`)
    const sign = spawnSync(
      "codesign",
      ["--force", "--options", "runtime", "--sign", identity, tmpBin],
      { stdio: "inherit" },
    )
    if (sign.status !== 0) {
      removeIfPresent(tmpBin)
      console.error("codesign failed")
      process.exit(sign.status ?? 1)
    }
  } else {
    console.log("No MA_CU_SIGN_IDENTITY: keeping the linker ad-hoc signature.")
  }

  console.log("Running --selftest...")
  const st = spawnSync(tmpBin, ["--selftest"], { stdio: "inherit" })
  if (st.status !== 0) {
    removeIfPresent(tmpBin)
    console.error("selftest failed")
    process.exit(st.status ?? 1)
  }

  renameSync(tmpBin, BUILD_BIN)

  console.log(`\nBuilt: ${BUILD_BIN}`)
  spawnSync("codesign", ["-dv", "--verbose=2", BUILD_BIN], { stdio: "inherit" })
  spawnSync("codesign", ["-d", "-r-", BUILD_BIN], { stdio: "inherit" })
}

/** Ping the daemon at `sock` with a bounded timeout so `cud status` never hangs. */
async function ping(sock: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch("http://localhost/ping", {
      unix: sock,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    } as RequestInit & { unix: string })
    if (!res.ok) return null
    const body: unknown = await res.json()
    return body !== null && typeof body === "object" ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Discover the PID of the daemon bound to `sock` via `/ping` or `<sock>.lock` (read-only). */
async function findTargetPid(sock: string): Promise<number | undefined> {
  const info = await ping(sock)
  if (info && typeof info.pid === "number" && Number.isInteger(info.pid) && info.pid > 1) {
    return info.pid
  }
  const lockPid = readDaemonLockPid(sock)
  if (lockPid !== undefined && pidAlive(lockPid)) {
    return lockPid
  }
  return undefined
}

function ensureDirs(logFile: string): void {
  mkdirSync(supportDir(), { recursive: true })
  mkdirSync(dirname(logFile), { recursive: true })
}

function startDaemon(bin: string, logFile: string): void {
  if (!existsSync(bin)) {
    console.error(`helper binary not found at ${bin}\nRun: bun run bin/cud.ts build`)
    process.exit(1)
  }
  ensureDirs(logFile)
  let logFd: number | undefined
  try {
    logFd = openSync(logFile, "a")
  } catch {
    logFd = undefined
  }
  const child = spawn(bin, [], {
    detached: true,
    stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
    env: process.env,
  })
  child.on("error", (err) => {
    console.error(`failed to spawn helper: ${err.message}`)
  })
  child.unref()
  if (logFd !== undefined) closeSync(logFd)
}

/** Wait for the daemon on `sock` to answer `/ping`. */
async function waitForPing(sock: string, attempts = 12, delayMs = 300): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs))
    if ((await ping(sock)) !== null) return true
  }
  return false
}

/** Stop the daemon scoped to `sock` (`SIGTERM`, wait, then `SIGKILL`). Does not unlink `sock` before exit. */
async function stopScopedDaemon(sock: string): Promise<{ ok: boolean; detail: string }> {
  const pid = await findTargetPid(sock)
  if (pid === undefined) {
    return { ok: true, detail: "not running" }
  }
  const res = await stopPidWithEscalation(pid)
  if (!res.stopped) {
    return { ok: false, detail: res.reason }
  }
  return { ok: true, detail: `stopped (pid ${pid})` }
}

/** Run `fn` while holding `<sock>.spawn.lock` (never `<sock>.lock`). */
async function withSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockFile = spawnLockPath()
  let release: () => void
  try {
    release = await acquireLockWait(lockFile)
  } catch (e) {
    if (e instanceof SpawnLockBusyError) {
      console.error(e.message)
      process.exit(1)
    }
    throw e
  }
  try {
    return await fn()
  } finally {
    release()
  }
}

const cmd = process.argv[2] ?? ""
const sock = socketPath()
const logFile = logPath()
const bin = helperBinary(PACKAGE_DIR)

switch (cmd) {
  case "build": {
    build()
    break
  }
  case "notarize": {
    // Legacy and opt-in: `build` does not use it. It needs xcodegen + xcodebuild,
    // makes the Release .app (no get-task-allow), then Developer ID sign +
    // notarytool + staple. Reads notary creds from the private env file (see
    // sign-and-notarize.sh).
    console.log("Generating Xcode project (xcodegen)…")
    if (
      spawnSync("xcodegen", ["generate"], { cwd: NATIVE_DIR, stdio: "inherit", env: signingEnv() })
        .status !== 0
    ) {
      console.error("xcodegen failed")
      process.exit(1)
    }
    console.log("Building Release (unsigned; the script re-signs with Developer ID)…")
    const rb = spawnSync(
      "xcodebuild",
      [
        "-project",
        "ComputerUseHelper.xcodeproj",
        "-scheme",
        "ComputerUseHelper",
        "-configuration",
        "Release",
        "-derivedDataPath",
        "build/DerivedData",
        `CONFIGURATION_BUILD_DIR=${NATIVE_DIR}/build`,
        "CODE_SIGNING_ALLOWED=NO",
        "build",
      ],
      { cwd: NATIVE_DIR, stdio: "inherit" },
    )
    if (rb.status !== 0) {
      console.error("Release build failed")
      process.exit(rb.status ?? 1)
    }
    const script = `${NATIVE_DIR}/sign-and-notarize.sh`
    const credsArg = process.argv[3] // optional override path to notary-credentials.env
    const sn = spawnSync("bash", credsArg ? [script, APP, credsArg] : [script], {
      cwd: NATIVE_DIR,
      stdio: "inherit",
    })
    if (sn.status !== 0) {
      console.error("sign/notarize/staple failed")
      process.exit(sn.status ?? 1)
    }
    break
  }
  case "start": {
    await withSpawnLock(async () => {
      if ((await ping(sock)) !== null) {
        console.log("already running")
        return
      }
      startDaemon(bin, logFile)
      const up = await waitForPing(sock)
      console.log(up ? "started" : "failed to start; check logs (cud logs)")
      if (!up) process.exit(1)
    })
    break
  }
  case "stop": {
    await withSpawnLock(async () => {
      const res = await stopScopedDaemon(sock)
      if (!res.ok) {
        console.error(`failed to stop: ${res.detail}`)
        process.exit(1)
      }
      console.log(res.detail)
    })
    break
  }
  case "restart": {
    await withSpawnLock(async () => {
      const stopRes = await stopScopedDaemon(sock)
      if (!stopRes.ok) {
        console.error(`failed to stop existing daemon: ${stopRes.detail}`)
        process.exit(1)
      }
      startDaemon(bin, logFile)
      const up = await waitForPing(sock)
      console.log(up ? "restarted" : "failed to restart; check logs (cud logs)")
      if (!up) process.exit(1)
    })
    break
  }
  case "status": {
    const info = await ping(sock)
    if (info !== null) {
      console.log("running")
      console.log(JSON.stringify(info, null, 2))
      break
    }
    const lockPid = readDaemonLockPid(sock)
    if (lockPid !== undefined && pidAlive(lockPid)) {
      console.log(`unresponsive (pid ${lockPid} holds ${sock}.lock, /ping timed out)`)
      process.exit(1)
    }
    console.log("not running")
    break
  }
  case "logs": {
    if (existsSync(logFile))
      spawnSync("tail", ["-n", process.argv[3] ?? "40", logFile], { stdio: "inherit" })
    else console.log("(no log yet)")
    break
  }
  case "perms": {
    if (!existsSync(bin)) {
      console.error(`helper not built. Run: bun run bin/cud.ts build`)
      process.exit(1)
    }
    spawnSync(bin, ["--check"], { stdio: "inherit" })
    break
  }
  case "prompt": {
    if (!existsSync(bin)) {
      console.error(`helper not built. Run: bun run bin/cud.ts build`)
      process.exit(1)
    }
    spawnSync(bin, ["--prompt"], { stdio: "inherit" })
    break
  }
  case "disable": {
    ensureDirs(logFile)
    writeFileSync(disabledFlagPath(), `disabled ${new Date().toISOString()}\n`)
    console.log("kill switch ON (mutating actions refused). Run: cud enable to clear.")
    break
  }
  case "enable": {
    try {
      rmSync(disabledFlagPath())
    } catch {
      // ignore
    }
    console.log("kill switch OFF")
    break
  }
  default:
    console.log(
      "usage: cud {build|notarize|start|stop|restart|status|logs [N]|perms|prompt|disable|enable}\n" +
        "  build     swiftc -> native/build/ComputerUseHelper (atomic rename, ad-hoc sign unless MA_CU_SIGN_IDENTITY is set)\n" +
        "  notarize  legacy, opt-in: Release .app + Developer ID + notarytool",
    )
    process.exit(2)
}
