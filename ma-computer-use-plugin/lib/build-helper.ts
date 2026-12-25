/**
 * The `cud build` step: compile the helper, test it, put it in place, and write
 * its stamp (lib/helper-stamp.ts). It is apart from `bin/cud.ts`, so a test can
 * run it on a temporary package with a fake compiler.
 *
 * It never starts, stops or asks a helper that runs. The next `Computer` call
 * replaces the old helper.
 *
 * @module lib/build-helper
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"

import { HELPER_PROTOCOL, HELPER_VERSION } from "./client.ts"
import { HELPER_KEY } from "./embedded-helper.ts"
import {
  goodStamp,
  hashFile,
  hashSources,
  sourceVersions,
  swiftFiles,
  writeStamp,
} from "./helper-stamp.ts"
import { acquireLockWait, type Release } from "./spawn-lock.ts"

/** The exit code when the Mac has no Swift compiler. */
export const NO_COMPILER_EXIT = 3

/**
 * The exit code of `--selftest` when macOS runs with no WindowServer
 * (`WindowServer.exitCode` in Swift, a test compares the two). The self-test
 * cannot run there, so the build fails.
 */
export const NO_WINDOW_SERVER_EXIT = 69

/** A build lock of a live process is stale after this time. The time limits below end a build before it. */
const LOCK_STALE_MS = 600_000
/** How long a second build waits for the first one. */
const LOCK_WAIT_MS = 180_000
const COMPILE_TIMEOUT_MS = 420_000
const SELFTEST_TIMEOUT_MS = 60_000

/** The parameters of {@link buildHelper}. */
export interface BuildOptions {
  /** The plugin folder. It holds `native/Sources`. */
  packageDir: string
  /** Do nothing when the binary is good and the sources did not change. */
  ifNeeded: boolean
  /** The environment of the compiler and the self-test. Default: `process.env`. */
  env?: Record<string, string | undefined>
}

/** A failed build step. Its message is the text for the user. */
class BuildError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message)
  }
}

/**
 * Stop when there is no Swift compiler. `swiftc` and `xcrun` show an install
 * dialog on such a Mac, but `xcode-select -p` only prints the setting.
 */
function requireCompiler(env: Record<string, string | undefined>): void {
  const r = spawnSync("xcode-select", ["-p"], { env, encoding: "utf8" })
  const dev = r.status === 0 ? r.stdout.trim() : ""
  const dirs = ["usr/bin", "Toolchains/XcodeDefault.xctoolchain/usr/bin"]
  if (dev !== "" && dirs.some((d) => existsSync(join(dev, d, "swiftc")))) return
  throw new BuildError(
    "This Mac has no Swift compiler. Ask the user to install the Command Line Tools (`xcode-select --install`), then build again.",
    NO_COMPILER_EXIT,
  )
}

/**
 * Run one build step with no stdin, so that it cannot wait for a person.
 * `causes` gives the text for an exit code with a known cause.
 */
function run(
  what: string,
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  timeout: number,
  causes: Readonly<Record<number, string>> = {},
): void {
  const r = spawnSync(command, args, { env, stdio: ["ignore", "inherit", "inherit"], timeout })
  if (r.status === 0) return
  const cause =
    r.error?.message ??
    (r.status === null ? `signal ${r.signal}` : (causes[r.status] ?? `exit ${r.status}`))
  throw new BuildError(`${what} failed (${cause}). The old helper binary was not changed.`)
}

/** Compile and test in a temporary file, then rename. The caller holds the build lock. */
function buildLocked(opts: BuildOptions, bin: string): void {
  const env = opts.env ?? process.env
  const sourcesDir = join(opts.packageDir, "native", "Sources")
  const target = `${process.arch === "x64" ? "x86_64" : "arm64"}-apple-macos14`
  const flags = ["-O", "-target", target, "-module-name", "ComputerUseHelper"]

  // Hash first. The hash after the build then also finds a change before the read of the versions.
  const sourcesSha256 = hashSources(sourcesDir, flags)
  const versions = sourceVersions(sourcesDir)
  if (versions === undefined) {
    throw new BuildError(`${sourcesDir}/Router.swift gives no protocolVersion or no helperVersion.`)
  }
  if (versions.protocol < HELPER_PROTOCOL || versions.helperVersion < HELPER_VERSION) {
    throw new BuildError(
      `The Swift sources give protocol ${versions.protocol} and version ${versions.helperVersion}, but this plugin needs protocol ${HELPER_PROTOCOL} and version ${HELPER_VERSION}. A build cannot correct this.`,
    )
  }

  if (opts.ifNeeded && goodStamp(bin, versions)?.sourcesSha256 === sourcesSha256) {
    console.log(`up to date: ${bin}`)
    return
  }
  requireCompiler(env)

  const tmpBin = join(dirname(bin), `.ComputerUseHelper.tmp.${process.pid}.${Date.now()}`)
  try {
    const sources = swiftFiles(sourcesDir).map((f) => join(sourcesDir, f))
    console.log(`Compiling ${sources.length} Swift files (swiftc, ${target})...`)
    run("swiftc", "swiftc", [...flags, ...sources, "-o", tmpBin], env, COMPILE_TIMEOUT_MS)

    const identity = env.MA_CU_SIGN_IDENTITY ?? ""
    if (identity !== "") {
      console.log(`Signing with MA_CU_SIGN_IDENTITY: ${identity}`)
      const args = ["--force", "--options", "runtime", "--sign", identity, tmpBin]
      run("codesign", "codesign", args, env, SELFTEST_TIMEOUT_MS)
    } else {
      console.log("No MA_CU_SIGN_IDENTITY: keeping the linker ad-hoc signature.")
    }

    console.log("Running --selftest...")
    run("selftest", tmpBin, ["--selftest"], env, SELFTEST_TIMEOUT_MS, {
      [NO_WINDOW_SERVER_EXIT]:
        "this Mac runs with no WindowServer, so the helper cannot be tested or used here. Build it on a Mac with a desktop session. For a dev build of the CLI with no helper, set MA_COMPILE_NO_HELPER=1",
    })

    if (hashSources(sourcesDir, flags) !== sourcesSha256) {
      throw new BuildError(
        "The Swift sources changed during the build. The old helper binary was not changed. Build again when the sources are stable.",
      )
    }
    const binarySha256 = hashFile(tmpBin)
    renameSync(tmpBin, bin)
    // Until this write, the old stamp does not agree with the new binary, so the
    // binary is not good. That is the safe side.
    writeStamp(bin, { format: 1, binarySha256, sourcesSha256, ...versions })
  } finally {
    rmSync(tmpBin, { force: true })
  }

  console.log(`\nBuilt: ${bin}`)
  spawnSync("codesign", ["-dv", "--verbose=2", bin], { env, stdio: "inherit" })
  spawnSync("codesign", ["-d", "-r-", bin], { env, stdio: "inherit" })
}

/**
 * Build the helper of `opts.packageDir`. A failure keeps the old binary and its
 * stamp. It asks no question, and it is safe to run it again or two times at once.
 *
 * @returns The exit code: 0 is good or built, {@link NO_COMPILER_EXIT} is no
 *   compiler, and 1 is each other failure. The cause is on stderr.
 */
export async function buildHelper(opts: BuildOptions): Promise<number> {
  const bin = join(opts.packageDir, HELPER_KEY)
  const lock = join(dirname(bin), ".build.lock")
  let release: Release | undefined
  try {
    mkdirSync(dirname(bin), { recursive: true })
    release = await acquireLockWait(lock, LOCK_WAIT_MS, 200, LOCK_STALE_MS)
    buildLocked(opts, bin)
    return 0
  } catch (e) {
    console.error(`build failed: ${e instanceof Error ? e.message : String(e)}`)
    return e instanceof BuildError ? e.exitCode : 1
  } finally {
    release?.()
  }
}
