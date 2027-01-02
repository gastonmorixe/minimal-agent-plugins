/**
 * Passive inbox delivery. A rendered block reserves its range until the host
 * reports an answer or discards the block. Only an answer advances `seen`.
 *
 * @module handlers/inbox_attachment
 */

import { type Stats, statSync } from "node:fs"

import type { SidebandApi } from "@minimal-agent/core/plugin-api/types/sideband"

import { advanceCursor, readCursor } from "../lib/cursors.ts"
import type { Envelope } from "../lib/envelope.ts"
import type {
  AttachmentTextBlock,
  TurnAttachmentContext,
  TurnAttachmentProducer,
} from "../lib/host-types.ts"
import { cursorPath, inboxPath } from "../lib/paths.ts"
import { renderInboxBody } from "../lib/render.ts"
import { sanitizePeerLine } from "../lib/sanitize.ts"
import { makeLocalFsTransport } from "../lib/service.ts"

const MAX_BYTES = 65_536
const MAX_MESSAGES = 50
const MAX_ENTRY_BYTES = 16_384

/** Keep a place for each reference and for the sideband wrapper. */
function boundedBody(fresh: readonly Envelope[], recentLimit: number): string {
  const entries: string[] = []
  let remaining = MAX_BYTES - 1024
  const batch = fresh.slice(-MAX_MESSAGES)
  let referenced = false
  for (const mail of batch) {
    const entry = renderInboxBody([mail])
    const bytes = Buffer.byteLength(entry) + 1
    if (bytes <= MAX_ENTRY_BYTES && bytes <= remaining - (batch.length - entries.length) * 512) {
      entries.push(entry)
      remaining -= bytes
    } else {
      const ref = `[${mail.kind}] id=${sanitizePeerLine(mail.id).slice(0, 96)} (body omitted)`
      entries.push(ref)
      remaining -= Buffer.byteLength(ref) + 1
      referenced = true
    }
  }
  if (referenced || fresh.length > batch.length) {
    const first = sanitizePeerLine(fresh[0]?.id ?? "").slice(0, 96)
    entries.unshift(
      `Earlier messages omitted: ${fresh.length - batch.length}. First id=${first}. ` +
        `For omitted mail use IntercomInbox with scope "recent" and limit ${recentLimit}. ` +
        "Increase the limit until the first id appears if more mail arrives.",
    )
  }
  return entries.join("\n")
}

interface Reservation {
  readonly file: Stats
  readonly id: string
  /** Null means confirmed behind a gap. Do not offer this position again. */
  block: AttachmentTextBlock | null
}

function inboxStat(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

/** One producer per session. The host reuses the original block on retry. */
export class InboxAttachment implements TurnAttachmentProducer {
  private readonly reservations = new Map<number, Reservation>()

  private reconcile(file: Stats, all: readonly Envelope[], seen: number): void {
    for (const [index, entry] of this.reservations) {
      if (
        index < seen ||
        file.dev !== entry.file.dev ||
        file.ino !== entry.file.ino ||
        file.size < entry.file.size ||
        all[index]?.id !== entry.id
      ) {
        this.reservations.delete(index)
      }
    }
  }

  constructor(
    public readonly sid: string | null,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly sb?: Pick<SidebandApi, "render">,
    private readonly deliveryReceipts = true,
  ) {}

  toAttachment(): AttachmentTextBlock | null {
    const sid = this.sid?.trim()
    if (!sid || !this.sb) return null
    const file = inboxStat(inboxPath(sid, this.env))
    if (!file) return null
    const all = makeLocalFsTransport(this.env, sid).readInbox(sid)
    const { seen } = readCursor(cursorPath(sid, this.env))
    this.reconcile(file, all, seen)
    const positions: number[] = []
    const fresh = all.filter((_, index) => {
      if (index < seen || this.reservations.has(index)) return false
      positions.push(index)
      return true
    })
    if (fresh.length === 0) return null

    const interrupt = fresh.filter((mail) => mail.kind === "interrupt").length
    const text = this.sb.render("intercom-inbox", {
      attrs: { count: fresh.length, ...(interrupt ? { interrupt } : {}) },
      body: boundedBody(fresh, all.length - (positions[0] ?? seen)),
    })
    if (!text || Buffer.byteLength(text) > MAX_BYTES) return null
    const block: AttachmentTextBlock = { type: "text", text }
    if (this.deliveryReceipts) {
      for (const index of positions) {
        const mail = all[index]
        if (mail) this.reservations.set(index, { file, id: mail.id, block })
      }
    } else {
      // Older hosts never report delivery. Do not leave a reservation on those hosts.
      advanceCursor(cursorPath(sid, this.env), { seen: all.length })
    }
    return block
  }

  /** Ignore stale receipts. A discard leaves the range for the next independent turn. */
  onDelivery(block: AttachmentTextBlock, outcome: "answered" | "discarded"): void {
    const sid = this.sid?.trim()
    if (!sid) return
    const file = outcome === "answered" ? inboxStat(inboxPath(sid, this.env)) : undefined
    let matched = false
    for (const [index, entry] of this.reservations) {
      if (entry.block !== block) continue
      matched = true
      if (file) entry.block = null
      else this.reservations.delete(index)
    }
    if (!matched || !file) return

    const path = cursorPath(sid, this.env)
    const { seen } = readCursor(path)
    const all = makeLocalFsTransport(this.env, sid).readInbox(sid)
    this.reconcile(file, all, seen)
    // An answer beyond a gap stays reserved until the missing mail is answered.
    let end = seen
    while (this.reservations.get(end)?.block === null) {
      this.reservations.delete(end)
      end += 1
    }
    if (end > seen) advanceCursor(path, { seen: end })
  }
}

/** The factory the host's turn-attachment registry invokes at boot. */
export default function makeInboxAttachment(ctx: TurnAttachmentContext): InboxAttachment {
  return new InboxAttachment(
    ctx.sessionId,
    process.env,
    ctx.sideband,
    ctx.deliveryReceipts === true,
  )
}
