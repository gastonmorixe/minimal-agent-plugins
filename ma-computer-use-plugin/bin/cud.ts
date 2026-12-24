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

import {
  binaryIdentityOf,
  HELPER_PROTOCOL,
  HELPER_VERSION,
  judgePing,
  PING_TIMEOUT_MS,
  parsePing,
} from "../lib/client.ts"
import {
  disabledFlagPath,
  helperApp,
  helperBinary,
  logPath,
  socketPath,
  spawnLockPath,
  supportDir,
} from "../lib/paths.ts"
import { acquireLockWait, SpawnLockBusyError, SpawnLockFileError } from "../lib/spawn-lock.ts"
import { lockHolder, refusedText, stopScopedDaemon } from "../lib/stop-daemon.ts"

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

/** The PID that the daemon at `sock` gives in its `/ping`, or undefined. */
async function pingPid(sock: string): Promise<number | undefined> {
  const pid = (await ping(sock))?.pid
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 ? pid : undefined
}

function ensureDirs(logFile: string): void {
  mkdirSync(supportDir(), { recursive: true })
  mkdirSync(dirname(logFile), { recursive: true })
}

function startDaemon(bin: string, logFile: string): boolean {
  if (!existsSync(bin)) {
    console.error(`helper binary not found at ${bin}\nRun: bun run bin/cud.ts build`)
    return false
  }
  ensureDirs(logFile)
  let logFd: number | undefined
  try {
    logFd = openSync(logFile, "a")
  } catch {
    logFd = undefined
  }
  try {
    const child = spawn(bin, [], {
      detached: true,
      stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
      env: process.env,
    })
    child.on("error", (err) => {
      console.error(`failed to spawn helper: ${err.message}`)
    })
    child.unref()
    return true
  } finally {
    if (logFd !== undefined) closeSync(logFd)
  }
}

/** Judge a `/ping` body against protocol, helperVersion, and binary identity. */
function pingVerdict(
  body: Record<string, unknown> | null,
  binPath: string,
): ReturnType<typeof judgePing> | null {
  if (body === null) return null
  const info = parsePing({ status: 200, body })
  if (info === null) return null
  return judgePing(info, HELPER_PROTOCOL, binaryIdentityOf(binPath), HELPER_VERSION)
}

/** Wait for the daemon on `sock` to answer `/ping`. */
async function waitForPing(
  sock: string,
  attempts = 12,
  delayMs = 300,
): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, delayMs))
    const info = await ping(sock)
    if (info !== null) return info
  }
  return null
}

/** Run `fn` while holding `<sock>.spawn.lock` (never `<sock>.lock`), returning its exit code. */
async function withSpawnLock(fn: () => Promise<number | void>): Promise<number> {
  const lockFile = spawnLockPath()
  let release: () => void
  try {
    release = await acquireLockWait(lockFile)
  } catch (e) {
    if (e instanceof SpawnLockBusyError || e instanceof SpawnLockFileError) {
      console.error(e.message)
      return 1
    }
    throw e
  }
  try {
    return (await fn()) ?? 0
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
    const code = await withSpawnLock(async () => {
      const existing = await ping(sock)
      if (existing !== null) {
        const verdict = pingVerdict(existing, bin)
        if (verdict === "ok") {
          console.log("already running")
          return 0
        }
        console.error(`running helper is outdated (${verdict ?? "invalid ping"}). Run: cud restart`)
        return 1
      }
      if (!startDaemon(bin, logFile)) return 1
      const started = await waitForPing(sock)
      const verdict = pingVerdict(started, bin)
      if (verdict === "ok") {
        console.log("started")
        return 0
      }
      console.error(
        started === null
          ? "failed to start. Check logs (cud logs)"
          : `started helper is outdated (${verdict ?? "invalid ping"}). Check logs (cud logs)`,
      )
      return 1
    })
    if (code !== 0) process.exit(code)
    break
  }
  case "stop": {
    const code = await withSpawnLock(async () => {
      const res = await stopScopedDaemon(sock, { pingPid })
      if (res.kind === "failed" || res.kind === "refused") {
        console.error(`failed to stop: ${res.detail}`)
        return 1
      }
      console.log(res.detail)
      return 0
    })
    if (code !== 0) process.exit(code)
    break
  }
  case "restart": {
    const code = await withSpawnLock(async () => {
      const stopRes = await stopScopedDaemon(sock, { pingPid })
      if (stopRes.kind === "failed") {
        console.error(`failed to stop existing daemon: ${stopRes.detail}`)
        return 1
      }
      // An old lock file with a reused pid must not block a new helper.
      if (stopRes.kind === "refused") console.error(stopRes.detail)
      if (!startDaemon(bin, logFile)) return 1
      const started = await waitForPing(sock)
      const verdict = pingVerdict(started, bin)
      if (verdict === "ok") {
        console.log("restarted")
        return 0
      }
      console.error(
        started === null
          ? "failed to restart. Check logs (cud logs)"
          : `restarted helper is outdated (${verdict ?? "invalid ping"}). Check logs (cud logs)`,
      )
      return 1
    })
    if (code !== 0) process.exit(code)
    break
  }
  case "status": {
    const info = await ping(sock)
    if (info !== null) {
      console.log("running")
      console.log(JSON.stringify(info, null, 2))
      break
    }
    const holder = lockHolder(sock)
    if (holder.kind === "daemon") {
      console.log(`unresponsive (pid ${holder.pid} holds ${sock}.lock, /ping timed out)`)
      process.exit(1)
    }
    if (holder.kind === "refused") {
      console.log(refusedText(sock, holder.pid))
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
