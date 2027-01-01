/**
 * The gates of the plugin and the search for the `rex` program.
 *
 * All functions take the environment as an argument. They start no process.
 *
 * @module rex/lib/rex-env
 */

import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path"

import type { RunModeFact } from "@minimal-agent/core/plugin-api/types/plugin"

/** An environment record. */
export type Env = Readonly<Record<string, string | undefined>>

/** The Rex pane of this process, and the program that controls it. */
export interface RexPane {
  /** The absolute path of the `rex` program. */
  readonly rex: string
  /** The block id of the pane, `block:<uuid>`. */
  readonly block: string
  /** The environment for the program. `REX_SERVER` in it selects the server. */
  readonly env: Env
}

/** The pane, or the reason why the plugin does nothing. */
export type PaneResult =
  | { readonly ok: true; readonly pane: RexPane }
  | { readonly ok: false; readonly reason: string }

const BLOCK_ID = /^block:[0-9a-f-]{36}$/

/** In a multiplexer, `REX_BLOCK` can name a pane that the user does not see. */
const MULTIPLEXER_KEYS = ["TMUX", "STY", "ZELLIJ"] as const

/** The reason why this process must not touch a pane, or `null`. */
export function closedGate(env: Env, run: RunModeFact | undefined): string | null {
  if (run?.mode !== "repl" || run.interactive !== true) return "not the interactive REPL"
  if (!BLOCK_ID.test(env.REX_BLOCK ?? "")) return "no valid REX_BLOCK"
  if (env.TERM_PROGRAM !== "rex") return "TERM_PROGRAM is not rex"
  const multiplexer = MULTIPLEXER_KEYS.find((key) => env[key])
  return multiplexer ? `${multiplexer} is set` : null
}

function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path)
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** The path and, if it is different, the real path. */
function bothPaths(path: string): string[] {
  return [...new Set([path, realPath(path) ?? path])]
}

/**
 * Gives a test for a program that a project can supply. A project must not
 * select what runs here. The repository of a folder is the highest folder with
 * `.git`, from that folder up. Home and its parents are never a repository,
 * because some users keep home in git. The test is true in these cases:
 *
 * 1. The program is in a `node_modules` folder.
 * 2. The program is in the repository of the start folder, or in the start
 *    folder if there is no repository. This does not apply if the start folder
 *    is home or a parent of home.
 * 3. The program is below home, in a repository.
 */
function projectTest(env: Env, startDir: string): (program: string) => boolean {
  const homes = bothPaths(isAbsolute(env.HOME ?? "") ? (env.HOME ?? "") : homedir())
  const holdsHome = (dir: string): boolean => homes.some((home) => isInside(home, dir))
  const repository = (from: string): string | null => {
    let found: string | null = null
    for (let dir = from; !holdsHome(dir) && dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, ".git"))) found = dir
    }
    return found
  }
  const projects = bothPaths(startDir)
    .filter((dir) => !holdsHome(dir))
    .map((dir) => repository(dir) ?? dir)
  return (program) =>
    program.split(sep).includes("node_modules") ||
    projects.some((project) => isInside(program, project)) ||
    (homes.some((home) => isInside(program, home)) && repository(dirname(program)) !== null)
}

/**
 * Find `rex`: first in `REX_BIN_DIR`, then in each `PATH` entry. An entry that
 * is not absolute does not count. A program of a project (by its path or its
 * real path) does not count, see {@link projectTest}.
 */
export function findRex(env: Env, startDir: string): string | null {
  const isFromProject = projectTest(env, startDir)
  for (const dir of [env.REX_BIN_DIR ?? "", ...(env.PATH ?? "").split(delimiter)]) {
    if (!isAbsolute(dir)) continue
    const path = join(dir, "rex")
    if (!isProgram(path)) continue
    // The real path of the folder also counts: `rex` in it can be a link to a good program.
    const paths = [path, join(realPath(dir) ?? dir, "rex"), realPath(path) ?? path]
    if (!paths.some(isFromProject)) return path
  }
  return null
}

/** Examine all gates, then find the program. */
export function detectRexPane(
  env: Env,
  run: RunModeFact | undefined,
  startDir: string,
): PaneResult {
  const reason = closedGate(env, run)
  if (reason !== null) return { ok: false, reason }
  const rex = findRex(env, startDir)
  if (rex === null) return { ok: false, reason: "no rex program found" }
  return { ok: true, pane: { rex, block: env.REX_BLOCK ?? "", env } }
}
