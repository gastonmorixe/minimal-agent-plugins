/** Manual inbox access. Only unread pages move the manual cursor. */
import { advanceCursor, readCursor, resetCursor } from "../lib/cursors.ts"
import type { TUIContext, TUIResult } from "../lib/host-types.ts"
import { selfIdentity } from "../lib/identity.ts"
import {
  isPositionValid,
  nodeInboxIo,
  type PositionedEnvelope,
  readForward,
  readTail,
} from "../lib/inbox-reader.ts"
import { failure, listPage, lookup } from "../lib/inbox-tool.ts"
import { cursorPath, inboxPath } from "../lib/paths.ts"

/** Walk complete records across windows. Stop at the initial file size. */
function* entries(path: string, start: number): Generator<PositionedEnvelope> {
  let size = Infinity
  let skipFrom: number | undefined
  while (start < size) {
    const slice = readForward(path, start, skipFrom === undefined ? {} : { skipFrom })
    size = Math.min(size, slice.size)
    for (const item of slice.items) {
      if (item.end > size) return
      yield item
    }
    if (!slice.more || slice.end <= start) return
    start = slice.end
    skipFrom = slice.skipFrom
  }
}

function unreadPage(path: string, marker: string, limit: number, asJson: boolean): TUIResult {
  const identity = nodeInboxIo.stat(path)
  if (!identity) return listPage([], "unread", limit, asJson).response
  let cursor = readCursor(marker)
  if (cursor.pos && !isPositionValid(path, cursor.pos.readEnd ?? 0, cursor.pos)) {
    cursor = resetCursor(marker, identity)
  }
  const offset = cursor.pos?.readEnd
  let items = entries(path, offset ?? 0)
  let read = cursor.read
  // A stale manual count is not evidence that automatic delivery failed.
  if (offset === undefined) {
    for (let i = 0; i < cursor.read; i++) {
      if (items.next().done) {
        read = 0
        items = entries(path, 0)
        break
      }
    }
  }
  const page = listPage(items, "unread", limit, asJson)
  if (page.count && isPositionValid(path, page.end, identity)) {
    advanceCursor(marker, {
      identity,
      read: read + page.count,
      readEnd: page.end,
      ...(read !== cursor.read
        ? { countAt: (end: number) => (end === page.end ? page.count : undefined) }
        : {}),
    })
  }
  return page.response
}

function readPage(ctx: TUIContext): TUIResult {
  if (ctx.trigger.type !== "tool") return failure("Inbox: unexpected trigger")
  const self = selfIdentity(ctx.agent)
  if (!self) return failure("Inbox: no session id available. Intercom is inactive for this run.")
  const { id, after, part, limit, scope, format } = ctx.trigger.input
  const size = typeof limit === "number" && limit >= 1 ? Math.floor(limit) : 20
  const asJson = format === "json"
  const path = inboxPath(self.sid, ctx.env)
  if (
    part !== undefined &&
    (id === undefined || typeof part !== "number" || !Number.isSafeInteger(part) || part < 1)
  ) {
    return failure("Inbox: part requires id and must be a positive integer.")
  }
  if (id !== undefined || after !== undefined) {
    const key = id !== undefined ? id : after
    if ((id !== undefined && after !== undefined) || typeof key !== "string" || !key.trim()) {
      return failure("Inbox: supply either id or after as a nonempty string.")
    }
    // A list position identifies one exact line, even if two senders used
    // the same id. A position can never address a different inbox file.
    const ref = /^pos:(\d+):(\d+)$/.exec(key)
    const start = ref ? Number(ref[1]) : 0
    const stat = nodeInboxIo.stat(path)
    if (ref && (!stat || !Number.isSafeInteger(start) || !isPositionValid(path, start, stat))) {
      return failure("Inbox: invalid message position.")
    }
    const items = entries(path, start)
    for (const item of items) {
      if (ref) {
        if (item.start !== start || item.end !== Number(ref[2]))
          return failure("Inbox: stale position.")
      } else if (item.env.id !== key) continue
      if (id !== undefined) return lookup(item.env, typeof part === "number" ? part : 1, asJson)
      return listPage(items, "after", size, asJson, false, key).response
    }
    return failure("Inbox: message id not found.")
  }
  if (scope === "recent") {
    const tail = readTail(path)
    return listPage([...tail.items].reverse(), "recent", size, asJson, tail.hasOlder).response
  }
  return unreadPage(path, cursorPath(self.sid, ctx.env), size, asJson)
}

/** Tool handler for `IntercomInbox`. */
export default async function inboxHandler(ctx: TUIContext): Promise<TUIResult> {
  try {
    return readPage(ctx)
  } catch {
    return failure("Inbox: cannot read the message file. Check access and try again.")
  }
}
