/**
 * The mail that is in flight: shown or summarized in a block, with no answer
 * of the model yet. In memory only, so a restart offers that mail again.
 *
 * An offer holds byte ranges of the inbox file, not messages. The attachment
 * changes the offers. The heartbeat of the same session reads them, so that
 * mail in flight starts no wake.
 *
 * @module lib/inbox-offers
 */

import type { Cursor } from "./cursors.ts"
import { type FileIdentity, type InboxIo, isPositionValid } from "./inbox-reader.ts"

/** A line position, and the number of valid messages before it when it is known. */
export interface Mark {
  readonly byte: number
  readonly count?: number | undefined
}

/** Complete lines from `start` to `end`, with the message counts that are known. */
export interface MailRange {
  readonly start: number
  readonly end: number
  readonly startCount?: number | undefined
  readonly endCount?: number | undefined
}

/** Is all mail between two positions in flight, or answered already? */
export type Coverage = (from: number, to: number) => boolean

const byStart = (a: MailRange, b: MailRange): number => a.start - b.start

/** The offers of one session and one inbox file. */
export class InboxOffers {
  private ino: string | undefined
  /** All mail before it is seen. It can be after the stored mark when a write failed. */
  private base: Mark | undefined
  private readonly pending = new Map<object, readonly MailRange[]>()
  /** Answered ranges that wait for a gap before them. Neighbors are joined. */
  private answered: readonly MailRange[] = []

  private taken(): MailRange[] {
    return [...[...this.pending.values()].flat(), ...this.answered].toSorted(byStart)
  }

  /**
   * Forget all offers and the base. The mail is then offered again. The inode
   * stays, because `check` does not test an offer of an unknown file.
   */
  clear(): void {
    this.base = undefined
    this.pending.clear()
    this.answered = []
  }

  /**
   * Drop everything when the file was replaced, truncated or removed. Call it
   * before each use. `file` is the identity now. Reads at most one byte.
   */
  check(path: string, file: FileIdentity | null, io?: InboxIo): void {
    if (this.ino !== undefined) {
      const end = Math.max(this.base?.byte ?? 0, ...this.taken().map((range) => range.end))
      if (!isPositionValid(path, end, { dev: "", ino: this.ino }, io)) this.clear()
    }
    this.ino = file?.ino
  }

  /**
   * Take over the stored mark when it is further, and drop the ranges before it.
   *
   * @returns The `seen` count that still hides messages after the base. 0 when
   * the base is the exact position.
   */
  syncBase(cursor: Cursor, stored: Mark): number {
    const { base } = this
    const isFurther = !base || stored.byte > base.byte
    if (isFurther || (stored.byte === base.byte && base.count === undefined)) {
      this.base = { byte: stored.byte, count: stored.count }
    }
    this.dropSeen()
    return cursor.pos?.seenEnd === undefined ? cursor.seen : 0
  }

  private dropSeen(): void {
    const byte = this.base?.byte ?? 0
    for (const [block, ranges] of this.pending) {
      const rest = ranges.filter((range) => range.end > byte)
      if (rest.length === 0) this.pending.delete(block)
      else this.pending.set(block, rest)
    }
    this.answered = this.answered.filter((range) => range.end > byte)
  }

  /** The parts of the file after the base that are in no offer, oldest first. */
  freeRanges(size: number): MailRange[] {
    const free: MailRange[] = []
    let at: Mark = this.base ?? { byte: 0, count: 0 }
    for (const range of this.taken()) {
      if (range.start > at.byte) {
        const { start: end, startCount: endCount } = range
        free.push({ start: at.byte, end, startCount: at.count, endCount })
      }
      if (range.end > at.byte) at = { byte: range.end, count: range.endCount }
    }
    if (size > at.byte) free.push({ start: at.byte, end: size, startCount: at.count })
    return free
  }

  /** `block` now shows or summarizes the mail in `ranges`. */
  add(block: object, ranges: readonly MailRange[]): void {
    this.pending.set(block, ranges)
  }

  /** True while the block waits for its receipt. */
  has(block: object): boolean {
    return this.pending.has(block)
  }

  /** The block left the history with no answer, so its mail is free again. */
  release(block: object): void {
    this.pending.delete(block)
  }

  /**
   * The model answered the block. Moves the base over the answered ranges that
   * follow it with no gap.
   *
   * @returns The new base, or null when it did not move.
   */
  answer(block: object): Mark | null {
    const joined: MailRange[] = []
    const all = [...this.answered, ...(this.pending.get(block) ?? [])].toSorted(byStart)
    this.pending.delete(block)
    for (const range of all) {
      const last = joined.at(-1)
      if (last?.end !== range.start) joined.push(range)
      else joined[joined.length - 1] = { ...last, end: range.end, endCount: range.endCount }
    }
    this.answered = joined
    const before = this.base?.byte ?? 0
    for (const range of joined) {
      const at = this.base?.byte ?? 0
      if (range.start > at) break
      if (range.end > at) this.base = { byte: range.end, count: range.endCount }
    }
    this.dropSeen()
    return this.base && this.base.byte > before ? this.base : null
  }

  /** Fill in the counts that a scan step of the heartbeat found. */
  learnCounts(countAt: (end: number) => number | undefined): void {
    const learn = (range: MailRange): MailRange => ({
      ...range,
      startCount: countAt(range.start) ?? range.startCount,
      endCount: countAt(range.end) ?? range.endCount,
    })
    for (const [block, ranges] of this.pending) this.pending.set(block, ranges.map(learn))
    this.answered = this.answered.map(learn)
    const { base } = this
    if (base) this.base = { ...base, count: countAt(base.byte) ?? base.count }
  }

  /** What is in flight now, for many questions in one beat. */
  coverage(): Coverage {
    const base = this.base?.byte ?? 0
    const taken = this.taken()
    return (from, to) => {
      let at = Math.max(from, base)
      for (const range of taken) if (range.start <= at && range.end > at) at = range.end
      return at >= to
    }
  }
}

/** A reference that does not keep its target alive. A test can replace it. */
export interface OffersRef {
  deref(): InboxOffers | undefined
}

/**
 * The offers of the newest producer of each session, by cursor file. The host
 * imports each module once, so the attachment and the heartbeat share a registry.
 *
 * Only the producer keeps its offers alive, and the host keeps the producer for
 * the whole session. With no producer no receipt can come, so that mail is free.
 */
export class OffersRegistry {
  private readonly sessions = new Map<string, OffersRef>()

  constructor(
    private readonly makeRef: (offers: InboxOffers) => OffersRef = (offers) => new WeakRef(offers),
  ) {}

  /** The number of entries, also of closed sessions that no sweep removed yet. */
  get size(): number {
    return this.sessions.size
  }

  /** Start with no offers, for a new producer. Also removes the entries of closed sessions. */
  open(cursorFile: string): InboxOffers {
    for (const [key, ref] of this.sessions) if (!ref.deref()) this.sessions.delete(key)
    const offers = new InboxOffers()
    this.sessions.set(cursorFile, this.makeRef(offers))
    return offers
  }

  /** The offers of the session, when it has a producer in this process. */
  find(cursorFile: string): InboxOffers | undefined {
    return this.sessions.get(cursorFile)?.deref()
  }
}

/** The registry of this process. */
export const sessionOffers = new OffersRegistry()
