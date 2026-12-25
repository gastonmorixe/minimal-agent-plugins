/**
 * The error of a `mouse` `op:"path"` with no `windowId` and no `pid`.
 *
 * The plugin does not fill in the target itself. The window that is in front now
 * can be a different one than the window that the model saw, and a drawing there
 * can press its buttons. So the error names the window at the points, and the
 * model decides.
 *
 * @module lib/path-target
 */

import type { SocketFetch } from "./client.ts"
import { isErrorBody } from "./render.ts"

/** The time limit of the `targets` request: the error must not wait for a slow helper. */
const LOOKUP_TIMEOUT_MS = 2_000

/** A bundle id with no other characters, so no app text comes into the error. */
const BUNDLE_ID_RE = /^[A-Za-z0-9.-]{1,100}$/

/** One window of a `targets` answer. */
interface Target {
  windowId: number
  pid: number
  bundleId?: string
  bbox: readonly [x: number, y: number, w: number, h: number]
}

const isId = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0

/** A window of the answer, or null when a necessary field is not correct. */
function targetOf(value: unknown): Target | null {
  if (value === null || typeof value !== "object") return null
  const { windowId, pid, bundleId, bbox } = value as Record<string, unknown>
  if (!isId(windowId) || !isId(pid)) return null
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null
  const known = typeof bundleId === "string" && BUNDLE_ID_RE.test(bundleId)
  return {
    windowId,
    pid,
    bbox: bbox as unknown as Target["bbox"],
    ...(known ? { bundleId } : {}),
  }
}

/** True when the point is in the window, with the edges of `CGRect.contains`. */
function holds({ bbox: [left, top, w, h] }: Target, x: number, y: number): boolean {
  return x >= left && x < left + w && y >= top && y < top + h
}

/**
 * The window that is in front at each point of the strokes. Undefined when there
 * is none, or when two points have different windows.
 *
 * @param windows - The `windows` of a `targets` answer, front to back.
 * @param strokes - The flat strokes, in screen points.
 */
function windowAt(windows: unknown, strokes: readonly number[][]): Target | undefined {
  if (!Array.isArray(windows)) return undefined
  const targets = windows.map(targetOf).filter((t) => t !== null)
  let found: Target | undefined
  for (const stroke of strokes) {
    for (let i = 0; i + 1 < stroke.length; i += 2) {
      const at = targets.find((t) => holds(t, stroke[i] as number, stroke[i + 1] as number))
      if (at === undefined || (found !== undefined && at !== found)) return undefined
      found = at
    }
  }
  return found
}

/** The options of {@link frontWindowAt}. */
export interface LookupOptions {
  /** Only the windows of this app. */
  pid?: unknown
  timeoutMs: number
  signal?: AbortSignal | undefined
}

/**
 * The front window at all the points, from one `targets` read. Undefined when there is
 * no good answer. It never throws.
 *
 * @param strokes - The flat strokes, in screen points.
 * @param socketFetch - The transport to the helper.
 * @param opts - The limits of the read.
 */
export async function frontWindowAt(
  strokes: readonly number[][],
  socketFetch: SocketFetch,
  opts: LookupOptions,
): Promise<Target | undefined> {
  const { pid, timeoutMs, signal } = opts
  try {
    const res = await socketFetch("targets", pid === undefined ? {} : { pid }, {
      timeoutMs,
      ...(signal ? { signal } : {}),
    })
    if (isErrorBody(res.status, res.body)) return undefined
    return windowAt((res.body as { windows?: unknown } | null)?.windows, strokes)
  } catch {
    return undefined
  }
}

/**
 * What the model must do after a `path` with no target. It sends only a read, and
 * it never throws: with no good answer, the text names the `targets` action.
 *
 * @param strokes - The flat strokes, in screen points. Undefined gives an empty text.
 * @param socketFetch - The transport to the helper.
 * @param signal - The abort signal of the call.
 */
export async function pathTargetHint(
  strokes: readonly number[][] | undefined,
  socketFetch: SocketFetch,
  signal?: AbortSignal,
): Promise<string> {
  if (strokes === undefined) return ""
  const target = await frontWindowAt(strokes, socketFetch, { timeoutMs: LOOKUP_TIMEOUT_MS, signal })
  if (target === undefined)
    return " Nothing was drawn. Use `targets` to get the windowId of the canvas, then send the same call with it."
  const { windowId, pid, bundleId } = target
  const app = bundleId === undefined ? "" : `, ${bundleId}`
  return ` Nothing was drawn. The front window at these points is windowId ${windowId} (pid ${pid}${app}). If it has your canvas, send the same call with \`windowId\` ${windowId}.`
}
