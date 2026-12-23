/**
 * Render a daemon response into the model-facing `content` string and a short
 * ANSI `display` preview. Pure + tested.
 *
 * @module lib/render
 */

import { readFileSync } from "node:fs"

import type { Route } from "./routes.ts"
import { slots } from "./style.ts"
import type { ToolAttachment } from "./types.ts"

export interface SgrTokens {
  readonly dim: string
  readonly weightReset: string
  readonly red: string
  readonly fgReset: string
}

/**
 * The style tokens of this module (S41). They come from the style slots,
 * read at call time, so they are plain until the CLI runs `ui/setup.ts`.
 */
function sgr(): SgrTokens {
  return {
    dim: slots.codes.DIM,
    weightReset: slots.codes.BOLD_CLOSE,
    red: slots.palette.red,
    fgReset: slots.codes.FG_RESET,
  }
}

/** Wrap a string in the ANSI dim attribute. */
export function dim(s: string): string {
  return `${sgr().dim}${s}${sgr().weightReset}`
}
/** Color a string red (ANSI foreground). */
export function red(s: string): string {
  return `${sgr().red}${s}${sgr().fgReset}`
}

/**
 * The target part of a screenshot summary: the mode, then the window id and
 * title, the app, or the display. Empty when the daemon sent no `mode`.
 */
function screenshotTarget(o: Record<string, unknown>): string {
  switch (o.mode) {
    case "window": {
      const title = typeof o.title === "string" && o.title ? ` ${JSON.stringify(o.title)}` : ""
      const covered = o.occluded === true ? " occluded" : ""
      return `window ${o.windowId ?? "?"}${title}${covered}`
    }
    case "app":
      return `app ${o.bundleId ?? o.pid ?? "?"} (${o.windows ?? 0} window(s))`
    case "screen":
    case "area":
      return typeof o.display === "number" ? `${o.mode} display ${o.display}` : o.mode
    default:
      return typeof o.mode === "string" ? o.mode : ""
  }
}

/** One-line summary of a screenshot result: mode, target, size and scale, then the path. */
function summarizeScreenshot(o: Record<string, unknown>): string {
  const target = screenshotTarget(o)
  const lead = target ? `${target} ` : ""
  const scale = typeof o.scale === "number" ? ` @${Number(o.scale.toFixed(2))}x` : ""
  const size = `${o.width}×${o.height}${scale}`
  if (typeof o.path === "string") return `${lead}${size} · ${o.path}`
  if (typeof o.bytes === "number") return `${lead}${size} · ${o.bytes}B base64`
  return target ? `${target} captured` : "captured"
}

/** One-line summary of a route result for the transcript footer. */
export function summarize(route: Route, body: unknown): string {
  if (!body || typeof body !== "object") return "ok"
  const o = body as Record<string, unknown>
  if ("error" in o) return String(o.error).slice(0, 80)
  switch (route) {
    case "ping": {
      const perms = o.perms as Record<string, unknown> | undefined
      const p = perms ? `ax:${perms.ax} screen:${perms.screen}` : ""
      return `up · v${o.version ?? "?"} · ${p}`
    }
    case "perms": {
      return `ax:${o.ax} screen:${o.screen} input:${o.input}`
    }
    case "apps":
      return `${(o.apps as unknown[] | undefined)?.length ?? 0} app(s)`
    case "windows":
      return `${(o.windows as unknown[] | undefined)?.length ?? 0} window(s)`
    case "snapshot":
      return `${o.nodeCount ?? 0} node(s)${o.truncated ? " (truncated)" : ""} · ${o.snapshotId ?? ""}`
    case "find":
      return `${o.count ?? 0} match(es)`
    case "screenshot":
      return summarizeScreenshot(o)
    case "targets": {
      const displays = (o.displays as unknown[] | undefined)?.length ?? 0
      const windows = (o.windows as unknown[] | undefined)?.length ?? 0
      return `${displays} display(s), ${windows} window(s)${o.truncated ? " (truncated)" : ""}`
    }
    case "type":
      return o.ok ? `typed ${o.typed ?? ""} chars` : "blocked"
    case "wait": {
      const target = typeof o.for === "string" ? o.for : "condition"
      const ms = typeof o.waitedMs === "number" ? `${o.waitedMs}ms` : ""
      return o.ok ? `${target} matched${ms ? ` in ${ms}` : ""}` : `${target} timed out`
    }
    case "batch": {
      const done = typeof o.completed === "number" ? o.completed : 0
      const total = typeof o.total === "number" ? o.total : done
      return o.ok ? `${done}/${total} step(s)` : `failed at ${done}/${total}`
    }
    default:
      if (o.ok === true) return o.warning ? `ok (${String(o.warning).slice(0, 40)})` : "ok"
      if ("element" in o) return "element"
      return "ok"
  }
}

/** Replace any string `base64` field on an object with a short placeholder. */
function redactBase64Object(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const rec = value as Record<string, unknown>
  let changed = false
  const out: Record<string, unknown> = { ...rec }
  if ("base64" in out && typeof out.base64 === "string") {
    out.base64 = `<${out.base64.length} base64 chars omitted>`
    changed = true
  }
  if ("last" in out && out.last && typeof out.last === "object" && !Array.isArray(out.last)) {
    const inner = out.last as Record<string, unknown>
    if ("base64" in inner && typeof inner.base64 === "string") {
      out.last = { ...inner, base64: `<${inner.base64.length} base64 chars omitted>` }
      changed = true
    }
  }
  return changed ? out : value
}

/** The model-facing content: pretty JSON, capped so a huge snapshot doesn't flood. */
export function renderContent(body: unknown, maxChars = 24_000): string {
  // Strip base64 blobs from the readable content (they're noise to read).
  const printable = redactBase64Object(body)
  const json = JSON.stringify(printable, null, 2)
  if (json.length <= maxChars) return json
  return `${json.slice(0, maxChars)}\n... (${json.length - maxChars} more chars truncated. Narrow the query, e.g. lower maxNodes or use find)`
}

/** True when the daemon body represents a failure the model should treat as an error. */
export function isErrorBody(status: number, body: unknown): boolean {
  if (status >= 400) return true
  if (body && typeof body === "object" && "error" in (body as object)) return true
  return false
}

/**
 * Extract viewable PNG attachments from a successful `screenshot` daemon body.
 *
 * Works for both `format: "base64"` (decodes the inline base64 payload) and
 * `format: "path"` (reads the saved PNG bytes from disk). Returns an empty
 * array when no valid image bytes are available, so mocked paths never throw.
 */
export function screenshotAttachments(
  body: unknown,
  readFile: (path: string) => Uint8Array = (p) => new Uint8Array(readFileSync(p)),
): ToolAttachment[] {
  if (!body || typeof body !== "object") return []
  const o = body as Record<string, unknown>
  if ("error" in o) return []

  if (typeof o.base64 === "string" && o.base64.length > 0) {
    const buf = Buffer.from(o.base64, "base64")
    if (buf.byteLength === 0) return []
    const label = screenshotTarget(o) || "screenshot.png"
    return [
      {
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        mimeType: "image/png",
        label,
      },
    ]
  }

  if (typeof o.path === "string" && o.path.length > 0) {
    try {
      const bytes = readFile(o.path)
      if (bytes.byteLength === 0) return []
      return [{ bytes, mimeType: "image/png", label: o.path }]
    } catch {
      return []
    }
  }

  return []
}
