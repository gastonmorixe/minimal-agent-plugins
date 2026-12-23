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
 *   that extends a base and has no own `include` counts as in-scope.
 * - If nothing can be resolved, assume **in-scope** (skip noisy ad-hoc).
 *
 * @module plugins/diagnostics/lib/tsconfig-scope
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, posix as posixPath, relative, resolve, sep } from "node:path"

/** configPath → lightweight include/exclude matcher. */
const lightweightCache = new Map<string, LightweightProject | null>()

interface LightweightProject {
  baseDir: string
  /** Absolute paths from `files`. */
  files: string[]
  /** Patterns as path segments. */
  include: string[][]
  exclude: string[][]
  /** True when a base config can give the `include`. */
  inheritsInclude: boolean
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

/** The string items of a config value. A project can put anything there. */
function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string") : undefined
}

function parseTsconfigLite(configPath: string): LightweightProject | null {
  const cached = lightweightCache.get(configPath)
  if (cached !== undefined) return cached
  let project: LightweightProject | null = null
  try {
    const json = JSON.parse(stripJsonc(readFileSync(configPath, "utf8"))) as {
      extends?: unknown
      include?: unknown
      exclude?: unknown
      files?: unknown
      compilerOptions?: { outDir?: unknown; declarationDir?: unknown }
    }
    const baseDir = dirname(configPath)
    const files = strings(json.files) ?? []
    const include = strings(json.include)
    const { outDir, declarationDir } = json.compilerOptions ?? {}
    project = {
      baseDir,
      // `files` names exact paths, and `exclude` does not apply to them.
      files: files.map((f) => resolve(baseDir, f.replace(CONFIG_DIR, "."))),
      include: (include ?? (files.length > 0 ? [] : ["**/*"])).map(patternSegments),
      // The same defaults as tsc.
      exclude: (
        strings(json.exclude) ?? [
          "node_modules",
          "bower_components",
          "jspm_packages",
          ...(strings([outDir, declarationDir]) ?? []),
        ]
      ).map(patternSegments),
      inheritsInclude: include === undefined && json.extends !== undefined,
    }
  } catch {
    // An unreadable config gives null, and the caller stays quiet.
  }
  lightweightCache.set(configPath, project)
  return project
}

const CONFIG_DIR = /^\$\{configDir\}/

/** Split a tsconfig pattern in path segments, with no `.` and no empty segment. */
function patternSegments(pattern: string): string[] {
  const posix = posixPath.normalize(pattern.replace(CONFIG_DIR, ".").replace(/\\/g, "/"))
  return posix.split("/").filter((part) => part !== "" && part !== ".")
}

/**
 * Match `items` against `pattern`, where a `star` item matches any number of
 * items. It goes back only to the last star, so the time is at most the
 * product of the two lengths. A RegExp from project text can take exponential
 * time and stop the agent.
 */
function wildcardMatch<T>(
  pattern: ArrayLike<T>,
  items: ArrayLike<T>,
  star: T,
  same: (p: T, item: T) => boolean,
): boolean {
  let p = 0
  let i = 0
  let lastStar = -1
  let resume = 0
  while (i < items.length) {
    if (p < pattern.length && pattern[p] === star) {
      lastStar = p++
      resume = i
    } else if (p < pattern.length && same(pattern[p] as T, items[i] as T)) {
      p++
      i++
    } else if (lastStar >= 0) {
      p = lastStar + 1
      i = ++resume
    } else return false
  }
  while (p < pattern.length && pattern[p] === star) p++
  return p === pattern.length
}

/** Match one path segment: `*` and `?` as in tsconfig. */
function segmentMatch(pattern: string, segment: string): boolean {
  return wildcardMatch(pattern, segment, "*", (p, c) => p === "?" || p === c)
}

/** Match whole paths, segment by segment: `**` is any number of folders. */
function pathMatch(pattern: readonly string[], path: readonly string[]): boolean {
  return wildcardMatch(pattern, path, "**", segmentMatch)
}

/** True when `include` covers the file. A last segment with no `.`, `*` or `?` is a folder. */
function included(pattern: readonly string[], path: readonly string[]): boolean {
  const last = pattern.at(-1)
  if (last === undefined || !/[.*?]/.test(last)) return pathMatch([...pattern, "**", "*"], path)
  return pathMatch(pattern, path)
}

/** True when `exclude` names the file or a folder above it. */
function excluded(pattern: readonly string[], path: readonly string[]): boolean {
  return path.some((_, i) => pathMatch(pattern, path.slice(0, i + 1)))
}

function lightweightInScope(configPath: string, absFile: string): boolean | null {
  const project = parseTsconfigLite(configPath)
  if (!project) return null
  if (project.files.includes(resolve(absFile))) return true
  const rel = relative(project.baseDir, absFile)
  if (rel.startsWith("..") || rel === "") return false
  const path = rel.split(sep)
  if (path.includes("node_modules")) return false
  if (project.exclude.some((pattern) => excluded(pattern, path))) return false
  // The base config can have an `include` that this module does not read.
  if (project.inheritsInclude) return true
  return project.include.some((pattern) => included(pattern, path))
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
