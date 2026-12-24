/**
 * The early end of `wait`. A wait for a window or a page that never comes ran to
 * its time limit. This module reads the windows of the app one time each second
 * and ends the wait when nothing changed for {@link NO_CHANGE_MS}.
 *
 * It ends a wait only when the windows can prove something:
 * - The app does not run, or has no window (or not the window of `windowId`).
 * - The window titles stay the same, and the wait is for a page or a title.
 *
 * A wait for `gone`, for `focused` or for a control in an open window keeps its
 * full time: a long task in the app looks the same as no progress. So does a wait
 * for an element of Finder or Dock, which have elements outside a window.
 *
 * @module lib/wait-progress
 */

import type { DaemonResponse, SocketFetch } from "./client.ts"
import { DEFAULT_WAIT_TIMEOUT_MS, MAX_WAIT_TIMEOUT_MS, type Route } from "./routes.ts"

/**
 * The time with no change that ends a wait. It is the default `timeoutMs`, so a
 * wait never ends before the time that a caller with no `timeoutMs` gets.
 */
export const NO_CHANGE_MS = DEFAULT_WAIT_TIMEOUT_MS

/** The time between two reads of the windows. */
const READ_EVERY_MS = 1000

/** The longest time of one read. A busy app that is slower proves nothing. */
const READ_TIMEOUT_MS = 1000

/** The maximum titles in the error, and the maximum characters of each. */
const MAX_TITLES = 3
const MAX_TITLE_CHARS = 100

/** Apps with elements outside a window: the desktop icons and the Dock items. */
const WINDOWLESS_APPS = new Set<unknown>(["com.apple.finder", "com.apple.dock"])

/** Larger than any real window count. */
const ALL_WINDOWS = 10_000

type Body = Record<string, unknown>

/** What the windows of the app show at one time. */
interface WindowState {
  /** Equal keys: nothing changed. */
  key: string
  /** The state in words, for the error. */
  text: string
  /** What to do in place of the same wait. */
  advice: string
  /** The app has a window that the wait can use. */
  open: boolean
}

export interface ProgressDeps {
  socketFetch: SocketFetch
  now: () => number
  /** The end of the wait, on the `now` clock. */
  endsAt: number
  signal?: AbortSignal
}

const record = (v: unknown): Body | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Body) : null

const records = (v: unknown): Body[] =>
  Array.isArray(v) ? v.map(record).filter((r): r is Body => r !== null) : []

const quoted = (title: unknown): string =>
  typeof title === "string" && title !== ""
    ? JSON.stringify(title.slice(0, MAX_TITLE_CHARS))
    : "(no title)"

const USE_OPEN = "To start the app or show a window, use `open`."
const USE_WINDOWS = "To get the window ids, use `windows` or `targets`."
const USE_FULL_TIME = `For a slow page, use timeoutMs ${MAX_WAIT_TIMEOUT_MS}: it waits the full time.`

/** The state in a `windows` answer. Null: the answer proves nothing. */
function readState(wait: Body, pid: unknown, res: DaemonResponse): WindowState | null {
  const body = record(res.body)
  if (body?.error === "app not found" && (pid ?? wait.bundleId) !== undefined) {
    const app = wait.bundleId ?? `with pid ${pid}`
    return { key: "no app", text: `the app ${app} did not run`, advice: USE_OPEN, open: false }
  }
  if (res.status !== 200 || body?.error !== undefined || !Array.isArray(body?.windows)) return null
  const app = record(body.app)
  const name = typeof app?.name === "string" ? app.name : "the app"
  const all = records(body.windows)
  const wins = wait.windowId === undefined ? all : all.filter((w) => w.windowId === wait.windowId)
  if (wins.length === 0) {
    // The id lookup can fail, and then the window is possibly there.
    if (all.some((w) => w.windowId === undefined)) return null
    const key = `no window ${app?.pid}`
    const text = `${name} showed no window`
    if (wait.windowId !== undefined) {
      const which = `${text} with windowId ${wait.windowId}`
      return { key, text: which, advice: USE_WINDOWS, open: false }
    }
    if (wait.for === "element" && WINDOWLESS_APPS.has(app?.bundleId)) return null
    return { key, text, advice: USE_OPEN, open: false }
  }
  const titles = wins.map((w) => quoted(w.title))
  const more = titles.length > MAX_TITLES ? ` and ${titles.length - MAX_TITLES} more` : ""
  return {
    key: JSON.stringify([app?.pid, wins.map((w) => [w.windowId, w.title])]),
    text: `the window titles of ${name} stayed ${titles.slice(0, MAX_TITLES).join(", ")}${more}`,
    advice: USE_FULL_TIME,
    open: true,
  }
}

/** True when this state, with no change, proves that the wait does not help. */
function isProof(wait: Body, state: WindowState): boolean {
  // The menu bar has elements also when the app has no window.
  if (!state.open) return !String(wait.role ?? "").startsWith("AXMenu")
  if (wait.for === "title") return true
  const isPage = wait.role === "AXWebArea" || wait.role === "AXWindow"
  return isPage && wait.valueContains === undefined && wait.identifier === undefined
}

/**
 * Make the check that `wait` runs at each poll. It gives the reason to end the
 * wait, or undefined. It never throws, and a read with no answer starts the
 * time again. With `timeoutMs` {@link MAX_WAIT_TIMEOUT_MS} the caller asks for
 * the full time, so the check does nothing.
 */
export function createProgressCheck(
  wait: Body,
  timeoutMs: number,
  deps: ProgressDeps,
): () => Promise<string | undefined> {
  const { now, signal } = deps
  const applies =
    (wait.for === "element" || wait.for === "title") &&
    wait.el === undefined &&
    timeoutMs > NO_CHANGE_MS &&
    timeoutMs < MAX_WAIT_TIMEOUT_MS
  if (!applies) return async () => undefined

  let pid = wait.pid
  let last: { key: string; since: number } | undefined
  let nextRead = now()

  const read = async (route: Route, body: Body): Promise<DaemonResponse | null> => {
    try {
      return await deps.socketFetch(route, body, {
        timeoutMs: Math.min(READ_TIMEOUT_MS, Math.max(1, Math.ceil(deps.endsAt - now()))),
        ...(signal ? { signal } : {}),
      })
    } catch {
      return null
    }
  }

  const readWindows = async (): Promise<WindowState | null> => {
    // `windows` reads the front app when it gets no app: find the owner first.
    if (wait.windowId !== undefined && pid === undefined && wait.bundleId === undefined) {
      const res = await read("targets", { visibleOnly: false, limit: ALL_WINDOWS })
      pid = records(record(res?.body)?.windows).find((w) => w.windowId === wait.windowId)?.pid
      if (pid === undefined) return null
    }
    const target = {
      ...(pid === undefined ? {} : { pid }),
      ...(wait.bundleId === undefined ? {} : { bundleId: wait.bundleId }),
    }
    const res = await read("windows", target)
    return res && readState(wait, pid, res)
  }

  return async () => {
    if (now() < nextRead) return undefined
    nextRead = now() + READ_EVERY_MS
    const state = await readWindows()
    if (!state || !isProof(wait, state)) {
      last = undefined
      return undefined
    }
    if (last?.key !== state.key) last = { key: state.key, since: now() }
    const stableMs = now() - last.since
    if (stableMs < NO_CHANGE_MS) {
      nextRead = Math.min(nextRead, last.since + NO_CHANGE_MS)
      return undefined
    }
    const apps = await read("apps", {})
    const front = records(record(apps?.body)?.apps).find((a) => a.frontmost === true)?.name
    const frontText = typeof front === "string" ? ` Front app: ${quoted(front)}.` : ""
    return `${state.text} for ${(stableMs / 1000).toFixed(1)} s.${frontText} Do not repeat this wait. ${state.advice}`
  }
}
