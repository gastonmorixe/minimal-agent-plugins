/**
 * The plugin Bash on the one job host (PROPOSAL 9.1 to 9.3).
 *
 * {@link runBash} reproduces core `execBash` (`src/tools/tools.ts`) byte for
 * byte, on top of `superviseJob` of `ma-jobs-plugin`:
 *
 * - An already aborted signal gives the canned abort text. Nothing runs.
 * - A bare `cd <path>` with no shell operator moves the sticky cwd through
 *   {@link CwdPort}. No process.
 * - Else `bash -c <command>` runs in its own process group, in the sticky
 *   cwd, with the env of {@link shellChildEnv}. The time limit is the one of
 *   core `resolveBashTimeout` (120 s default, 600 s maximum).
 * - The combined stdout and stderr cap is {@link MAX_BASH_OUTPUT_BYTES}. The
 *   chunk that crosses it is kept, as in core, then the group is killed.
 * - The result is built by the pure {@link bashResult}: stdout, then stderr,
 *   joined with a newline and trimmed, then the abort, cap, timeout and exit
 *   code rules in the core order.
 *
 * The cap is done here, not with `capBytes` of `superviseJob`: the job host
 * drops the chunk that crosses the cap, and core keeps it. So `superviseJob`
 * runs with no cap, and this module counts the bytes in its `output` sink.
 *
 * Promote: {@link BashRun.promote} detaches the call. Then the foreground
 * result is NOT built. `foreground` resolves at once with `promoted`, and the
 * final raw outcome of the process comes through `handle.done`. After a
 * promote the accumulators, the cap, the live text sinks and the abort
 * signal stop. Only `onOutput` (raw bytes for a job log) goes on.
 *
 * @module lib/bash
 */

import { existsSync } from "node:fs"
import { resolve } from "node:path"

import type { JobHandle, ProcessOutcome, SpawnFn } from "ma-jobs-plugin/supervise"
import { superviseJob } from "ma-jobs-plugin/supervise"

import { bashText, type ShellDeps, type ShellText, shellChildEnv } from "./deps.ts"

/** The combined stdout and stderr bytes of one call before the kill. Core `MAX_BASH_OUTPUT_BYTES`. */
export const MAX_BASH_OUTPUT_BYTES = 512 * 1024

/** The time limit of a Bash call that gives no `timeout`. Core `BASH_DEFAULT_TIMEOUT_MS`. */
export const BASH_DEFAULT_TIMEOUT_MS = 120_000

/** The largest time limit of a Bash call. Core `BASH_MAX_TIMEOUT_MS`. */
export const BASH_MAX_TIMEOUT_MS = 600_000

/** The time limit of one Bash call. */
export interface BashTimeout {
  readonly timeoutMs: number
  /** True when the input was more than {@link BASH_MAX_TIMEOUT_MS}. */
  readonly clamped: boolean
}

/**
 * The time limit for the `timeout` input. A copy of core `resolveBashTimeout`
 * (`src/tools/bash-timeout.ts`). Missing, not finite or `<= 0`: the default.
 * More than the maximum: the maximum, with `clamped: true`.
 */
export function resolveBashTimeout(input: unknown): BashTimeout {
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) {
    return { timeoutMs: BASH_DEFAULT_TIMEOUT_MS, clamped: false }
  }
  if (input > BASH_MAX_TIMEOUT_MS) return { timeoutMs: BASH_MAX_TIMEOUT_MS, clamped: true }
  return { timeoutMs: input, clamped: false }
}

/** The input of one Bash call. */
export interface BashInput {
  /** The shell command. */
  readonly command: string
  /** The time limit in ms. See {@link resolveBashTimeout}. */
  readonly timeout?: unknown
}

/** The source totals for the clamp. Core `_truncCtx`. */
export interface BashTruncCtx {
  readonly totalBytes: number
  readonly totalLines: number
}

/**
 * The result of a foreground Bash call, before the clamp. The fields map to
 * core `ToolExecResult`: `isError` is `is_error`, `aborted` is `_aborted`,
 * `truncCtx` is `_truncCtx` (absent where core sets none).
 */
export interface BashResult {
  readonly content: string
  readonly isError: boolean
  readonly aborted: boolean
  readonly truncCtx?: BashTruncCtx
  /**
   * True when the signal was aborted before the start. Core `executeTool`
   * gives this result before its clamp, so a host must not clamp it (no
   * truncation data).
   */
  readonly noClamp?: true
}

/** How the foreground part of a call ended. */
export type BashForeground =
  | { readonly kind: "result"; readonly result: BashResult }
  | { readonly kind: "promoted" }

/** One started Bash call. */
export interface BashRun {
  /** The job handle. Absent when no process ran (abort before start, bare `cd`, failed spawn). */
  readonly handle?: JobHandle<ProcessOutcome>
  /** Resolves once: the result, or `promoted` at the promote. Never rejects. */
  readonly foreground: Promise<BashForeground>
  /**
   * Detach the call from the foreground (see the module doc). Gives false
   * when there is no process, or the foreground result is already known.
   */
  promote(): boolean
}

/** Options for tests and hosts. */
export interface RunBashOptions {
  /** The spawn function. Default `Bun.spawn`. */
  readonly spawn?: SpawnFn
  /** The cap. Default {@link MAX_BASH_OUTPUT_BYTES}. */
  readonly capBytes?: number
}

/** What {@link bashResult} needs to know about a finished process. */
export interface BashEndState {
  readonly stdout: string
  readonly stderr: string
  /** The signal of the call aborted the run. */
  readonly aborted: boolean
  /** The output cap killed the run. */
  readonly capped: boolean
  /** The time limit killed the run. */
  readonly timedOut: boolean
  /** The exit code of bash. `null` when a signal ended it. */
  readonly exitCode: number | null
  readonly timeoutMs: number
  readonly clamped: boolean
  readonly capBytes: number
}

/** The abort text with no output. Core `ABORTED_RESULT`. */
export function abortedResult(text: ShellText | undefined): BashResult {
  return { content: bashText.aborted(text), isError: true, aborted: true }
}

/**
 * The result of a finished process: core `execBash` lines 837 to 905, as a
 * pure function. The abort marker for the live stream is not sent here: see
 * {@link abortStreamMarker}.
 */
export function bashResult(state: BashEndState, text: ShellText | undefined): BashResult {
  const output = [state.stdout, state.stderr].filter(Boolean).join("\n").trim()
  if (state.aborted) {
    if (!output) return abortedResult(text)
    const trailed = `${output}\n${bashText.abortMarker(text)}`
    return {
      content: trailed,
      isError: true,
      aborted: true,
      truncCtx: { totalBytes: byteLength(trailed), totalLines: trailed.split("\n").length },
    }
  }
  if (state.capped) {
    // The marker is at the FRONT: the clamp keeps the head of a long body.
    const capMsg = bashText.outputCap(text, state.capBytes)
    const trailed = output ? `${capMsg}\n${output}` : capMsg
    return { content: trailed, isError: true, aborted: false, truncCtx: totals(trailed) }
  }
  const truncCtx = totals(output)
  if (state.timedOut) {
    const note = bashText.timedOut(text, state.timeoutMs, state.clamped)
    return {
      content: output ? `${output}\n${note}` : note,
      isError: true,
      aborted: false,
      truncCtx,
    }
  }
  if (state.exitCode !== 0) {
    return {
      content: output || bashText.exitCode(text, state.exitCode),
      isError: true,
      aborted: false,
      truncCtx,
    }
  }
  return { content: output, isError: false, aborted: false, truncCtx }
}

/** The text that core pushes through `onStdout` after the partial output of an aborted call. */
export function abortStreamMarker(text: ShellText | undefined): string {
  return `\n${bashText.abortMarker(text)}\n`
}

/** A command that is a bare `cd` with no shell operator: the path, unquoted. Else null. */
export function bareCdPath(command: string): string | null {
  const cdMatch = command.match(/^cd\s+(.+?)\s*$/)
  if (!cdMatch || /[;&|<>`$()]/.test(cdMatch[1])) return null
  const raw = cdMatch[1].trim()
  const quoted =
    (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
  return quoted ? raw.slice(1, -1) : raw
}

/**
 * Start one Bash call. See the module doc. Never throws: a thrown error
 * becomes the `tool_text.Bash.error` result, as in core.
 */
export function runBash(input: BashInput, deps: ShellDeps, opts: RunBashOptions = {}): BashRun {
  if (deps.signal?.aborted) return settled({ ...abortedResult(deps.text), noClamp: true })
  try {
    return startBash(input, deps, opts)
  } catch (e) {
    return settled(errorResult(deps.text, e))
  }
}

function startBash(input: BashInput, deps: ShellDeps, opts: RunBashOptions): BashRun {
  const { command } = input
  const { timeoutMs, clamped } = resolveBashTimeout(input.timeout)
  const cdPath = bareCdPath(command)
  if (cdPath !== null) return settled(bareCd(cdPath, deps))

  const capBytes = opts.capBytes ?? MAX_BASH_OUTPUT_BYTES
  const signal = deps.signal
  const acc = { stdout: "", stderr: "" }
  /** Per stream: may the text of the chunk that the output sink just saw be kept. */
  const keep: { stdout: boolean | undefined; stderr: boolean | undefined } = {
    stdout: undefined,
    stderr: undefined,
  }
  let capCount = 0
  let capped = false
  let aborted = false
  let promoted = false
  let handle: JobHandle<ProcessOutcome> | undefined

  const onText = (name: "stdout" | "stderr", s: string): void => {
    const ok = keep[name] ?? !capped
    keep[name] = undefined
    // Core cancels its readers at the abort: text after it is not read.
    if (promoted || aborted || !ok) return
    acc[name] += s
    ;(name === "stdout" ? deps.onStdout : deps.onStderr)?.(s)
  }

  handle = superviseJob(
    {
      kind: "process",
      argv: ["bash", "-c", command],
      cwd: deps.cwd.get(),
      env: shellChildEnv(deps.processEnv ?? process.env, deps.env?.values()),
      timeoutMs,
      capBytes: null,
      drainGroupOnLeaderExit: false,
      ...(signal ? { signal } : {}),
      ...(deps.registerChild ? { registerChild: deps.registerChild } : {}),
      ...(opts.spawn ? { spawn: opts.spawn } : {}),
    },
    {
      output(bytes, name) {
        deps.onOutput?.(bytes, name)
        if (promoted) return
        // Core order: the chunk that crosses the cap is still kept, the
        // chunks after it are dropped.
        keep[name] = !capped
        if (capped) return
        capCount += bytes.byteLength
        if (capCount > capBytes) {
          capped = true
          handle?.stop("output_cap")
        }
      },
      stdout: (s) => onText("stdout", s),
      stderr: (s) => onText("stderr", s),
    },
  )
  const job = handle

  const onAbort = (): void => {
    if (!promoted) aborted = true
  }
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }

  let settle: (f: BashForeground) => void = () => undefined
  const foreground = new Promise<BashForeground>((r) => {
    settle = r
  })
  let isSettled = false
  const finish = (f: BashForeground): void => {
    if (isSettled) return
    isSettled = true
    signal?.removeEventListener("abort", onAbort)
    settle(f)
  }

  job.done
    .then((outcome) => {
      if (promoted || job.promoted) return finish({ kind: "promoted" })
      if (outcome.end === "failed") {
        return finish({ kind: "result", result: errorResult(deps.text, outcome.error) })
      }
      const result = bashResult(
        {
          stdout: acc.stdout,
          stderr: acc.stderr,
          aborted,
          capped,
          timedOut: outcome.end === "timedout",
          exitCode: outcome.exitCode,
          timeoutMs,
          clamped,
          capBytes,
        },
        deps.text,
      )
      // Core streams the marker only after partial output. The canned abort
      // text (no output) has no truncCtx.
      if (aborted && result.truncCtx) deps.onStdout?.(abortStreamMarker(deps.text))
      finish({ kind: "result", result })
    })
    .catch((e: unknown) => {
      // A throwing text resolver or sink: the Bash error text, as core's catch.
      finish({ kind: "result", result: errorResult(deps.text, e) })
    })

  return {
    handle: job,
    foreground,
    promote() {
      if (isSettled || job.spawnFailed) return false
      promoted = true
      acc.stdout = ""
      acc.stderr = ""
      job.promote()
      finish({ kind: "promoted" })
      return true
    },
  }
}

/** Core bare-cd shortcut: resolve against the sticky cwd, move it when the path exists. */
function bareCd(path: string, deps: ShellDeps): BashResult {
  const from = deps.cwd.get()
  const newDir = resolve(from, path)
  if (!existsSync(newDir)) {
    return { content: bashText.cdNoDir(deps.text, path), isError: true, aborted: false }
  }
  if (from !== newDir) {
    try {
      deps.cwd.set(newDir)
    } catch {
      // A failing observer must not break Bash (core: the cwd listener).
    }
  }
  return { content: "", isError: false, aborted: false }
}

function errorResult(text: ShellText | undefined, e: unknown): BashResult {
  const detail = e instanceof Error ? e.message : String(e)
  return { content: bashText.error(text, detail), isError: true, aborted: false }
}

function settled(result: BashResult): BashRun {
  return {
    foreground: Promise.resolve({ kind: "result", result }),
    promote: () => false,
  }
}

function totals(s: string): BashTruncCtx {
  return { totalBytes: byteLength(s), totalLines: s.length === 0 ? 0 : s.split("\n").length }
}

function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8")
}
