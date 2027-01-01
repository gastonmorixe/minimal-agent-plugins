/**
 * A fake `rex` program for tests. It keeps the label of one pane in a file and
 * writes each call to a log.
 *
 * Tests must never start the real `rex`: it would rename a pane of the
 * developer. {@link FakeRex.env} gives a full environment with no value of the
 * shell, and {@link assertFakeOnly} stops a test that can find another `rex`.
 *
 * @module rex/fixtures/fake-rex
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { findRex, type RexPane } from "../lib/rex-env.ts"

/** The block id of the fake pane. */
export const FAKE_BLOCK = "block:00000000-0000-4000-8000-0000deadbeef"

/**
 * How one command of the fake program behaves.
 *
 * - `late`: it does its work after 1 s, if nothing stopped it.
 * - `server-late`: for `rename`. The program hangs, but the server already has
 *   the request. The label changes after 1 s, also if the program is killed.
 * - `grandchild`: it ends, but a process that it started keeps stdout open.
 */
export type FakeMode =
  | "ok"
  | "bad-json"
  | "hang"
  | "slow"
  | "late"
  | "server-late"
  | "grandchild"
  | `exit ${number}`

const SCRIPT = `#!/bin/sh
PATH=/usr/bin:/bin
D="$(dirname "$0")/../state"
MODE="$(cat "$D/mode-$5" 2>/dev/null)"
printf '%s' "$PWD" > "$D/cwd"
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\n'; } >> "$D/calls"
# It ends when the test removes the folder, so no process stays.
hang() { trap '' TERM; while [ -d "$D" ]; do sleep 0.05; done; exit 9; }
case "$MODE" in
  hang) hang ;;
  slow) sleep 0.4 ;;
  late) sleep 1 ;;
  server-late) (sleep 1; printf '%s' "$8" > "$D/label") > /dev/null 2>&1 & hang ;;
  grandchild) sleep 3 & ;;
  bad-json) echo 'not json'; exit 0 ;;
  exit*) exit "\${MODE#exit }" ;;
esac
case "$5" in
  inspect)
    L="$(sed 's/[\\\\"]/\\\\&/g' "$D/label")"
    printf '{"block":{"label":"%s","flavor":"com.superlogical.terminal.shell"}}\\n' "$L" ;;
  rename) printf '%s' "$8" > "$D/label" ;;
  *) exit 2 ;;
esac
`

/** Wait until `condition` is true. */
export async function until(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 4000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error("the condition did not become true")
    await Bun.sleep(5)
  }
}

/** One fake pane with its program, agent home and project folder. */
export class FakeRex {
  readonly root = mkdtempSync(join(tmpdir(), "ma-rex-"))
  readonly binDir = join(this.root, "bin")
  readonly program = join(this.binDir, "rex")
  readonly agentHome = join(this.root, "agent-home")
  readonly project = join(this.root, "project")
  private readonly state = join(this.root, "state")

  constructor(label = "shell") {
    for (const dir of [this.binDir, this.agentHome, this.project, this.state]) mkdirSync(dir)
    writeFileSync(this.program, SCRIPT, { mode: 0o755 })
    this.setLabel(label)
  }

  /** The full environment of a test process. Nothing comes from the shell. */
  env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      HOME: this.root,
      PATH: "/usr/bin:/bin",
      TMPDIR: this.root,
      REX_BIN_DIR: this.binDir,
      REX_BLOCK: FAKE_BLOCK,
      TERM_PROGRAM: "rex",
      MINIMAL_AGENT_HOME: this.agentHome,
      MINIMAL_AGENT_AUTH_FILE: join(this.agentHome, "auth.jsonc"),
      ...extra,
    }
  }

  /** The pane data for a direct call, checked with {@link assertFakeOnly}. */
  pane(): RexPane {
    const env = this.env()
    assertFakeOnly(env, this.program, this.project)
    return { rex: this.program, block: FAKE_BLOCK, env }
  }

  label(): string {
    return readFileSync(join(this.state, "label"), "utf8")
  }

  /** Change the label as the user does, with no call in the log. */
  setLabel(label: string): void {
    writeFileSync(join(this.state, "label"), label)
  }

  setMode(command: "inspect" | "rename", mode: FakeMode): void {
    writeFileSync(join(this.state, `mode-${command}`), mode)
  }

  /** The arguments of each call. */
  calls(): string[][] {
    const path = join(this.state, "calls")
    if (!existsSync(path)) return []
    const lines = readFileSync(path, "utf8").split("\x1f\n").slice(0, -1)
    return lines.map((line) => line.split("\x1f"))
  }

  /** The labels of all rename calls. */
  renames(): string[] {
    return this.calls()
      .filter((args) => args[4] === "rename")
      .map((args) => args[7] ?? "")
  }

  /** The working folder of the last call. */
  lastCwd(): string {
    return readFileSync(join(this.state, "cwd"), "utf8")
  }

  /** The path of the record file. */
  get recordPath(): string {
    return join(this.agentHome, "rex-plugin", `${FAKE_BLOCK.slice("block:".length)}.json`)
  }

  /** The record file as data, or `null`. */
  record(): unknown {
    return existsSync(this.recordPath) ? JSON.parse(readFileSync(this.recordPath, "utf8")) : null
  }

  /** Write a record file. A string goes into the file with no change. */
  writeRecord(data: unknown): void {
    mkdirSync(dirname(this.recordPath), { recursive: true })
    writeFileSync(this.recordPath, typeof data === "string" ? data : JSON.stringify(data))
  }

  dispose(): void {
    rmSync(this.root, { recursive: true, force: true })
  }
}

/** Throw if the plugin, with this environment, would use another program or pane. */
export function assertFakeOnly(
  env: Readonly<Record<string, string | undefined>>,
  program: string,
  projectDir: string,
): void {
  const found = findRex(env, projectDir)
  if (found !== program) throw new Error(`the test would start ${found}, not the fake rex`)
  if (env.REX_BLOCK !== FAKE_BLOCK) throw new Error("the test has a real REX_BLOCK")
  for (const key of ["OSC7577_TOKEN", "REX_SERVER", "REX_APP"]) {
    if (env[key] !== undefined) throw new Error(`the test has ${key}`)
  }
}
