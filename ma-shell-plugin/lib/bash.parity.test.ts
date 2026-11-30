/**
 * Parity of the plugin Bash with the core Bash golden files (PROPOSAL 9.7).
 *
 * Each row of `minimal-agent-core/src/tools/__golden__/bash/*.json` is
 * replayed through {@link runBash}, with deps that mirror the core defaults:
 * the sticky cwd, the env of the core golden test (`LC_ALL=C`, no
 * `BASH_ENV` and no `ENV`) and the real text plugins. The result goes
 * through the same clamp and lift as core `executeTool` and the tool round,
 * then through the same normalizer. The record must equal the golden file:
 * `content`, `isError`, `aborted`, `outcome`, `truncInfo`, `truncParts`,
 * `raw` and `stream`.
 *
 * The golden files are read as data from the sibling core checkout. When it
 * is absent (a standalone clone), the test skips with a message. The core
 * modules come from the installed package directory (AGENTS.md).
 *
 * @module lib/bash.parity.test
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "bun:test"

import type { SidebandApi } from "@minimal-agent/core/host/sideband"

import { createCoreToolsSyntheticProvider } from "../../ma-core-tools-plugin/synthetic-text.ts"
import { createTurnRecoveryProvider } from "../../ma-turn-recovery-plugin/provider.ts"
import { createSyntheticTextResolver } from "../../node_modules/@minimal-agent/core/src/agent/synthetic-text.ts"
import { createDiagnostics } from "../../node_modules/@minimal-agent/core/src/diagnostics/hub.ts"
import { liftBuiltIn } from "../../node_modules/@minimal-agent/core/src/loops/tool-outcome-lift.ts"
import type { ToolExecResult } from "../../node_modules/@minimal-agent/core/src/tools/tools.ts"
import { clampToolRaw } from "../../node_modules/@minimal-agent/core/src/tools/truncation.ts"
import {
  joinTruncationParts,
  truncateToolOutputParts,
} from "../../node_modules/@minimal-agent/core/src/tools/truncation-parts.ts"
import { pluginSideband } from "../../tests/support/sideband.ts"

import { type BashResult, MAX_BASH_OUTPUT_BYTES, runBash } from "./bash.ts"
import type { CwdPort, ShellText } from "./deps.ts"
import {
  digestLongTexts,
  type Json,
  normalizeRecord,
  TMP_TOKEN,
  VOLATILE_MARK,
  type VolatileTotals,
} from "./golden-normalize.ts"

/** The golden files, read as data from the sibling core checkout. */
const GOLDEN_DIR = resolve(import.meta.dir, "../../../minimal-agent-core/src/tools/__golden__/bash")
const PRESENT = existsSync(GOLDEN_DIR)
if (!PRESENT) {
  console.warn(
    `[ma-shell parity] SKIP: no core Bash golden files at ${GOLDEN_DIR}. Check out minimal-agent-core next to minimal-agent-plugins.`,
  )
}

/** The env that the core golden test pins. `undefined` removes the key. */
const PINNED_ENV: Readonly<Record<string, string | undefined>> = {
  LC_ALL: "C",
  BASH_ENV: undefined,
  ENV: undefined,
}

/** The range of the volatile totals of the cap row (the core row data). */
const CAP_VOLATILE = { minBytes: MAX_BASH_OUTPUT_BYTES + 1, maxBytes: 4 * 1024 * 1024 }

type AbortSpec =
  | { kind: "before-start" }
  | { kind: "on-stdout"; includes: string }
  | { kind: "after-ms"; ms: number }

interface GoldenStep {
  input: { command: string; timeout?: number }
  abort: AbortSpec | null
  result: { stream: unknown; truncInfo: { totalBytes?: unknown } | null }
}

interface GoldenFile {
  contract: string
  row: string
  about: string
  steps: GoldenStep[]
}

function rowFiles(): string[] {
  if (!PRESENT) return []
  return readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
}

/** The clamp of core `executeTool`: the same parts, info and raw slice. */
function clampLikeCore(r: BashResult, text: ShellText): ToolExecResult {
  const out: ToolExecResult = {
    content: r.content,
    ...(r.isError ? { is_error: true } : {}),
    ...(r.aborted ? { _aborted: true } : {}),
  }
  if (r.noClamp) return out
  const parts = truncateToolOutputParts(r.content, { tool: "Bash", ...(r.truncCtx ?? {}) }, text)
  out.content = joinTruncationParts(parts)
  out._truncParts = parts
  out._truncInfo = { ...parts.info }
  if (parts.info.truncated) out._raw = clampToolRaw(r.content)
  return out
}

describe.skipIf(!PRESENT)("plugin Bash = core Bash golden files", () => {
  let root: string
  let text: ShellText
  let sideband: SidebandApi
  let sticky: string
  const cwd: CwdPort = {
    get: () => sticky,
    set: (p) => {
      sticky = p
    },
  }
  const processEnv: Record<string, string | undefined> = { ...process.env }
  for (const [k, v] of Object.entries(PINNED_ENV)) {
    if (v === undefined) delete processEnv[k]
    else processEnv[k] = v
  }

  beforeAll(async () => {
    sideband = await pluginSideband()
    text = createSyntheticTextResolver(
      [createTurnRecoveryProvider(), createCoreToolsSyntheticProvider()],
      createDiagnostics({ emit: () => undefined }),
      () => sideband,
    )
    root = realpathSync(mkdtempSync(join(tmpdir(), "bash-golden-")))
    mkdirSync(join(root, "child"))
    writeFileSync(join(root, "child", "marker.txt"), "hello\n")
    mkdirSync(join(root, "with space"))
    sticky = root
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  async function runStep(step: GoldenStep): Promise<{ raw: Json; result: ToolExecResult }> {
    const command = step.input.command.split(TMP_TOKEN).join(root)
    const stdout: string[] = []
    const stderr: string[] = []
    const ac = new AbortController()
    const abort = step.abort
    if (abort?.kind === "before-start") ac.abort()
    const timer = abort?.kind === "after-ms" ? setTimeout(() => ac.abort(), abort.ms) : undefined
    let fg: Awaited<ReturnType<typeof runBash>["foreground"]>
    try {
      const run = runBash(
        { command, ...(step.input.timeout === undefined ? {} : { timeout: step.input.timeout }) },
        {
          cwd,
          processEnv,
          text,
          ...(abort ? { signal: ac.signal } : {}),
          onStdout: (s) => {
            stdout.push(s)
            if (abort?.kind === "on-stdout" && stdout.join("").includes(abort.includes)) {
              ac.abort()
            }
          },
          onStderr: (s) => {
            stderr.push(s)
          },
        },
      )
      fg = await run.foreground
    } finally {
      clearTimeout(timer)
    }
    if (fg.kind !== "result") throw new Error("a foreground call was promoted")
    const result = clampLikeCore(fg.result, text)
    const outcome = liftBuiltIn(result, {
      text,
      onFallback: (reason) => {
        throw new Error(`the lift fell back (${reason})`)
      },
    })
    const raw = JSON.parse(
      JSON.stringify({
        input: step.input,
        abort: step.abort,
        result: {
          content: result.content,
          isError: result.is_error === true,
          aborted: result._aborted === true,
          outcome,
          truncInfo: result._truncInfo ?? null,
          truncParts: result._truncParts
            ? { notice: result._truncParts.notice, facts: result._truncParts.facts }
            : null,
          raw: result._raw ?? null,
          stream:
            step.result.stream === null
              ? null
              : { stdout: stdout.join(""), stderr: stderr.join("") },
        },
      }),
    ) as Json
    return { raw, result }
  }

  for (const file of rowFiles()) {
    it(file.slice(0, -".json".length), async () => {
      const golden = JSON.parse(readFileSync(join(GOLDEN_DIR, file), "utf8")) as GoldenFile
      const steps: Json[] = []
      for (const step of golden.steps) {
        const { raw, result } = await runStep(step)
        const info = result._truncInfo
        const isVolatile = step.result.truncInfo?.totalBytes === VOLATILE_MARK
        const volatile: VolatileTotals | undefined =
          isVolatile && info
            ? {
                ...CAP_VOLATILE,
                values: [info.totalBytes, info.totalLines].filter(
                  (n): n is number => n !== undefined,
                ),
              }
            : undefined
        const normalized = normalizeRecord(raw, {
          roots: [root],
          rawContent: result.content,
          truncated: info?.truncated === true,
          ...(volatile ? { volatile } : {}),
        })
        steps.push(digestLongTexts(normalized))
      }
      const actual = { contract: golden.contract, row: golden.row, about: golden.about, steps }
      expect(actual as unknown).toEqual(golden)
    }, 20_000)
  }

  it("reads at least the 23 core rows", () => {
    expect(rowFiles().length).toBeGreaterThanOrEqual(23)
  })
})
