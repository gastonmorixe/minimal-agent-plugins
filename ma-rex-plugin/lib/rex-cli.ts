/**
 * The two `rex` commands that the plugin uses, async and sync.
 *
 * Each call uses an argument array and no shell. A failure is a result value:
 * no function here throws or writes to the terminal.
 *
 * @module rex/lib/rex-cli
 */

import { isAbsolute } from "node:path"

import type { RexPane } from "./rex-env.ts"

/** The kill limit of an async call. `rex` has its own limit of 2 s. */
const ASYNC_LIMIT_MS = 3000

/** A title must never start a server. */
const COMMON_ARGS = ["--autostart=false", "--timeout", "2s"] as const

/** The part of the block data that the plugin keeps. */
export interface BlockView {
  readonly label: string
  /** For example `com.superlogical.terminal.shell`. Empty when absent. */
  readonly flavor: string
}

/**
 * `gone`: the block does not exist. `no-server`: no server answered.
 * `timeout`: the call was stopped. `failed`: each other failure.
 */
export type RexFailure = "gone" | "no-server" | "timeout" | "failed"

/** The result of one call. */
export type RexResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: RexFailure; readonly detail: string }

function fail(failure: RexFailure, detail: string): RexResult<never> {
  return { ok: false, failure, detail }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function checkExit(exitCode: number | null, killed: boolean): RexResult<null> {
  if (killed || exitCode === null) return fail("timeout", "stopped")
  if (exitCode === 0) return { ok: true, value: null }
  if (exitCode === 3) return fail("gone", "exit 3")
  if (exitCode === 4) return fail("no-server", "exit 4")
  return fail("failed", `exit ${exitCode}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Read the label and the flavor from the output of `rex block inspect --json`. */
export function parseBlockView(text: string): RexResult<BlockView> {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return fail("failed", "the output is not JSON")
  }
  const block = isRecord(data) ? data.block : undefined
  if (!isRecord(block) || typeof block.label !== "string") {
    return fail("failed", "the output has no block label")
  }
  const flavor = typeof block.flavor === "string" ? block.flavor : ""
  return { ok: true, value: { label: block.label, flavor } }
}

/** Runs `rex` for one pane. */
export class RexCli {
  private running: { readonly child: Bun.Subprocess; readonly isRename: boolean } | undefined

  constructor(
    private readonly pane: RexPane,
    private readonly limitMs: number = ASYNC_LIMIT_MS,
  ) {}

  /** Read the label of the pane. */
  async inspect(): Promise<RexResult<BlockView>> {
    const result = await this.run(this.inspectArgs())
    return result.ok ? parseBlockView(result.value) : result
  }

  /** Set the label of the pane. */
  rename(label: string): Promise<RexResult<string>> {
    return this.run(this.renameArgs(label), true)
  }

  /** {@link inspect}, for the exit of the process. */
  inspectSync(limitMs: number): RexResult<BlockView> {
    const result = this.runSync(this.inspectArgs(), limitMs)
    return result.ok ? parseBlockView(result.value) : result
  }

  /** {@link rename}, for the exit of the process. */
  renameSync(label: string, limitMs: number): RexResult<string> {
    return this.runSync(this.renameArgs(label), limitMs)
  }

  /**
   * Stop the async call that runs now, if there is one. True if it was a
   * rename: the server possibly has the request, and can still do it.
   */
  killRunning(): boolean {
    try {
      this.running?.child.kill("SIGKILL")
    } catch {
      // The child ended before the signal.
    }
    return this.running?.isRename === true
  }

  private inspectArgs(): string[] {
    return [this.pane.rex, ...COMMON_ARGS, "block", "inspect", this.pane.block, "--json"]
  }

  private renameArgs(label: string): string[] {
    // `--`: a title can start with `-`.
    return [this.pane.rex, ...COMMON_ARGS, "block", "rename", "--", this.pane.block, label]
  }

  /** The home folder, so that the program never starts in the project folder. */
  private cwd(): string {
    const home = this.pane.env.HOME ?? ""
    return isAbsolute(home) ? home : "/"
  }

  private async run(cmd: string[], isRename = false): Promise<RexResult<string>> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const child = Bun.spawn(cmd, {
        cwd: this.cwd(),
        env: this.pane.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      })
      this.running = { child, isRename }
      child.unref()
      const output = new Response(child.stdout).text().catch(() => "")
      // The limit also covers a grandchild that keeps the output open.
      const limit = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          child.kill("SIGKILL")
          resolve(null)
        }, this.limitMs)
        timer.unref()
      })
      const text = await Promise.race([Promise.all([output, child.exited]), limit])
      if (text === null) return fail("timeout", "time limit")
      const exit = checkExit(child.exitCode, child.signalCode !== null)
      return exit.ok ? { ok: true, value: text[0] } : exit
    } catch (error) {
      return fail("failed", errorText(error))
    } finally {
      clearTimeout(timer)
      this.running = undefined
    }
  }

  private runSync(cmd: string[], limitMs: number): RexResult<string> {
    try {
      const result = Bun.spawnSync(cmd, {
        cwd: this.cwd(),
        env: this.pane.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        // `0` means no limit.
        timeout: Math.max(1, Math.floor(limitMs)),
        // A child can ignore the default SIGTERM and hold the exit.
        killSignal: "SIGKILL",
      })
      const exit = checkExit(result.exitCode, result.signalCode != null)
      return exit.ok ? { ok: true, value: result.stdout.toString() } : exit
    } catch (error) {
      return fail("failed", errorText(error))
    }
  }
}
