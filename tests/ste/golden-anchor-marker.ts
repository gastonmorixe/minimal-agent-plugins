/**
 * The 3 narrow golden rules for prompt-cache markers, used by the golden guard
 * (`ste-golden-shape.test.ts`). Cache markers are not prose, so only these
 * rules allow a change to them.
 *
 * 1. {@link isAnchorMarkerAddition}: core sends the anchor by default
 *    (`cacheAnchor`, F1). It matches nothing after the anchor default is on
 *    main (the merge base then has the marker).
 * 2. {@link isAnchorMarkerRemoval}: with 3 system markers, core c743f32 drops
 *    the anchor in the send policy, so a request holds at most 4 cache
 *    markers. The wire cap dropped it there before, so the wire body does not
 *    change. It matches nothing after the drop is on main.
 * 3. {@link isAfterInstructionsMarkerRemoval}: core drops the middle system
 *    marker on `afterInstructions` (`system[2]`) when `sessionContext` follows
 *    it, leaving at most 2 system markers (global `instructions` + per-session
 *    `sessionContext`) so `2 + 2 = 4` fits the message anchor marker.
 *
 * Remove each rule in a follow-up when it matches nothing, as for
 * SCHEMA_ADDITIONS.
 */

/** A `shape` path of a key added to (`+`) or removed from (`-`) a message block. */
const BLOCK_KEY = /^\$\.requests\[(\d+)\]\.messages\[(\d+)\]\.content\[(\d+)\]\{([+-])([^,{}]+)\}$/

/** A `shape` path of `cache_control` removed from `system[2]` (`afterInstructions`). */
const SYSTEM_2_MARKER_REMOVAL = /^\$\.requests\[(\d+)\]\.system\[2\]\{-cache_control\}$/

/** Block types that never carry a cache marker. */
const THINKING_TYPES: ReadonlySet<string> = new Set(["thinking", "redacted_thinking"])

/**
 * The value at a `$.a.b[0]` path.
 *
 * @param value - The root.
 * @param path - The path.
 * @returns The value, or undefined.
 */
function atPath(value: unknown, path: string): unknown {
  let node = value
  for (const part of path.replace(/^\$/, "").match(/\.[^.[\]]+|\[\d+\]/g) ?? []) {
    if (node === null || typeof node !== "object") return undefined
    const key = part.startsWith("[") ? Number(part.slice(1, -1)) : part.slice(1)
    node = (node as Record<string | number, unknown>)[key]
  }
  return node
}

/**
 * The `cache_control` of the last marked block of a message.
 *
 * @param message - One request message.
 * @returns The marker, or undefined.
 */
function lastMarker(message: unknown): unknown {
  const content = (message as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) return undefined
  const marked = content.filter((b) => b && typeof b === "object" && "cache_control" in b)
  return (marked.at(-1) as { cache_control?: unknown } | undefined)?.cache_control
}

/**
 * The request, message and block indexes of a `cache_control` shape path.
 *
 * @param path - The `shape` path from the leaf diff.
 * @param sign - `+` for an added key, `-` for a removed key.
 * @returns The indexes, or undefined when the path is another change.
 */
function markerPath(path: string, sign: "+" | "-"): [number, number, number] | undefined {
  const m = BLOCK_KEY.exec(path)
  if (!m || m[4] !== sign || m[5] !== "cache_control") return undefined
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/**
 * True when a `shape` difference is the anchor marker that core now sends:
 * the block gained only `cache_control`, the block is the last non-thinking
 * block of the message just before the latest assistant message, the marker
 * equals the tail marker of the same request, and the rest of the block is
 * byte-identical.
 *
 * @param path - The `shape` path from the leaf diff.
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @returns Whether the difference is the anchor marker.
 */
export function isAnchorMarkerAddition(path: string, before: unknown, after: unknown): boolean {
  const at = markerPath(path, "+")
  if (!at) return false
  const [r, i, j] = at
  const messages = atPath(after, `$.requests[${r}].messages`)
  if (!Array.isArray(messages)) return false
  const roles = messages.map((msg) => (msg as { role?: unknown }).role)
  if (roles.lastIndexOf("assistant") - 1 !== i) return false
  const content = (messages[i] as { content?: unknown }).content
  if (!Array.isArray(content)) return false
  const eligible = content
    .map((b, k) => (THINKING_TYPES.has((b as { type?: string }).type ?? "") ? -1 : k))
    .filter((k) => k >= 0)
  if (eligible.at(-1) !== j) return false
  const { cache_control: marker, ...rest } = content[j] as Record<string, unknown>
  const blockBefore = atPath(before, `$.requests[${r}].messages[${i}].content[${j}]`)
  if (JSON.stringify(rest) !== JSON.stringify(blockBefore)) return false
  return (
    marker !== undefined && JSON.stringify(marker) === JSON.stringify(lastMarker(messages.at(-1)))
  )
}

/**
 * True when a `shape` difference is the dropped anchor marker: the block lost
 * only `cache_control`, the request has no message marker other than the tail
 * marker on its last message, and the rest of the block is byte-identical.
 *
 * @param path - The `shape` path from the leaf diff.
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @returns Whether the difference is the dropped anchor marker.
 */
export function isAnchorMarkerRemoval(path: string, before: unknown, after: unknown): boolean {
  const at = markerPath(path, "-")
  if (!at) return false
  const [r, i, j] = at
  const messages = atPath(after, `$.requests[${r}].messages`)
  if (!Array.isArray(messages) || i >= messages.length - 1) return false
  // After the drop, only the last message carries a message marker.
  const marked = messages.map((msg) => lastMarker(msg) !== undefined)
  if (marked.slice(0, -1).some(Boolean) || !marked.at(-1)) return false
  const blockBefore = atPath(before, `$.requests[${r}].messages[${i}].content[${j}]`)
  if (!blockBefore || typeof blockBefore !== "object") return false
  const { cache_control: marker, ...rest } = blockBefore as Record<string, unknown>
  const blockAfter = atPath(after, `$.requests[${r}].messages[${i}].content[${j}]`)
  return marker !== undefined && JSON.stringify(rest) === JSON.stringify(blockAfter)
}

/**
 * True when a block object carries a defined `cache_control` marker.
 *
 * @param block - One system or message content block.
 * @returns Whether `block` has a defined `cache_control` property.
 */
function hasCacheControl(block: unknown): boolean {
  return (
    block !== null &&
    typeof block === "object" &&
    (block as { cache_control?: unknown }).cache_control !== undefined
  )
}

/**
 * True when a `shape` difference is the removed `cache_control` on `system[2]`
 * (`afterInstructions`): only `cache_control` was removed at
 * `$.requests[r].system[2]`, a later system block (`k > 2`, `sessionContext`)
 * in `after` carries `cache_control`, the rest of `system[2]` is
 * byte-identical, and at most 2 system markers remain in `after`.
 *
 * @param path - The `shape` path from the leaf diff.
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @returns Whether the difference is the allowed `system[2]` marker removal.
 */
export function isAfterInstructionsMarkerRemoval(
  path: string,
  before: unknown,
  after: unknown,
): boolean {
  const m = SYSTEM_2_MARKER_REMOVAL.exec(path)
  if (!m) return false
  const r = Number(m[1])
  const system = atPath(after, `$.requests[${r}].system`)
  if (!Array.isArray(system)) return false
  // A later system block (sessionContext, k > 2) must carry cache_control.
  if (!system.slice(3).some(hasCacheControl)) return false
  // At most 2 system markers may remain (global instructions + sessionContext).
  if (system.filter(hasCacheControl).length > 2) return false
  const blockBefore = atPath(before, `$.requests[${r}].system[2]`)
  if (!blockBefore || typeof blockBefore !== "object") return false
  const { cache_control: marker, ...rest } = blockBefore as Record<string, unknown>
  return marker !== undefined && JSON.stringify(rest) === JSON.stringify(system[2])
}

/**
 * True when a `shape` difference matches one of the narrow prompt-cache marker
 * allow-rules ({@link isAnchorMarkerAddition}, {@link isAnchorMarkerRemoval},
 * or {@link isAfterInstructionsMarkerRemoval}).
 *
 * @param path - The `shape` path from the leaf diff.
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @returns Whether the difference is an allowed marker change.
 */
export function isAllowedMarkerChange(path: string, before: unknown, after: unknown): boolean {
  return (
    isAnchorMarkerAddition(path, before, after) ||
    isAnchorMarkerRemoval(path, before, after) ||
    isAfterInstructionsMarkerRemoval(path, before, after)
  )
}
