/**
 * What the plugin keeps for one user turn. A turn can use more than one Run:
 * core sends the request again after a connection fault, with no limit. The
 * results of the turn stay until it ends, so a completed tool does not run
 * again when the server asks for it in a later Run.
 *
 * @module llm/providers/cursor/bidi-turn
 */

/** The result of an exec, as the text that goes on the wire. */
export type ExecResult = { text: string; isError: boolean }

/** A tool call that the host got. */
export type HostCall = {
  /** Each raw wire id of the call. A short form alone can name two calls. */
  rawIds: string[]
  hostId: string
  tool: string
  input: Record<string, unknown>
  /** Set when the host gave the result. */
  result?: ExecResult
}

export type CursorTurn = {
  /** The signal of the turn. Absent with an older core. */
  signal: AbortSignal | undefined
  /** The tool calls of all the Runs of the turn. */
  calls: HostCall[]
  /** The number of the newest attempt. */
  attempt: number
  /** Removes the abort listener. */
  unwatch?: () => void
}

/**
 * The turns of a signal, by session key. Weak: core can stop a turn after an
 * error that it tried to recover from, and does not tell the plugin. The state
 * then goes away with the signal.
 */
let turns = new WeakMap<AbortSignal, Map<string, CursorTurn>>()

/** The turns of an older core, which gives no signal. */
const turnsWithNoSignal = new Map<string, CursorTurn>()

/** A turn with no history. Side calls use one that is not in a map. */
export function newCursorTurn(signal: AbortSignal | undefined): CursorTurn {
  return { signal, calls: [], attempt: 0 }
}

/**
 * The turn of a request. A different signal is a new turn. With no signal, a
 * request that does not end with tool results (`continues` is false) is one.
 * `open` is the turn of the open connection. The connection can go on in a new
 * turn, so its calls stay known.
 */
export function cursorTurnFor(
  sessionKey: string,
  signal: AbortSignal | undefined,
  continues: boolean,
  open: CursorTurn | undefined,
): CursorTurn {
  let map = signal ? turns.get(signal) : turnsWithNoSignal
  if (!map) {
    map = new Map()
    if (signal) turns.set(signal, map)
  }
  const known = map.get(sessionKey)
  if (known && (signal || continues)) return known
  const turn = newCursorTurn(signal)
  if (open && continues) turn.calls = open.calls
  map.set(sessionKey, turn)
  return turn
}

/** Run `onAbort` when the turn aborts, also while no attempt is in flight. */
export function watchCursorTurn(turn: CursorTurn, onAbort: () => void): void {
  const { signal } = turn
  if (!signal || turn.unwatch) return
  signal.addEventListener("abort", onAbort, { once: true })
  turn.unwatch = () => {
    signal.removeEventListener("abort", onAbort)
    turn.unwatch = undefined
  }
}

/** Forget the turn: it ended, or the user stopped it. */
export function endCursorTurn(sessionKey: string, turn: CursorTurn): void {
  turn.unwatch?.()
  const map = turn.signal ? turns.get(turn.signal) : turnsWithNoSignal
  if (map?.get(sessionKey) === turn) map.delete(sessionKey)
}

/** Test-only: the session keys that have a turn for `signal`. */
export function cursorTurnKeysForTests(signal: AbortSignal | undefined): string[] {
  return [...((signal ? turns.get(signal) : turnsWithNoSignal)?.keys() ?? [])]
}

/** Test-only: forget all turns. */
export function resetCursorTurnsForTests(): void {
  turns = new WeakMap()
  turnsWithNoSignal.clear()
}
