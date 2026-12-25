/**
 * The tool policy for speech. It is an ALLOW list: an unknown tool, action or
 * mouse operation is refused, also in a `batch`.
 *
 * The plugin does not know the label of a button, so each click waits. `Glob`
 * and `Grep` can reach key files below any folder, so they wait too.
 *
 * @module lib/policy
 */

import type { VoiceState } from "./hold.ts"

/** The part of the state that the policy reads. */
export type ToolContext = Pick<VoiceState, "held" | "hearing" | "origin">

/** `hold`: a voice stop is active. `voice`: a spoken request. `listening`: the microphone is on. */
export type ToolRefusal = "hold" | "voice" | "listening"

/** The answer for one tool call. */
export type ToolVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ToolRefusal }

/** The names of a text, with white space between them. */
function names(text: string): string[] {
  return text.trim().split(/\s+/)
}

/**
 * The folders and files that `Read` refuses, as patterns of full names in lower
 * case. `tokenizer.ts` is permitted.
 */
const KEY_NAMES = names(String.raw`
  \.ssh \.gnupg \.aws \.kube \.netrc \.pgpass \.npmrc \.pypirc \.mtplx \.minimal-agent \.env.*
  \.config/(gh|op) \.docker/config\.json \.codex/auth\.json keychains login\s+data.* chat\.db.*
  id_.* .*\.(pem|key|p12|pfx) .*_history \.z?hist.*
  .*(api[-_]?key|token(?!i[sz])|credential|secret|password).*`)
const KEY_PLACE = new RegExp(`/(${KEY_NAMES.join("|")})/`, "s")

/** The `Computer` actions that only read. They also run in a hold. */
export const COMPUTER_READS: readonly string[] = names(`
  ping perms apps windows snapshot find elementAtPoint focused describe getValue screenshot
  targets wait`)

/** The `Computer` actions that run after a spoken request. */
export const COMPUTER_ALLOWED: readonly string[] = [
  ...COMPUTER_READS,
  "open", // From helper version 14. Only with OPEN_FIELDS.
  "activate",
  "mouse", // Only the operations of MOUSE_ALLOWED.
  "batch", // Only when each step is permitted.
]

/** The `mouse` operations that run after a spoken request. */
export const MOUSE_ALLOWED: readonly string[] = ["move", "scroll"]

/** The fields of a permitted call. All others are refused, for example `outputDir` and `pane`. */
export const COMPUTER_FIELDS: readonly string[] = names(`
  action pid bundleId windowId el ref maxDepth maxNodes visibleOnly flatten includeMenuBar boxes
  format role title identifier valueContains limit op x y dx dy mode w h display displayId maxSize
  cursor for timeoutMs pollMs sequence stopOnError`)

/** An address can carry data out of the Mac, so `open` takes no `url`. */
const OPEN_FIELDS: readonly string[] = ["action", "bundleId", "timeoutMs"]

/** True for a plain object. */
function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** True when the call has only permitted fields. An empty field and `prompt: false` have no effect. */
function fieldsPermitted(call: Readonly<Record<string, unknown>>): boolean {
  const permitted = call.action === "open" ? OPEN_FIELDS : COMPUTER_FIELDS
  return Object.entries(call).every(
    ([key, value]) =>
      permitted.includes(key) || (value ?? null) === null || (key === "prompt" && value === false),
  )
}

/**
 * True when `Read` may open the file. The path must be absolute, with no `..`,
 * because this module cannot resolve it.
 */
function readPermitted(input: unknown): boolean {
  if (!isRecord(input) || typeof input.file_path !== "string") return false
  const path = input.file_path.normalize("NFKC").toLowerCase()
  const parts = path.split("/").filter((part) => part !== "" && part !== ".")
  return path.startsWith("/") && !parts.includes("..") && !KEY_PLACE.test(`/${parts.join("/")}/`)
}

/** True when one `Computer` call, or one step of a `batch`, is permitted. */
function computerPermitted(call: unknown, onlyReads: boolean, inBatch = false): boolean {
  if (!isRecord(call) || typeof call.action !== "string" || !fieldsPermitted(call)) return false
  if (call.action === "batch") {
    const steps = call.sequence
    if (inBatch || !Array.isArray(steps) || steps.length === 0) return false
    return steps.every((item) => computerPermitted(item, onlyReads, true))
  }
  if (!(onlyReads ? COMPUTER_READS : COMPUTER_ALLOWED).includes(call.action)) return false
  if (call.action === "mouse") {
    // The tool uses `move` when the call has no operation.
    const op = call.op ?? "move"
    return typeof op === "string" && MOUSE_ALLOWED.includes(op)
  }
  if (call.action !== "open") return true
  const { bundleId, timeoutMs } = call
  const isApp = typeof bundleId === "string" && /^[\w.-]+$/.test(bundleId)
  return isApp && typeof (timeoutMs ?? 0) === "number"
}

/**
 * Decide if a tool call may run now.
 *
 * @param tool - The wire name of the tool.
 * @param input - The input of the call.
 * @param context - The state of the voice session.
 */
export function checkTool(tool: string, input: unknown, context: ToolContext): ToolVerdict {
  if (context.held || context.origin === "voice") {
    const permitted =
      tool === "Computer"
        ? computerPermitted(input, context.held)
        : tool === "Read" && readPermitted(input)
    return permitted ? { ok: true } : { ok: false, reason: context.held ? "hold" : "voice" }
  }
  // The microphone can hear the agent, so it does not speak.
  if (context.hearing && tool === "Speak") return { ok: false, reason: "listening" }
  return { ok: true }
}
