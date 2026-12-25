/**
 * The Computer tool's `action` enum maps to daemon routes. This module owns the
 * mapping + light per-action validation on the bun side (the Swift daemon also
 * validates, this is just a fast fail with a clear message).
 *
 * @module lib/routes
 */

import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"

import { PATH_ONLY_FIELDS, preparePath } from "./strokes.ts"

export const ROUTES = [
  "ping",
  "perms",
  "apps",
  "activate",
  "open",
  "windows",
  "snapshot",
  "find",
  "elementAtPoint",
  "focused",
  "describe",
  "getValue",
  "setValue",
  "perform",
  "mouse",
  "type",
  "key",
  "keypress",
  "screenshot",
  "targets",
  "wait",
  "batch",
] as const

export type Route = (typeof ROUTES)[number]

/** Type guard: is the string one of the known route names? */
export function isRoute(s: string): s is Route {
  return (ROUTES as readonly string[]).includes(s)
}

/** The routes that change the state of the Mac. A second run is not safe (H-03). */
const MUTATING_ROUTES: ReadonlySet<string> = new Set<Route>([
  "perform",
  "setValue",
  "mouse",
  "type",
  "key",
  "keypress",
  "activate",
  "open",
])

/**
 * True when the route posts input or changes an app. Only these routes stop
 * when the user is active, so only these need an input session. `perms` with a
 * prompt is not one of them, but {@link isMutatingRequest} includes it.
 */
export function isInputRequest(route: string): boolean {
  return MUTATING_ROUTES.has(route)
}

/** True when a daemon request can change state, so it must not run two times. */
export function isMutatingRequest(route: string, body?: Record<string, unknown>): boolean {
  if (route === "perms") return Boolean(body?.prompt)
  return MUTATING_ROUTES.has(route)
}

/**
 * The daemon routes that only read. An older helper gets no other route. It is a
 * list of permitted routes, so a new route is refused until someone adds it.
 */
const READ_ROUTES: ReadonlySet<string> = new Set<Route>([
  "ping",
  "perms",
  "apps",
  "windows",
  "snapshot",
  "find",
  "elementAtPoint",
  "focused",
  "describe",
  "getValue",
  "screenshot",
  "targets",
])

/**
 * True when a daemon request only reads. `perms` with a prompt is not a read: it
 * shows system dialogs and opens System Settings.
 */
export function isReadRequest(route: string, body?: Record<string, unknown>): boolean {
  if (!READ_ROUTES.has(route)) return false
  return route !== "perms" || body?.prompt === undefined || body.prompt === false
}

/** True when a full tool call only reads: a `wait`, or a `batch` where each step only reads. */
export function isReadCall(route: string, body: Record<string, unknown>): boolean {
  if (route === "wait") return true
  if (route !== "batch") return isReadRequest(route, body)
  return (body.sequence as Record<string, unknown>[]).every(
    (step) => step.action !== "batch" && isReadCall(String(step.action), step),
  )
}

export interface ValidatedInput {
  route: Route
  body: Record<string, unknown>
}

export interface ValidationOk {
  ok: true
  route: Route
  body: Record<string, unknown>
}
export interface ValidationErr {
  ok: false
  error: string
  /** The strokes of a `path` that has no target, in screen points. */
  noTarget?: number[][]
}
export type ValidationResult = ValidationOk | ValidationErr

const NUM = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const STR = (v: unknown): v is string => typeof v === "string" && v.length > 0

/** An integer from `min` to `max`, both included (review R3, R10). */
const INT_IN = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max

/** The largest `pid_t` (Int32). A larger pid traps the Swift daemon. */
export const MAX_PID = 2 ** 31 - 1

/** The largest `CGWindowID` and `CGDirectDisplayID` (UInt32). */
export const MAX_UINT32 = 2 ** 32 - 1

/** The error text of a bad pid. */
const PID_ERROR = `pid must be an integer from 1 to ${MAX_PID}.`

/** The `screenshot` modes that the daemon knows. */
export const SCREENSHOT_MODES = ["screen", "area", "window", "app"] as const

/** The `screenshot` formats that the daemon knows. */
export const SCREENSHOT_FORMATS = ["path", "base64"] as const

/** The `snapshot` formats that the daemon knows. The first one is the default of the tool. */
export const SNAPSHOT_FORMATS = ["interactive", "text", "json"] as const

/** The boolean fields that only `snapshot` reads. */
const SNAPSHOT_ONLY_FIELDS = ["includeMenuBar", "boxes"] as const

/** The conditions that `wait` supports. */
export const WAIT_CONDITIONS = ["element", "gone", "title", "focused"] as const

/** Maximum number of steps allowed in a single `batch` call. */
export const MAX_BATCH_STEPS = 20

/** Bounds for `wait` `timeoutMs` and `pollMs`. */
export const MIN_WAIT_TIMEOUT_MS = 50
export const MAX_WAIT_TIMEOUT_MS = 30_000
export const DEFAULT_WAIT_TIMEOUT_MS = 5_000
export const MIN_WAIT_POLL_MS = 50
export const MAX_WAIT_POLL_MS = 1_000
export const DEFAULT_WAIT_POLL_MS = 150

/** The integer fields with a range, and the range (H-09). The daemon has the same bounds. */
const FIELD_BOUNDS: ReadonlyArray<readonly [field: string, min: number, max: number]> = [
  ["clicks", 1, 3],
  ["steps", 1, 100],
  ["holdMs", 0, 5000],
  ["maxDepth", 1, 50],
  ["maxNodes", 1, 5000],
]

/** Modifier names accepted on `key` and `keypress`, case-insensitive. */
const KNOWN_MODIFIERS: ReadonlySet<string> = new Set([
  "cmd",
  "command",
  "meta",
  "super",
  "shift",
  "alt",
  "option",
  "opt",
  "ctrl",
  "control",
  "fn",
  "function",
  "caps",
  "capslock",
])

/** The modifiers in an error text. */
const MODIFIER_HINT = "Use cmd, shift, alt, ctrl, fn or caps."

/**
 * Check the parts of a `combo`. The helper takes the last part that is not a
 * modifier as the key, so `cmd+shfit+c` was `cmd+c`. A combo with no key goes
 * to the helper, which gives the error.
 *
 * @returns An error text, or null when at most one part is not a modifier.
 */
function comboError(combo: string): string | null {
  // As in Swift, `split` gives no empty parts.
  const parts = combo.split("+").filter((p) => p !== "")
  const others = parts.map((p) => p.trim()).filter((p) => !KNOWN_MODIFIERS.has(p.toLowerCase()))
  if (others.length <= 1) return null
  return `unrecognized modifier '${others[0]}' in the combo '${combo}'. ${MODIFIER_HINT} Put one key last.`
}

/** The maximum characters (code points) of one `type` call. */
export const MAX_TEXT_CHARS = 10_000

/** Keys that can change the prototype of a copied object (H-02). */
export const BLOCKED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])

/**
 * The keys that a `batch` step accepts: each manifest property of one action,
 * and the `ref` shorthand. `lib/manifest.test.ts` compares it with the manifest.
 */
const STEP_KEYS: ReadonlySet<string> = new Set(
  `action ref pid bundleId maxDepth maxNodes visibleOnly flatten role title identifier
  valueContains limit el axAction value op x y toX toY button clicks steps dy dx text combo key
  modifiers holdMs mode w h display displayId windowId maxSize cursor format for
  timeoutMs pollMs outputDir prompt pane includeMenuBar boxes url strokes box view curve`.split(
    /\s+/,
  ),
)

/** The first field that only `snapshot` reads, when the action is a different one. */
function snapshotOnlyField(action: unknown, body: Record<string, unknown>): string | undefined {
  if (action === "snapshot") return undefined
  return SNAPSHOT_ONLY_FIELDS.find((k) => body[k] !== undefined && body[k] !== null)
}

/** The error text of the first bad key of one `batch` step, or null. */
function stepKeyError(step: Record<string, unknown>): string | null {
  const bad = Object.keys(step).find((k) => !STEP_KEYS.has(k))
  if (bad !== undefined) return `has an unknown key '${bad}'. No step ran.`
  const field = snapshotOnlyField(step.action, step)
  return field === undefined ? null : `has '${field}', which is only for snapshot. No step ran.`
}

/** Check the fields of a `snapshot` body. Gives an error text, or null. */
function snapshotError(body: Record<string, unknown>): string | null {
  const format = body.format ?? SNAPSHOT_FORMATS[0]
  if (typeof format !== "string" || !(SNAPSHOT_FORMATS as readonly string[]).includes(format))
    return `snapshot: format '${String(format)}' is not known. Use ${SNAPSHOT_FORMATS.join(", ")}.`
  for (const field of SNAPSHOT_ONLY_FIELDS) {
    if (body[field] !== undefined && typeof body[field] !== "boolean")
      return `snapshot: ${field} must be a boolean.`
  }
  if (body.flatten !== undefined && format !== "json")
    return "snapshot: flatten is only for format json. Remove it, or set format to json."
  return null
}

/** The minimum `maxSize` (long edge, in pixels) that the daemon accepts. */
export const MIN_MAX_SIZE = 64

/**
 * The `maxSize` of a screenshot call that gives none. 3000 px is the smallest
 * side limit of a provider for a request with many images. The host makes a
 * larger image smaller, and then the `scale` of the result is wrong.
 */
export const DEFAULT_MAX_SIZE = 3000

/** The hint that ends each screenshot target error. */
const TARGETS_HINT = "Use `targets` to get the window ids and the display list."

/**
 * Check the target fields of a `screenshot` body.
 *
 * @param body - The daemon body, without `action`.
 * @returns An error text, or null when the body is valid.
 */
export function screenshotError(body: Record<string, unknown>): string | null {
  const mode = body.mode ?? "screen"
  if (typeof mode !== "string" || !(SCREENSHOT_MODES as readonly string[]).includes(mode))
    return `screenshot: the mode '${String(mode)}' is not known. Use ${SCREENSHOT_MODES.join(", ")}.`
  if (body.maxSize !== undefined && !INT_IN(body.maxSize, MIN_MAX_SIZE, Number.MAX_SAFE_INTEGER))
    return `screenshot: maxSize must be an integer, ${MIN_MAX_SIZE} or more.`
  if (body.display !== undefined && !INT_IN(body.display, 0, Number.MAX_SAFE_INTEGER))
    return `screenshot: display must be an integer, 0 or more. ${TARGETS_HINT}`
  if (body.displayId !== undefined && !INT_IN(body.displayId, 0, MAX_UINT32))
    return `screenshot: displayId must be an integer from 0 to ${MAX_UINT32}. ${TARGETS_HINT}`
  if (body.windowId !== undefined && !INT_IN(body.windowId, 1, MAX_UINT32))
    return `screenshot: windowId must be an integer from 1 to ${MAX_UINT32}. ${TARGETS_HINT}`
  if (body.pid !== undefined && !INT_IN(body.pid, 1, MAX_PID)) return `screenshot: ${PID_ERROR}`
  if (
    body.format !== undefined &&
    (typeof body.format !== "string" ||
      !(SCREENSHOT_FORMATS as readonly string[]).includes(body.format))
  )
    return `screenshot: format '${String(body.format)}' is not known. Use ${SCREENSHOT_FORMATS.join(", ")}.`
  if (body.outputDir !== undefined && !STR(body.outputDir))
    return "screenshot: outputDir must be a directory path."
  switch (mode) {
    case "area": {
      const missing = ["x", "y", "w", "h"].filter((k) => !NUM(body[k]))
      if (missing.length > 0)
        return `screenshot area: give x, y, w and h as numbers in points. Missing: ${missing.join(", ")}.`
      if ((body.w as number) <= 0 || (body.h as number) <= 0)
        return `screenshot area: w and h must be more than 0. ${TARGETS_HINT}`
      break
    }
    case "window":
      if (!NUM(body.windowId) && !STR(body.el) && !NUM(body.pid) && !STR(body.bundleId))
        return `screenshot window: give windowId, el, pid or bundleId. ${TARGETS_HINT}`
      break
    case "app":
      if (!NUM(body.pid) && !STR(body.bundleId))
        return `screenshot app: give pid or bundleId. ${TARGETS_HINT}`
      break
    default:
      break
  }
  return null
}

/** The paths that make a relative `outputDir` absolute. */
export interface PathContext {
  /** The agent cwd. A relative `outputDir` is resolved against it. */
  cwd?: string
  /** The home directory for a `~/` prefix. The default is `os.homedir()`. */
  home?: string
}

/**
 * Make a screenshot `outputDir` absolute (review R6). The daemon writes to the
 * path as given, and its cwd is not the agent cwd.
 *
 * 1. `~` and `~/x` expand with the home directory.
 * 2. An absolute path stays (normalized).
 * 3. A relative path resolves against `ctx.cwd`. With no cwd, it is an error.
 *
 * @param dir - The `outputDir` value.
 * @param ctx - The agent cwd and the home directory.
 * @returns The absolute path, or an error text.
 */
export function resolveOutputDir(
  dir: string,
  ctx: PathContext = {},
): { ok: true; dir: string } | { ok: false; error: string } {
  const home = ctx.home ?? homedir()
  if (dir === "~") return { ok: true, dir: home }
  if (dir.startsWith("~/")) return { ok: true, dir: resolve(home, dir.slice(2)) }
  if (isAbsolute(dir)) return { ok: true, dir: resolve(dir) }
  if (dir.startsWith("~"))
    return {
      ok: false,
      error: `screenshot: outputDir '${dir}' is not supported. Use '~/' or an absolute path.`,
    }
  if (!ctx.cwd || !isAbsolute(ctx.cwd))
    return {
      ok: false,
      error: `screenshot: outputDir '${dir}' is relative and the agent cwd is not known. Use an absolute path.`,
    }
  return { ok: true, dir: resolve(ctx.cwd, dir) }
}

/** Check an `open` body. The error never has the URL, because it can hold a secret. */
function openError(body: Record<string, unknown>): string | null {
  if (body.bundleId === undefined && body.url === undefined) return "open requires bundleId or url."
  const bad = ["pid", "windowId", "el"].find((k) => body[k] !== undefined)
  if (bad !== undefined) return `open does not accept '${bad}'. Use bundleId, url or both.`
  if (body.timeoutMs !== undefined && !INT_IN(body.timeoutMs, 1000, 20_000))
    return "open: timeoutMs must be an integer from 1000 to 20000."
  if (body.url === undefined) return null
  const ok =
    typeof body.url === "string" &&
    /^https?:\/\/[^/?#\s\\][^\s\\]*$/i.test(body.url) &&
    URL.canParse(body.url)
  return ok ? null : "open: url must start with http:// or https:// and have no spaces."
}

/** The operations of `mouse` that a model can give as the action by mistake. */
const MOUSE_OPS: ReadonlySet<unknown> = new Set(
  "move click doubleclick rightclick middleclick down up drag path scroll".split(" "),
)

/**
 * Change the action `click` to `mouse` with the operation `click`. A model gives
 * it frequently, and it has only one meaning. With a different `op` it stays the
 * same, and is an error.
 */
function withMouseClick(input: Record<string, unknown>): Record<string, unknown> {
  const isClick = input.action === "click" && (input.op ?? "click") === "click"
  return isClick ? { ...input, action: "mouse", op: "click" } : input
}

/** True for an object that can be a step of a `batch`. */
const isStep = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)

/** The end of an error for an unknown action: the correct call, when it is known. */
function actionHint(action: string): string {
  return MOUSE_OPS.has(action) ? `. Use the action \`mouse\` with \`op\` \`${action}\`.` : ""
}

/**
 * Validate the raw tool input. The tool takes `action` plus action-specific
 * params; we forward everything except `action` as the daemon body.
 *
 * @param input - The raw tool input.
 * @param paths - The agent cwd and home, to make `outputDir` absolute.
 * @param settleLimit - For a `path`: the most planned seconds with its small steps.
 */
export function validateToolInput(
  input: unknown,
  paths: PathContext = {},
  settleLimit?: number,
): ValidationResult {
  if (!input || typeof input !== "object") return { ok: false, error: "input must be an object" }
  const o = withMouseClick(input as Record<string, unknown>)
  const action = o.action
  if (typeof action !== "string") return { ok: false, error: "missing required 'action'" }
  if (!isRoute(action))
    return { ok: false, error: `unknown action '${action}'${actionHint(action)}` }

  // Build the body from the remaining keys.
  const body: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) {
    if (k === "action") continue
    if (BLOCKED_KEYS.has(k)) return { ok: false, error: `${action}: the key '${k}' is not allowed` }
    // The plugin itself adds the session id to the requests of a batch.
    if (k === "inputSession")
      return { ok: false, error: `${action}: inputSession is not supported. Remove it.` }
    if (v !== undefined && v !== null) body[k] = v
  }

  // A pid goes to `pid_t(p)` in the daemon for each action that reads it.
  if (body.pid !== undefined && !INT_IN(body.pid, 1, MAX_PID))
    return { ok: false, error: `${action}: ${PID_ERROR}` }
  if (body.windowId !== undefined && !INT_IN(body.windowId, 1, MAX_UINT32))
    return {
      ok: false,
      error: `${action}: windowId must be an integer from 1 to ${MAX_UINT32}. ${TARGETS_HINT}`,
    }
  // The daemon reads a bad bundleId as no target, and the front app gets the input.
  if (body.bundleId !== undefined && !STR(body.bundleId))
    return { ok: false, error: `${action}: bundleId must be a non-empty string.` }
  if (body.el !== undefined && !STR(body.el))
    return { ok: false, error: `${action}: 'el' must be a non-empty string` }
  // Only a snapshot reads these fields. An error is better than no effect.
  const snapshotOnly = snapshotOnlyField(action, body)
  if (snapshotOnly !== undefined)
    return {
      ok: false,
      error: `${action}: ${snapshotOnly} is only for snapshot. Remove it.`,
    }
  const pathOnly =
    action === "mouse" && body.op === "path"
      ? undefined
      : PATH_ONLY_FIELDS.find((k) => body[k] !== undefined)
  if (pathOnly !== undefined)
    return {
      ok: false,
      error: `${action}: ${pathOnly} is only for mouse with op path. Remove it.`,
    }
  if (action !== "batch") {
    for (const [field, min, max] of FIELD_BOUNDS) {
      if (body[field] !== undefined && !INT_IN(body[field], min, max))
        return {
          ok: false,
          error: `${action}: ${field} must be an integer from ${min} to ${max}.`,
        }
    }
  }

  // Per-action required-field checks.
  switch (action) {
    case "snapshot": {
      const error = snapshotError(body)
      if (error) return { ok: false, error }
      // The default of the daemon is `json`, for an old plugin.
      body.format ??= SNAPSHOT_FORMATS[0]
      break
    }
    case "open": {
      const error = openError(body)
      if (error) return { ok: false, error }
      break
    }
    case "find":
    case "targets":
      // The helper cuts a large limit to its own maximum.
      if (body.limit !== undefined && !INT_IN(body.limit, 1, Number.MAX_SAFE_INTEGER))
        return { ok: false, error: `${action}: limit must be an integer, 1 or more.` }
      break
    case "elementAtPoint":
      if (!NUM(body.x) || !NUM(body.y))
        return { ok: false, error: "elementAtPoint requires numeric x and y" }
      break
    case "describe":
    case "getValue":
      if (!STR(body.el)) return { ok: false, error: `${action} requires 'el' (element handle)` }
      break
    case "setValue":
      if (!STR(body.el)) return { ok: false, error: "setValue requires 'el'" }
      if (body.value === undefined) return { ok: false, error: "setValue requires 'value'" }
      break
    case "perform":
      if (!STR(body.el)) return { ok: false, error: "perform requires 'el'" }
      if (!STR(body.axAction))
        return { ok: false, error: "perform requires 'axAction' (e.g. AXPress)" }
      break
    case "type":
      if (typeof body.text !== "string") return { ok: false, error: "type requires 'text'" }
      if (body.text.length > MAX_TEXT_CHARS && Array.from(body.text).length > MAX_TEXT_CHARS)
        return {
          ok: false,
          error: `type: text must have 0 to ${MAX_TEXT_CHARS} characters. Send it in parts.`,
        }
      break
    case "key":
    case "keypress":
      if (!STR(body.combo) && !STR(body.key))
        return { ok: false, error: "key requires 'combo' (e.g. cmd+c) or 'key' (e.g. return)" }
      if (STR(body.combo)) {
        const error = comboError(body.combo)
        if (error) return { ok: false, error: `${action}: ${error}` }
      }
      if (body.modifiers !== undefined) {
        if (!Array.isArray(body.modifiers))
          return { ok: false, error: `${action}: modifiers must be an array of modifier names.` }
        for (const mod of body.modifiers) {
          if (typeof mod !== "string" || !KNOWN_MODIFIERS.has(mod.toLowerCase()))
            return {
              ok: false,
              error: `${action}: unrecognized modifier '${String(mod)}'. ${MODIFIER_HINT}`,
            }
        }
      }
      break
    case "mouse": {
      body.op ??= "move"
      const op = body.op
      if (typeof op !== "string") return { ok: false, error: "mouse 'op' must be a string" }
      const needsXY = [
        "move",
        "click",
        "leftclick",
        "doubleclick",
        "rightclick",
        "middleclick",
        "down",
        "up",
        "drag",
      ]
      if (needsXY.includes(op)) {
        if (!NUM(body.x) || !NUM(body.y))
          return {
            ok: false,
            error: `mouse ${op} requires numeric x and y${STR(body.el) ? ". For an `el`, use `perform` with `axAction` `AXPress`." : ""}`,
          }
      }
      if (op === "drag" && (!NUM(body.toX) || !NUM(body.toY)))
        return { ok: false, error: "mouse drag requires numeric toX and toY" }
      if (op === "path") {
        const path = preparePath(body, settleLimit)
        if (!path.ok) return path
        // The helper gets only screen points.
        for (const field of PATH_ONLY_FIELDS) delete body[field]
        body.strokes = path.strokes
        // The helper gives these points more time than the other ones.
        delete body.given
        if (path.given) body.given = path.given
      }
      break
    }
    case "screenshot": {
      const error = screenshotError(body)
      if (error) return { ok: false, error }
      body.maxSize ??= DEFAULT_MAX_SIZE
      if (typeof body.outputDir === "string") {
        const out = resolveOutputDir(body.outputDir, paths)
        if (!out.ok) return out
        body.outputDir = out.dir
      }
      break
    }
    case "wait": {
      const cond = body.for
      if (typeof cond !== "string" || !(WAIT_CONDITIONS as readonly string[]).includes(cond))
        return {
          ok: false,
          error: `wait requires 'for': ${WAIT_CONDITIONS.join(", ")}.`,
        }
      if (
        body.timeoutMs !== undefined &&
        !INT_IN(body.timeoutMs, MIN_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS)
      )
        return {
          ok: false,
          error: `wait: timeoutMs must be an integer from ${MIN_WAIT_TIMEOUT_MS} to ${MAX_WAIT_TIMEOUT_MS}.`,
        }
      if (body.pollMs !== undefined && !INT_IN(body.pollMs, MIN_WAIT_POLL_MS, MAX_WAIT_POLL_MS))
        return {
          ok: false,
          error: `wait: pollMs must be an integer from ${MIN_WAIT_POLL_MS} to ${MAX_WAIT_POLL_MS}.`,
        }
      if (
        (cond === "element" || cond === "gone") &&
        !STR(body.role) &&
        !STR(body.title) &&
        !STR(body.identifier) &&
        !STR(body.valueContains)
      )
        return {
          ok: false,
          error: `wait ${cond} requires at least one filter: role, title, identifier or valueContains.`,
        }
      // Each `windows` answer gives new handles, so an `el` never matches.
      if (cond === "title" && body.el !== undefined)
        return {
          ok: false,
          error: `wait title does not accept 'el'. Use windowId. ${TARGETS_HINT}`,
        }
      // `focused` reads the one element with the keyboard input of the Mac.
      if (cond === "focused") {
        const bad = ["bundleId", "windowId", "el"].find((k) => body[k] !== undefined)
        if (bad !== undefined)
          return {
            ok: false,
            error: `wait focused does not accept '${bad}'. Use pid, role, title, identifier or valueContains.`,
          }
      }
      break
    }
    case "batch": {
      const rawSeq = Array.isArray(body.sequence)
        ? body.sequence.map((s) => (isStep(s) ? withMouseClick(s) : s))
        : null
      if (!rawSeq || rawSeq.length === 0)
        return { ok: false, error: "batch requires a non-empty 'sequence' array of steps." }
      if (rawSeq.length > MAX_BATCH_STEPS)
        return {
          ok: false,
          error: `batch has ${rawSeq.length} steps, and the maximum is ${MAX_BATCH_STEPS}. No step ran. Send the first ${MAX_BATCH_STEPS} steps, then the others in a new \`batch\`. For a drawing, put all the lines in one \`path\`.`,
        }
      if (body.stopOnError !== undefined && typeof body.stopOnError !== "boolean")
        return { ok: false, error: "batch: stopOnError must be a boolean." }
      body.sequence = rawSeq
      for (let i = 0; i < rawSeq.length; i++) {
        const step = rawSeq[i]
        if (!step || typeof step !== "object" || Array.isArray(step))
          return { ok: false, error: `batch step ${i} must be an object.` }
        const stepAction = (step as Record<string, unknown>).action
        if (typeof stepAction !== "string")
          return { ok: false, error: `batch step ${i} is missing 'action'.` }
        if (stepAction === "batch")
          return { ok: false, error: `batch step ${i} cannot nest 'batch'.` }
        if (!isRoute(stepAction))
          return {
            ok: false,
            error: `batch step ${i} has unknown action '${stepAction}'${actionHint(stepAction) || "."}`,
          }
        const keyError = stepKeyError(step as Record<string, unknown>)
        if (keyError) return { ok: false, error: `batch step ${i} ${keyError}` }
      }
      break
    }
    default:
      break
  }

  return { ok: true, route: action, body }
}
