/**
 * Clean the end of a raw job log into safe, one-line text for the live panel.
 *
 * The runner writes the raw combined output of the job, with all its escape
 * sequences (`bin/runner.ts`). The live panel shows that text all the time,
 * so this module must remove every sequence that a terminal can act on (CSI,
 * OSC 8 links, OSC 52 clipboard writes, DCS, lone ESC, C0 and C1 controls,
 * bidi format chars). It also masks text that looks like a secret.
 *
 * Pure functions only. No IO.
 *
 * @module lib/tail-clean
 */

/** The text that replaces a masked secret. */
export const MASK = "••••"

/** The UTF-8 decoder. Not fatal: a bad byte becomes U+FFFD, it does not throw. */
const DECODER = new TextDecoder("utf-8", { fatal: false })

/**
 * Decode a byte window of a log as UTF-8. When the window does not start at
 * the start of the file (`partial`), the leading UTF-8 continuation bytes
 * (a cut character) are dropped first. Pure.
 */
export function decodeTail(bytes: Uint8Array, partial: boolean): string {
  let start = 0
  if (partial) {
    // A continuation byte is 10xxxxxx. A character has at most 3 of them.
    while (start < bytes.length && start < 3 && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++
  }
  return DECODER.decode(bytes.subarray(start))
}

// Each pattern below removes one class of escape sequence. The order matters:
// the string sequences (OSC, DCS and the like) go first, because their body
// can hold text that looks like a CSI.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const OSC_RE = /\x1b\][\s\S]*?(?:\x07|\x9c|\x1b\\|$)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const STRING_SEQ_RE = /\x1b[PX^_][\s\S]*?(?:\x9c|\x1b\\|$)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]?/g
// SS2 and SS3 (7-bit `ESC N`, `ESC O` and 8-bit): they act on the next char,
// so that char goes too (`ESC O A` is an arrow key).
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const SS_RE = /(?:\x1b[NO]|[\x8e\x8f])[\s\S]?/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const OTHER_ESC_RE = /\x1b[ -/]*[0-~]?/g
// 8-bit (C1) OSC, DCS, SOS, PM and APC strings, and the 8-bit CSI.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const C1_STRING_RE = /[\x90\x98\x9d-\x9f][\s\S]*?(?:\x07|\x9c|\x1b\\|$)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const C1_CSI_RE = /\x9b[0-?]*[ -/]*[@-~]?/g
// C0 controls (no tab), DEL, C1 controls (8-bit CSI, OSC and the like).
// biome-ignore lint/suspicious/noControlCharactersInRegex: the module removes control chars
const CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g
// Unicode format chars: bidi overrides, zero-width chars, BOM.
const FORMAT_RE = /\p{Cf}/gu

/** Remove every escape sequence, control char and format char of one line. Pure. */
export function stripControls(text: string): string {
  return text
    .replace(OSC_RE, "")
    .replace(STRING_SEQ_RE, "")
    .replace(CSI_RE, "")
    .replace(SS_RE, "")
    .replace(OTHER_ESC_RE, "")
    .replace(C1_STRING_RE, "")
    .replace(C1_CSI_RE, "")
    .replace(/\t/g, " ")
    .replace(CONTROL_RE, "")
    .replace(FORMAT_RE, "")
}

/**
 * The visible text of one raw log line. A `\r` moves the cursor back to the
 * start of the line, so a terminal shows only the text after the last `\r`
 * (a progress bar). An empty last segment keeps the segment before it.
 */
function lastSegment(line: string): string {
  const segs = line.split("\r")
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i] ?? ""
    if (stripControls(seg).trim().length > 0) return seg
  }
  return ""
}

/** Clean one raw line: last `\r` segment, no controls, one space between words. Pure. */
export function cleanLine(line: string): string {
  return stripControls(lastSegment(line)).replace(/\s+/g, " ").trim()
}

/**
 * The clean, non-empty lines of a decoded log tail, oldest first. When the
 * tail does not start at the start of the file (`partial`), the first line
 * can be cut, so it is dropped (but only when a later line exists). Pure.
 */
export function cleanLines(text: string, partial: boolean): string[] {
  const raw = text.split("\n")
  if (partial && raw.length > 1) raw.shift()
  const out: string[] = []
  for (const line of raw) {
    const clean = cleanLine(line)
    if (clean.length > 0) out.push(clean)
  }
  return out
}

/** One secret pattern and its replacement. */
interface MaskRule {
  readonly re: RegExp
  readonly to: string | ((match: string, ...groups: string[]) => string)
}

/**
 * Base64 or base64url text, 32 chars or more, with the padding. The class
 * has no `/`, so a long path does not become one blob.
 */
const BLOB_RE = /[A-Za-z0-9+_-]{32,}={0,2}/g

/** The class of one char: 0 digit, 1 lower case, 2 upper case, 3 other. */
function charClass(c: string): number {
  if (c >= "0" && c <= "9") return 0
  if (c >= "a" && c <= "z") return 1
  if (c >= "A" && c <= "Z") return 2
  return 3
}

/**
 * True when a long word looks like random key text, not a path or a name.
 * Random text has digits and both cases, it changes its char class often,
 * and it has almost no long runs of lower-case letters (words).
 */
function looksRandom(word: string): boolean {
  if (!/[0-9]/.test(word) || !/[a-z]/.test(word) || !/[A-Z]/.test(word)) return false
  if ((word.match(/[a-z]{6,}/g) ?? []).length >= 2) return false
  let changes = 0
  for (let i = 1; i < word.length; i++) {
    if (charClass(word[i] ?? "") !== charClass(word[i - 1] ?? "")) changes++
  }
  return changes / word.length >= 0.3
}

/**
 * The name of a secret key, as a whole word: `token`, `GITHUB_TOKEN`,
 * `api_key`, `x-api-key`. Each part before the name ends with `_` or `-`.
 * The plain word `key` alone is not a secret name (`cache key=x`). The
 * look-behind (not `\b`) and the bound on the parts keep the match linear.
 */
const KEY_NAME =
  "(?<![A-Za-z0-9_-])(?:(?:[A-Za-z0-9]+[_-]){0,6}(?:token|secret|password|passwd|pwd|sig|apikey)|(?:[A-Za-z0-9]+[_-]){1,6}key)(?![A-Za-z0-9])"

/** The names that make a hex blob after them a secret. */
const HEX_KEY_NAME = "(?<![A-Za-z0-9])(?:token|secret|key|password|passwd|auth)(?![A-Za-z0-9])"

const MASK_RULES: readonly MaskRule[] = [
  // A full JWT (header, payload and signature), as one secret.
  { re: /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/g, to: MASK },
  // `Authorization: Bearer x` and `Basic x`: always mask the token.
  { re: /\b(Authorization:\s*(?:Bearer|Basic)\s+)[^\s'"]+/gi, to: `$1${MASK}` },
  // `Bearer x`, `Basic x` with no header name. The token must have a digit,
  // a symbol or a lower-upper case change, so prose ("Basic usage", "Bearer
  // Token") stays.
  {
    re: /\b([Bb]earer|[Bb]asic)\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[a-z][A-Z]))[A-Za-z0-9._~+/=-]{6,}/g,
    to: `$1 ${MASK}`,
  },
  // `Authorization: x` with a different scheme word or no scheme word.
  { re: /\b(Authorization:\s*)(?![Bb]earer\b|[Bb]asic\b)[^\s'"]+/gi, to: `$1${MASK}` },
  // `user:pass@host` in a URL. The password can hold `@`: it goes to the
  // last `@` before the host.
  { re: /(:\/\/[^\s:/@]+:)[^\s/]*@/g, to: `$1${MASK}@` },
  // `--password x`, `--token x`, `--secret x`, `--api-key x` (also with `=`).
  {
    re: /(--(?:password|passwd|token|secret|api[-_]?key)(?:\s*=\s*|\s+))(["']?)[^\s"']+/gi,
    to: `$1$2${MASK}`,
  },
  // `api_key=x`, `GITHUB_TOKEN=x`, `password='x'`, `sig=x`, `PASSWORD: x`,
  // `x-api-key: x`.
  {
    re: new RegExp(`(${KEY_NAME})(\\s*[=:]\\s*["']?)[^\\s"'&,;]+`, "gi"),
    to: `$1$2${MASK}`,
  },
  // The same names as JSON keys: `"api_key": "x"`.
  { re: new RegExp(`("${KEY_NAME}"\\s*:\\s*")[^"]+`, "gi"), to: `$1${MASK}` },
  // AWS access key ids.
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, to: MASK },
  // GitHub tokens.
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, to: MASK },
  // OpenAI, Anthropic and similar `sk-...` keys.
  { re: /\bsk-[A-Za-z0-9_-]{16,}/g, to: MASK },
  // npm, GitLab, Hugging Face and Slack tokens.
  { re: /\bnpm_[A-Za-z0-9]{36}\b/g, to: MASK },
  { re: /\bglpat-[\w-]{20,}/g, to: MASK },
  { re: /\bhf_[A-Za-z0-9]{30,}/g, to: MASK },
  { re: /\bxox[abposr]-[\w-]{10,}/g, to: MASK },
  // A hex blob after a secret name (`auth: <hex>`). A git SHA or a sha256
  // digest with no such name stays visible.
  {
    re: new RegExp(
      `(${HEX_KEY_NAME}[^\\w\\s]{0,3}\\s{0,3})[0-9a-fA-F]{32,64}(?![0-9A-Za-z])`,
      "gi",
    ),
    to: `$1${MASK}`,
  },
  // A hex blob longer than a sha256 digest (65 chars or more).
  { re: /\b[0-9a-fA-F]{65,}\b/g, to: MASK },
  // Long base64 blobs: only when the text looks random.
  { re: BLOB_RE, to: (m: string) => (looksRandom(m) ? MASK : m) },
]

/** Replace text that looks like a secret with {@link MASK}. Pure. */
export function maskSecrets(text: string): string {
  let out = text
  for (const rule of MASK_RULES) {
    out =
      typeof rule.to === "string" ? out.replace(rule.re, rule.to) : out.replace(rule.re, rule.to)
  }
  return out
}

/** Bar chars that show a filled part. */
const FILL = "█▉▊▋▌▍▎▏▓▒━═#="
/** Bar chars that show an empty part. */
const EMPTY = "░─ .\\-"
/** Block glyphs: a run of them is a bar also when it is short. */
const BLOCK_RE = /[█▉▊▋▌▍▎▏▓▒░━]/
const FILL_RE = new RegExp(`[${FILL}>]`)
/** A percent that is not a part of a longer number. Group: the value. */
const PCT = "(?<![\\d.])(\\d{1,3}(?:\\.\\d+)?)\\s?%"
/**
 * A bar: a body in `[...]` or `|...|`, or a bare run of fill chars. Groups:
 * the bracket body, then the bare run.
 */
const BAR = `(?:\\[([${FILL}>${EMPTY}]*)\\]|\\|([${FILL}>${EMPTY}]*)\\||(?<![\\w#=>])([${FILL}>░]+))`
/** A bar and then its percent: `[## ] 10%`, `###### 60%`. */
const BAR_PCT_RE = new RegExp(`${BAR}\\s*${PCT}`, "g")
/** A percent and then its bar: `51%[=> ]` (wget), `50%|█ |` (tqdm). */
const PCT_BAR_RE = new RegExp(`${PCT}\\s*${BAR}`, "g")

/** The width in cells of the bar that {@link formatProgress} draws. */
export const BAR_CELLS = 10

/** One bar and its percent in a line. */
interface BarMatch {
  readonly start: number
  readonly end: number
  readonly pct: number
}

/**
 * True when a bar text is a real bar for the percent `pct`.
 *
 * - A body in `[...]` or `|...|` is a bar when it has a fill char (any fill
 *   level, also `[## ]` and `[> ]`), or when it is empty at 0%.
 * - A bare run is a bar when it has a block glyph (`█▓░`), or when it is 4
 *   chars or more (`######`, `====>`). Thus `### 60%` (a Markdown heading)
 *   and `== 5%` stay text.
 */
function isBar(body: string | undefined, bare: string | undefined, pct: number): boolean {
  if (body !== undefined) return FILL_RE.test(body) || pct === 0
  if (bare === undefined) return false
  if (BLOCK_RE.test(bare)) return true
  return bare.length >= 4 && FILL_RE.test(bare.replace(/>/g, ""))
}

/**
 * The first bar with its percent in `line`, or undefined. The bar and the
 * percent must be next to each other (only spaces between), so a line like
 * `CPU 45%` or `Downloaded 10% of files` has no bar.
 */
function findBar(line: string): BarMatch | undefined {
  const found: BarMatch[] = []
  for (const m of line.matchAll(BAR_PCT_RE)) {
    const pct = Number(m[4])
    if (isBar(m[1] ?? m[2], m[3], pct)) {
      found.push({ start: m.index, end: m.index + m[0].length, pct })
    }
  }
  for (const m of line.matchAll(PCT_BAR_RE)) {
    const pct = Number(m[1])
    if (isBar(m[2] ?? m[3], m[4], pct)) {
      found.push({ start: m.index, end: m.index + m[0].length, pct })
    }
  }
  return found.sort((x, y) => x.start - y.start)[0]
}

/**
 * Show a progress-bar line in one fixed form: `██████░░░░ 51% · <rest>`. The
 * line must have a bar next to a percent. Else the line comes back with no
 * change. The bar forms: `[#### ] 40%`, `[##> ] 10%`, `[==== ] 50%`,
 * `|█████ | 50%`, `###### 60%`, `█████░░░░░ 50%`, `51%[=====> ]` (wget) and
 * `50%|█████ |` (tqdm), at each fill level from 0% to 100%. Pure.
 */
export function formatProgress(line: string): string {
  const bar = findBar(line)
  if (!bar || !Number.isFinite(bar.pct)) return line
  const pct = Math.min(100, Math.max(0, bar.pct))
  const full = Math.round((pct / 100) * BAR_CELLS)
  const drawn = `${"█".repeat(full)}${"░".repeat(BAR_CELLS - full)} ${Math.round(pct)}%`
  const before = line.slice(0, bar.start).trim()
  const after = line
    .slice(bar.end)
    .replace(/^[\s|:·-]+/, "")
    .trim()
  const head = before.length > 0 ? `${before} ${drawn}` : drawn
  return after.length > 0 ? `${head} · ${after}` : head
}

/** A cleaned tail: the last line and the last line that reads as a failure. */
export interface TailSummary {
  /** The last clean, masked line, or undefined when the tail has no text. */
  readonly last?: string
  /** The last line that matches `fail`, `error`, `✗` or `✘`, masked. */
  readonly failure?: string
}

/** A line that tells of a failure: it has `fail`, `error`, `✗` or `✘`. */
const FAILURE_RE = /fail|error|✗|✘/i
/**
 * A line that is the failure itself, not a count of failures: it starts with
 * a marker (`✗`, `✘`, `(fail)`, `FAIL`, `error`), or it has `error:` or
 * `failed:`. Such a line wins over a summary line like ` 1 fail`.
 */
const STRONG_FAILURE_RE = /^(?:[✗✘×]|\(fail\)|fail(?:ed|ure)?\b|error\b)|\b(?:error|failed):/i

/** The last line that matches `re`, or undefined. */
function lastMatch(lines: readonly string[], re: RegExp): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? ""
    if (re.test(line)) return line
  }
  return undefined
}

/** Summarize a decoded log tail for the panel. Pure. */
export function summarizeTail(text: string, partial: boolean): TailSummary {
  const lines = cleanLines(text, partial)
  const last = lines.at(-1)
  const failure = lastMatch(lines, STRONG_FAILURE_RE) ?? lastMatch(lines, FAILURE_RE)
  return {
    ...(last !== undefined ? { last: maskSecrets(formatProgress(last)) } : {}),
    ...(failure !== undefined ? { failure: maskSecrets(formatProgress(failure)) } : {}),
  }
}
