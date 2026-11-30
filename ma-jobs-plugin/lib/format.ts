/**
 * Small text helpers of the job tools: durations, one-line titles and cuts
 * on a byte budget. Pure. No IO.
 *
 * @module lib/format
 */

/** The UTF-8 byte length of a string. */
export function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8")
}

/**
 * A duration for a person: `4s`, `1m12s`, `3h05m`. Under one second, and a
 * negative value, give `0s`.
 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m${String(total % 60).padStart(2, "0")}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 100) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`
  return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`
}

/**
 * Make a title one line: control characters go, white space folds to one
 * space, and a long text is cut with `...`. Cuts on code points.
 */
export function oneLine(s: string, maxChars: number): string {
  const flat = s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const chars = Array.from(flat)
  if (chars.length <= maxChars) return flat
  return `${chars.slice(0, Math.max(0, maxChars - 3)).join("")}...`
}

/** The first `n` bytes of a string. A cut character becomes U+FFFD. */
export function headBytes(s: string, n: number): string {
  const buf = Buffer.from(s, "utf8")
  if (buf.length <= n) return s
  return new TextDecoder().decode(buf.subarray(0, Math.max(0, n)))
}

/** The last `n` bytes of a string. A cut character becomes U+FFFD. */
export function tailBytes(s: string, n: number): string {
  const buf = Buffer.from(s, "utf8")
  if (buf.length <= n) return s
  return new TextDecoder().decode(buf.subarray(buf.length - Math.max(0, n)))
}
