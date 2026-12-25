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

/** What the host knows about the file of a `Read` call. This module has no I/O. */
export interface ReadTarget {
  /** The permitted folders, absolute. Give a folder that has links in both forms, as typed and resolved. */
  readonly roots: readonly string[]
  /** The path after the host resolved each symlink. Absent when the host cannot resolve it. */
  readonly realPath?: string
}

/** The names of a text, with white space between them. */
function names(text: string): string[] {
  return text.trim().split(/\s+/)
}

/**
 * The folders and files that `Read` refuses also inside a permitted root, as
 * patterns of full names after {@link foldName}. `.*` stays in one name. A
 * `.key` file with the name "slides" is a presentation.
 */
const KEY_NAMES = names(String.raw`
  \.ssh \.gnupg \.aws \.kube [._]netrc \.pgpass \.npmrc \.pypirc \.mtplx \.minimal-agent keychains
  \.git/config \.htpasswd secrets\.py \.dev\.vars(?!\.(example|sample|template)/).* \.my\.cnf \.s3cfg \.boto rclone\.conf
  wp-config\.php config/database\.yml \.mcp\.json rootkey\.csv accesskeys\.csv \.config/(gh|op) \.docker/config\.json auth\.json \.claude\.json.* login\s+data.* chat\.db.*
  logins.*\.json key\d\.db.* cookies(-.*|\.(txt|json|sqlite|binarycookies).*)? fish_variables.* .*_history \.z?hist.*
  .*\.env(rc.*|(?!\.(example|sample|template)/)[^a-z/].*)? .*\.tf(state|vars).*
  id_[^./]*(?=/$) id_(rsa|dsa|ecdsa|ed25519).*
  .*\.(pem|p8|p12|pfx|jks|kdbx|ppk|ovpn|keystore)([.~].*)? (private|secret).*\.asc (?!(.*[-_\s])?slides\.key/).*\.key([.~].*)?`)
const KEY_PLACE = new RegExp(`/(${KEY_NAMES.join("|").replaceAll(".*", "[^/]*")})/`)

/** A file with one of these words in its path holds a secret, but not when it is source code. */
const KEY_WORD =
  /(api|private)[-_\s]?key|service[-_\s]?account|kubeconfig|token(?!i[sz])|credential|secret(?!ar)|password|contraseña|recovery[-_\s]?code/
const SOURCE_FILE = /\.([cm]?[jt]sx?|s?css|html|vue|svelte|swift|py|go|rs|rb|java|kt|c|h|cpp|mm?)$/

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
 * Fold a name with the full case fold after NFKC, so that two names of one file on a
 * macOS disk are equal here. `toLowerCase` alone keeps `\u00DF`, but the disk
 * reads it as `ss`. The upper case has the full form.
 */
function foldName(name: string): string {
  const plain = name.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  return plain.toLowerCase().toUpperCase().toLowerCase()
}

/**
 * An absolute path in NFC, with no empty part and no `.`, or undefined. This
 * module cannot resolve `..`. A path with NUL or another control character is refused.
 */
function cleanPath(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.startsWith("/") || /\p{Cc}/u.test(path)) return undefined
  const parts = path
    .normalize("NFC")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
  return parts.length === 0 || parts.includes("..") ? undefined : `/${parts.join("/")}`
}

/** True when a path is inside a permitted root and is not a key place. */
function pathPermitted(input: unknown, roots: readonly string[]): boolean {
  const path = cleanPath(input)
  if (path === undefined) return false
  const inRoot = roots.map(cleanPath).some((root) => root && path.startsWith(`${root}/`))
  const name = foldName(path)
  const secret = KEY_PLACE.test(`${name}/`) || (KEY_WORD.test(name) && !SOURCE_FILE.test(name))
  return inRoot && !secret
}

/** True when `Read` may open the file. The path as typed and the real path must pass. */
function readPermitted(input: unknown, file: ReadTarget | undefined): boolean {
  if (!isRecord(input) || file === undefined) return false
  return [input.file_path, file.realPath].every((path) => pathPermitted(path, file.roots))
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
 * @param file - The roots and the real path of a `Read` call. Without it, `Read` is refused.
 */
export function checkTool(
  tool: string,
  input: unknown,
  context: ToolContext,
  file?: ReadTarget,
): ToolVerdict {
  if (context.held || context.origin === "voice") {
    const permitted =
      tool === "Computer"
        ? computerPermitted(input, context.held)
        : tool === "Read" && readPermitted(input, file)
    return permitted ? { ok: true } : { ok: false, reason: context.held ? "hold" : "voice" }
  }
  // The microphone can hear the agent, so it does not speak.
  if (context.hearing && tool === "Speak") return { ok: false, reason: "listening" }
  return { ok: true }
}
