/**
 * Resolve whether a file is covered by the nearest TypeScript project.
 *
 * Used by type providers' {@link DiagnosticProvider.inScope} so the
 * out-of-scope `tsc --ignoreConfig` fallback only runs for files that
 * really are outside a tsconfig. Without this, clean in-project files
 * fall through to ad-hoc checks that ignore `paths`/`baseUrl` and emit
 * false TS2307s on path aliases like `@/…`.
 *
 * Implementation notes:
 * - Never load the `typescript` package of the project: its code would run in
 *   the agent process, and a cloned repo can bring its own copy. Our own copy
 *   (TypeScript 7) has no `parseJsonConfigFileContent`.
 * - So this module reads the nearest `tsconfig.json` itself and matches
 *   `files`, `include` and `exclude`. It does not follow `extends`: a config
 *   with no `files` and no `include` covers its whole folder. That is enough
 *   to gate the ad-hoc path, and a wrong answer there is the quiet one.
 * - If nothing can be resolved, assume **in-scope** (skip noisy ad-hoc).
 *
 * @module plugins/diagnostics/lib/tsconfig-scope
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"

/** configPath → lightweight include/exclude matcher. */
const lightweightCache = new Map<string, LightweightProject | null>()

interface LightweightProject {
  baseDir: string
  /** Absolute paths from `files`. */
  files: string[]
  include: string[]
  exclude: string[]
}

/** Walk parents from `startDir` up to (and including) `root` for tsconfig.json. */
function findTsconfigUp(startDir: string, root: string): string | null {
  const rootAbs = resolve(root)
  let dir = resolve(startDir)
  for (;;) {
    const candidate = join(dir, "tsconfig.json")
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        /* ignore */
      }
    }
    if (dir === rootAbs) break
    const parent = dirname(dir)
    if (parent === dir) break
    // Don't walk above workspace root.
    const rel = relative(rootAbs, parent)
    if (rel.startsWith("..")) break
    dir = parent
  }
  return null
}

/** Strip // and /* comments from a tsconfig-ish JSONC string (good enough). */
function stripJsonc(raw: string): string {
  let out = ""
  let i = 0
  let inStr = false
  let quote = ""
  let escape = false
  while (i < raw.length) {
    const c = raw[i]
    if (inStr) {
      out += c
      if (escape) escape = false
      else if (c === "\\") escape = true
      else if (c === quote) inStr = false
      i++
      continue
    }
    if (c === '"' || c === "'") {
      inStr = true
      quote = c
      out += c
      i++
      continue
    }
    if (c === "/" && raw[i + 1] === "/") {
      i += 2
      while (i < raw.length && raw[i] !== "\n") i++
      continue
    }
    if (c === "/" && raw[i + 1] === "*") {
      i += 2
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++
      i += 2
      continue
    }
    out += c
    i++
  }
  // trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, "$1")
}

function parseTsconfigLite(configPath: string): LightweightProject | null {
  const cached = lightweightCache.get(configPath)
  if (cached !== undefined) return cached
  try {
    const raw = readFileSync(configPath, "utf8")
    const json = JSON.parse(stripJsonc(raw)) as {
      include?: string[]
      exclude?: string[]
      files?: string[]
      compilerOptions?: { rootDir?: string }
    }
    const baseDir = dirname(configPath)
    // `files` names exact paths, and `exclude` does not apply to them.
    const files = (json.files ?? []).map((f) => resolve(baseDir, f))
    const include = json.include ?? (files.length > 0 ? [] : ["**/*"])
    const exclude =
      json.exclude && json.exclude.length > 0
        ? json.exclude
        : ["node_modules", "bower_components", "jspm_packages", "dist", "out", "build"]
    const project: LightweightProject = { baseDir, files, include, exclude }
    lightweightCache.set(configPath, project)
    return project
  } catch {
    lightweightCache.set(configPath, null)
    return null
  }
}

/**
 * Convert a tsconfig glob (relative to baseDir) into a RegExp matching a
 * posix-normalized path relative to baseDir.
 *
 * Supports `*`, `**`, `?`, and trailing directory patterns like `src` (→ `src/**`).
 */
function globToRegExp(pattern: string): RegExp {
  let pat = pattern.replace(/\\/g, "/")
  // Bare directory name without glob → match that tree.
  if (!pat.includes("*") && !pat.includes("?") && !pat.includes(".")) {
    // Could still be a file without extension; if it has no slash and looks like a dir pattern
    // tsconfig treats non-glob include entries as directories (include all under them).
    if (!pat.endsWith("/")) pat = `${pat}/**/*`
    else pat = `${pat}**/*`
  }
  // Patterns without ** that don't start with **/ still match from base.
  let re = "^"
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]
    if (c === "*") {
      if (pat[i + 1] === "*") {
        // ** or **/
        if (pat[i + 2] === "/") {
          re += "(?:.*/)?"
          i += 2
        } else {
          re += ".*"
          i += 1
        }
      } else {
        re += "[^/]*"
      }
    } else if (c === "?") {
      re += "[^/]"
    } else if ("+|(){}^$[]".includes(c)) {
      re += `\\${c}`
    } else if (c === ".") {
      re += "\\."
    } else {
      re += c
    }
  }
  re += "$"
  return new RegExp(re)
}

function matchAny(globs: string[], relPosix: string): boolean {
  for (const g of globs) {
    if (globToRegExp(g).test(relPosix)) return true
    // Also allow matching when pattern is a prefix directory already handled by globToRegExp
  }
  return false
}

function lightweightInScope(configPath: string, absFile: string): boolean | null {
  const project = parseTsconfigLite(configPath)
  if (!project) return null
  if (project.files.includes(resolve(absFile))) return true
  const rel = relative(project.baseDir, absFile)
  if (rel.startsWith("..") || rel === "") return false
  const relPosix = rel.split(sep).join("/")

  // Default exclude node_modules etc.
  if (matchAny(project.exclude, relPosix)) return false
  // Common: exclude also matches path segments (node_modules anywhere)
  if (relPosix.split("/").includes("node_modules")) return false

  return matchAny(project.include, relPosix)
}

/**
 * True when `filePath` is part of a TypeScript project rooted under `root`.
 * Returns `true` when we cannot decide (assume in-scope so the ad-hoc
 * fallback does not invent path-alias errors).
 */
export function isPathInTsconfigScope(root: string, filePath: string): boolean {
  const abs = isAbsolute(filePath) ? filePath : resolve(root, filePath)
  const rootAbs = resolve(root)

  const relToRoot = relative(rootAbs, abs)
  if (relToRoot.startsWith("..")) return false

  const configPath =
    findTsconfigUp(dirname(abs), root) ??
    (existsSync(join(root, "tsconfig.json")) ? join(root, "tsconfig.json") : null)
  if (!configPath) return false
  const cfgRel = relative(rootAbs, configPath)
  if (cfgRel.startsWith("..")) return false

  const lite = lightweightInScope(configPath, abs)
  if (lite === null) return true // unreadable config → quiet
  return lite
}

/** Test helper: drop caches between fixtures. */
export function resetTsconfigScopeCache(): void {
  lightweightCache.clear()
}
