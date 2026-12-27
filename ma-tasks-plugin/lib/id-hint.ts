/**
 * Pure helpers for the `tool-input-hint` text of the `Task` tool: the escaped
 * form of a rejected id, the one close board id, and the hint body. No store
 * and no codec here: the handler gives the board rows and renders the tag.
 *
 * Rule: the body never holds a raw `Cf` or `Cc` character or a raw sideband
 * tag start (`<` or a look-alike), also with no codec. The rejected value
 * shows each code point outside `[0-9A-Za-z#]` as `U+XXXX`.
 *
 * @module lib/id-hint
 */

import callMd from "../prompts/id-hint-call.tmpl.md" with { type: "text" }
import candidateMd from "../prompts/id-hint-candidate.tmpl.md" with { type: "text" }
import notFoundMd from "../prompts/id-not-found.tmpl.md" with { type: "text" }
import rejectedMd from "../prompts/id-repaired-rejected.tmpl.md" with { type: "text" }

/** The most board ids that one hint lists. */
export const MAX_HINT_IDS = 12

/** The most code points of a rejected value that the hint shows. */
const MAX_VALUE_CODE_POINTS = 64

/** The most characters of a title in the id list. */
const MAX_TITLE_CHARS = 60

/** One code point that a hint shows as it is. All others show as `U+XXXX`. */
const PLAIN_RE = /^[0-9A-Za-z#]$/

/** `Cf`, `Cc` and line breaks inside a title: shown as `U+XXXX`. */
const TITLE_NOISE_RE = /[\p{Cf}\p{Cc}\u2028\u2029]/gu

/**
 * The start of a possible sideband tag: `<`, each `<` look-alike, and `&`
 * before `lt;` or `#` (an entity of `<`). A title or a call shows each as an
 * escape, so the body is safe also with no codec to neutralize it.
 */
const SIGIL_OPEN_RE = /[<\uFF1C\uFE64\u2039\u2329\u3008\u276E\u02C2]|&(?=lt;|#)/giu

/** Each character that a title shows as `U+XXXX`, and that a call shows as `\uXXXX`. */
const UNSAFE_RE = new RegExp(`${TITLE_NOISE_RE.source}|${SIGIL_OPEN_RE.source}`, "giu")

/** `c` as `U+XXXX` (at least 4 hex digits, upper case). */
function codePoint(c: string): string {
  return `U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`
}

/**
 * The escaped form of `value`: runs of `[0-9A-Za-z#]` in double quotes, each
 * other code point as `U+XXXX`, parts joined by ` + `. For example
 * `"1a" + U+0027 U+0020`. A long value ends with `+ ... (N more)`.
 */
export function escapeCodePoints(value: string | number): string {
  const chars = Array.from(String(value))
  if (chars.length === 0) return '""'
  const parts: string[] = []
  let plain = ""
  let codes: string[] = []
  const flush = (): void => {
    if (plain !== "") parts.push(`"${plain}"`)
    if (codes.length > 0) parts.push(codes.join(" "))
    plain = ""
    codes = []
  }
  for (const c of chars.slice(0, MAX_VALUE_CODE_POINTS)) {
    if (PLAIN_RE.test(c)) {
      if (codes.length > 0) flush()
      plain += c
    } else {
      if (plain !== "") flush()
      codes.push(codePoint(c))
    }
  }
  flush()
  const extra = chars.length - MAX_VALUE_CODE_POINTS
  if (extra > 0) parts.push(`... (${extra} more)`)
  return parts.join(" + ")
}

/** `ref` with only `[0-9a-z]`, lower case, and no leading `#`. */
function normalize(ref: string | number): string {
  return String(ref)
    .toLowerCase()
    .replace(/[^0-9a-z]/g, "")
}

/**
 * The one board id that `ref` names after the harness removes each character
 * outside `[0-9a-z]` and folds case, else `null`.
 */
export function closestId(ref: string | number, ids: readonly string[]): string | null {
  const want = normalize(ref)
  if (want === "") return null
  const hits = ids.filter((id) => normalize(id) === want)
  return hits.length === 1 ? (hits[0] ?? null) : null
}

/** Suggest a child only when extra hex digits make its id look like a legacy root. */
export function paddedChildId(ref: string | number, ids: readonly string[]): string | null {
  if (typeof ref !== "string" || !/^[0-9a-f]{6}$/.test(ref)) return null
  const hits = ids.filter((id) => /^[1-9]\d*[a-z]$/.test(id) && ref.startsWith(id))
  return hits.length === 1 && !ids.includes(ref) ? (hits[0] ?? null) : null
}

/** One board row for the id list. */
export interface HintRow {
  id: string
  title: string
}

/** Facts for one hint body. */
export interface HintFacts {
  /** The input field: `id` or `order`. */
  field: string
  /** The rejected value as the model sent it. */
  value: string | number | readonly (string | number)[]
  /** Why the tool rejected it. */
  reason: "not-found" | "repaired-rejected"
  /** The input action, for example `remove`. */
  action: string
  /** The board rows, in board order. */
  rows: readonly HintRow[]
  /** A possible child ID. Check the title before using it. */
  candidate?: string | null
  /** The exact corrected call, or `null` when no candidate is close. */
  call: Record<string, unknown> | null
}

/** `%%name%%` and `%%name?%%` placeholders. An optional one with no value gives nothing. */
function fill(template: string, vars: Record<string, string>): string {
  const out = template.replace(/%%([a-z]+)(\?)?%%/g, (_m, name: string, opt?: string) => {
    const v = vars[name]
    if (v === undefined || (opt !== undefined && v === "")) {
      if (opt !== undefined) return ""
      throw new Error(`id hint template is missing variable ${name}`)
    }
    return v
  })
  return out.replace(/\n+$/, "").trim()
}

/** A title on one line, with no raw `Cf` or `Cc` character and no raw tag start. */
function safeTitle(title: string): string {
  const one = title.replace(UNSAFE_RE, codePoint).replace(/\s+/g, " ").trim()
  const chars = Array.from(one)
  return chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 3).join("")}...` : one
}

/**
 * `v` as one-line JSON with each `Cf`, `Cc`, line separator or tag start as
 * `\uXXXX` escapes. The JSON value does not change.
 */
export function safeJson(v: unknown): string {
  const unit = (u: number): string => `\\u${u.toString(16).padStart(4, "0")}`
  return JSON.stringify(v).replace(UNSAFE_RE, (c) =>
    Array.from({ length: c.length }, (_, i) => unit(c.charCodeAt(i))).join(""),
  )
}

/** The escaped form of one value or of each entry of an array value. */
function escapeValue(value: HintFacts["value"]): string {
  if (Array.isArray(value)) return `[${value.map((v) => escapeCodePoints(v)).join(", ")}]`
  return escapeCodePoints(value as string | number)
}

/** The hint body: the escaped value, up to 12 board ids with titles, and the corrected call. */
export function hintBody(f: HintFacts): string {
  const shown = f.rows.slice(0, MAX_HINT_IDS)
  const width = shown.reduce((w, r) => Math.max(w, r.id.length), 0)
  const ids =
    shown.length === 0
      ? "(the task board is empty)"
      : shown.map((r) => `${r.id.padEnd(width)}  ${safeTitle(r.title)}`).join("\n")
  const row = f.candidate ? f.rows.find((r) => r.id === f.candidate) : undefined
  const call = row
    ? fill(candidateMd, {
        title: safeTitle(row.title),
        call: safeJson({ action: f.action, id: row.id }),
      })
    : f.call === null
      ? ""
      : fill(callMd, { call: safeJson(f.call) })
  return fill(f.reason === "not-found" ? notFoundMd : rejectedMd, {
    field: `\`${f.field}\``,
    value: escapeValue(f.value),
    action: f.action,
    shown: String(shown.length),
    total: String(f.rows.length),
    ids,
    call,
  })
}
