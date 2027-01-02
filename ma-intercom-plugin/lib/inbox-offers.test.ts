/**
 * The delivery contract on bounded reads: offers, receipts, marks and wakes,
 * with the real attachment, the real beat handler and real files.
 *
 * @module lib/inbox-offers.test
 */

import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"
import beat from "../handlers/beat.ts"
import { InboxAttachment, type InboxAttachmentOptions } from "../handlers/inbox_attachment.ts"

import * as cursors from "./cursors.ts"
import { advanceCursor, readCursor, writeCursor } from "./cursors.ts"
import { buildEnvelope, type Envelope, parseInbox, serializeEnvelope } from "./envelope.ts"
import type { AttachmentTextBlock } from "./host-types.ts"
import { type InboxOffers, OffersRegistry, sessionOffers } from "./inbox-offers.ts"
import { type InboxIo, nodeInboxIo } from "./inbox-reader.ts"
import { scanInbox } from "./inbox-scan.ts"
import { cursorPath, inboxPath } from "./paths.ts"

const sb = await pluginSideband()
const SID = "cccccccc-3"
const START = Date.parse("2026-06-13T12:00:00.000Z")

type Beat = typeof beat

let home: string
let env: Record<string, string>
let inbox: string
let cursorFile: string
let now: number
let wakes: string[]
let notices: number

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "intercom-offers-"))
  env = { MINIMAL_AGENT_HOME: home }
  inbox = inboxPath(SID, env)
  cursorFile = cursorPath(SID, env)
  mkdirSync(dirname(inbox), { recursive: true })
  mkdirSync(dirname(cursorFile), { recursive: true })
  now = START
  wakes = []
  notices = 0
})
afterEach(() => {
  chmodSync(dirname(cursorFile), 0o755)
  setSystemTime()
  rmSync(home, { recursive: true, force: true })
})

function line(body: string, kind: Envelope["kind"] = "message"): string {
  const from = { sid: "peer-1", short: "peer-1", pid: 1, host: "h", cwd: "/p", model: "m" }
  return serializeEnvelope(buildEnvelope({ from, to: SID, scope: SID, kind, body }))
}

const send = (...bodies: string[]): void =>
  appendFileSync(inbox, bodies.map((body) => line(body)).join(""))
const numbered = (from: number, to: number, pad = ""): string[] =>
  Array.from({ length: to - from }, (_, i) => `m${from + i}.${pad}`)
const names = (text: string): string[] => text.match(/\bm\d+\./g) ?? []
const idAt = (index: number): string =>
  parseInbox(readFileSync(inbox, "utf-8"))[index]?.id ?? "absent"
const size = (): number => statSync(inbox).size

const producer = (options: InboxAttachmentOptions = {}): InboxAttachment =>
  new InboxAttachment(SID, env, sb, options)

function offer(att: InboxAttachment): AttachmentTextBlock {
  const block = att.toAttachment()
  if (!block) throw new Error("expected a block")
  return block
}

/** One beat of the real handler. `gapMs` is the time to the next beat. */
async function tick(run: Beat = beat, gapMs = 120_000): Promise<void> {
  setSystemTime(new Date(now))
  await run({
    packageDir: join(import.meta.dir, ".."),
    cwd: home,
    env,
    abort: new AbortController().signal,
    stderr: process.stderr,
    tick: 1,
    agent: { sessionId: SID, pid: process.pid, model: "m", version: "0.1.0" },
    emit: (channel, payload) => {
      if (channel === "notification.emit") notices += 1
      if (channel === "prompt.inject") wakes.push((payload as { text: string }).text)
    },
  })
  now += gapMs
}

/** A new process: a new copy of the handler module, with no memory. */
async function restarted(): Promise<Beat> {
  const copy = `../handlers/beat.ts?copy=${Math.random()}`
  return ((await import(copy)) as { default: Beat }).default
}

/** The real file access, with a count of the bytes that it gives. */
function countingIo(): { io: InboxIo; take: () => number } {
  let total = 0
  return {
    io: {
      stat: (path) => nodeInboxIo.stat(path),
      read(path, position, length) {
        const data = nodeInboxIo.read(path, position, length)
        total += data.length
        return data
      },
    },
    take() {
      const taken = total
      total = 0
      return taken
    },
  }
}

describe("offers", () => {
  it("offers only the new mail while another block is in flight", () => {
    const att = producer()
    send("m0.")
    offer(att)
    send("m1.")
    expect(names(offer(att).text)).toEqual(["m1."])
    expect(att.toAttachment()).toBeNull()
    expect(readCursor(cursorFile).seen).toBe(0)
  })

  for (const firstAnswer of [0, 1]) {
    it(`moves the marks when two offers are answered, number ${firstAnswer} first`, () => {
      const att = producer()
      send("m0.")
      const blocks = [offer(att)]
      const middle = size()
      send("m1.")
      blocks.push(offer(att))
      const [one, two] = firstAnswer === 0 ? blocks : blocks.toReversed()
      if (!one || !two) throw new Error("expected two blocks")
      att.onDelivery(one, "answered")
      const { seen, pos } = readCursor(cursorFile)
      expect([seen, pos?.seenEnd]).toEqual(firstAnswer === 0 ? [1, middle] : [0, undefined])
      att.onDelivery(two, "answered")
      expect(readCursor(cursorFile)).toMatchObject({ seen: 2, read: 0, woken: 0 })
      expect(readCursor(cursorFile).pos?.seenEnd).toBe(size())
      expect(att.toAttachment()).toBeNull()
    })
  }

  it("offers exactly the discarded range again when the later one was answered", () => {
    const att = producer()
    send("m0.", "m1.")
    const first = offer(att)
    send("m2.")
    const second = offer(att)
    att.onDelivery(first, "discarded")
    att.onDelivery(second, "answered")
    expect(readCursor(cursorFile).seen).toBe(0)
    const again = offer(att)
    expect(names(again.text)).toEqual(["m0.", "m1."])
    att.onDelivery(again, "answered")
    att.onDelivery(again, "answered")
    expect(readCursor(cursorFile)).toMatchObject({ seen: 3, pos: { seenEnd: size() } })
  })

  it("gives the same summary of a backlog again, then settles all of it", () => {
    const att = producer()
    send(...numbered(0, 10))
    att.onDelivery(offer(att), "answered")
    send(...numbered(10, 310))
    const first = offer(att)
    expect(first.text).toContain("[summary] 250 more messages are not shown here")
    expect(first.text).toContain(`IntercomInbox id "${idAt(10)}"`)
    att.onDelivery(first, "discarded")
    const again = offer(att)
    expect(again.text).toBe(first.text)
    att.onDelivery(again, "answered")
    expect(readCursor(cursorFile)).toMatchObject({ seen: 310, pos: { seenEnd: size() } })
    expect(att.toAttachment()).toBeNull()
  })

  it("summarizes a released backlog and newer mail, without the mail of another offer", () => {
    const att = producer()
    send(...numbered(0, 100))
    const first = offer(att)
    send(...numbered(100, 110))
    offer(att)
    att.onDelivery(first, "discarded")
    send(...numbered(110, 120))
    const { text } = offer(att)
    expect(text).toContain("[summary] 60 more messages are not shown here")
    expect(text).toContain(`IntercomInbox id "${idAt(0)}"`)
    expect(names(text)).toEqual([...numbered(60, 100), ...numbered(110, 120)])
  })

  it("drops the offers before a mark that another process moved", () => {
    const att = producer()
    send("m0.")
    const block = offer(att)
    const other = producer()
    other.onDelivery(offer(other), "answered")
    send("m1.")
    expect(names(offer(att).text)).toEqual(["m1."])
    att.onDelivery(block, "discarded")
    expect(att.toAttachment()).toBeNull()
  })

  it("writes no mark for a file that was truncated in place", () => {
    const att = producer()
    send(...numbered(0, 5))
    const block = offer(att)
    truncateSync(inbox, 0)
    send("m9.")
    att.onDelivery(block, "answered")
    expect(readCursor(cursorFile).seen).toBe(0)
    expect(names(offer(att).text)).toEqual(["m9."])
  })
})

describe("limits and failures", () => {
  it("keeps an old count that is higher than a released range before another offer", () => {
    const att = producer()
    send("m0.")
    const first = offer(att)
    send("m1.", "m2.", "m3.")
    offer(att)
    att.onDelivery(first, "discarded")
    // An old version showed all mail. It stores counts only.
    writeCursor(cursorFile, { seen: 4, woken: 4, read: 2 })
    expect(att.toAttachment()).toBeNull()
    expect(readCursor(cursorFile)).toEqual({ seen: 4, woken: 4, read: 2 })
  })

  it("reads at most one window for each offer and each receipt", () => {
    const windowBytes = 64 * 1024
    const { io, take } = countingIo()
    const att = producer({ windowBytes, io })
    const limited = <T>(run: () => T): T => {
      take()
      const result = run()
      expect(take()).toBeLessThanOrEqual(windowBytes)
      return result
    }
    send(...numbered(0, 3_000, "x".repeat(800)))
    expect(size()).toBeGreaterThan(3_000_000)
    const first = limited(() => offer(att))
    send(...numbered(3_000, 3_200, "x".repeat(800)))
    const second = limited(() => offer(att))
    limited(() => att.onDelivery(first, "discarded"))
    limited(() => att.onDelivery(second, "answered"))
    const again = limited(() => offer(att))
    expect(again.text).toContain("m2999.")
    expect(again.text).not.toContain("m3000.")
    expect(again.text).toContain(`IntercomInbox id "${idAt(0)}"`)
    limited(() => att.onDelivery(again, "answered"))
    expect(readCursor(cursorFile).pos?.seenEnd).toBe(size())
    expect(limited(() => att.toAttachment())).toBeNull()
  })

  it("offers the mail again after a restart before the answer", () => {
    send("m0.")
    offer(producer())
    expect(names(offer(producer()).text)).toEqual(["m0."])
  })

  it("remembers an answer that could not be written, and writes it later", () => {
    const att = producer()
    send("m0.")
    const block = offer(att)
    chmodSync(dirname(cursorFile), 0o555)
    att.onDelivery(block, "answered")
    expect(readCursor(cursorFile).seen).toBe(0)
    expect(att.toAttachment()).toBeNull()
    chmodSync(dirname(cursorFile), 0o755)
    send("m1.")
    att.onDelivery(offer(att), "answered")
    expect(readCursor(cursorFile)).toMatchObject({ seen: 2, pos: { seenEnd: size() } })
  })

  it("forgets the offers of a session whose producer is gone", () => {
    const gone = new Set<InboxOffers>()
    const registry = new OffersRegistry((offers) => ({
      deref: () => (gone.has(offers) ? undefined : offers),
    }))
    const one = registry.open("one")
    const two = registry.open("two")
    expect(registry.find("one")).toBe(one)
    gone.add(one)
    expect(registry.find("one")).toBeUndefined()
    registry.open("three")
    expect(registry.size).toBe(2)
    expect(registry.find("two")).toBe(two)
  })
})

describe("wakes", () => {
  async function ticks(count: number, run: Beat = beat): Promise<void> {
    for (let i = 0; i < count; i += 1) await tick(run)
  }

  it("sends none for mail in flight, and none after the answer", async () => {
    const att = producer()
    send("m0.")
    const block = offer(att)
    await ticks(5)
    expect(wakes).toEqual([])
    att.onDelivery(block, "answered")
    await ticks(5)
    expect(wakes).toEqual([])
    expect(notices).toBe(1)
    expect(readCursor(cursorFile)).toMatchObject({ seen: 1, woken: 1 })
  })

  for (const isRestart of [false, true]) {
    it(`sends one for released mail that no wake announced (restart: ${isRestart})`, async () => {
      const att = producer()
      send("m0.")
      const block = offer(att)
      await tick()
      expect([wakes.length, notices]).toEqual([0, 1])
      expect(readCursor(cursorFile).woken).toBe(0)
      att.onDelivery(block, "discarded")
      expect(wakes).toEqual([])
      if (isRestart) producer()
      await ticks(20, isRestart ? await restarted() : beat)
      expect([wakes.length, notices]).toEqual([1, 1])
      expect(wakes[0]).toStartWith("intercom: 1 message(s)")
      await ticks(5, await restarted())
      expect(wakes).toHaveLength(1)
    })
  }

  it("sends no second one for released mail that a wake announced", async () => {
    const att = producer()
    send("m0.")
    await tick()
    expect(wakes).toHaveLength(1)
    const block = offer(att)
    await tick()
    att.onDelivery(block, "discarded")
    await ticks(20)
    expect(wakes).toHaveLength(1)
  })

  it("counts only the new mail while other mail is in flight", async () => {
    const att = producer()
    appendFileSync(inbox, line("m0.", "interrupt"))
    const block = offer(att)
    await tick()
    send("m1.")
    await ticks(3)
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toStartWith("intercom: 1 message(s) from")
    expect(wakes[0]).not.toContain("m0.")
    // The older mail is released now, and no wake announced it.
    att.onDelivery(block, "discarded")
    await ticks(10)
    expect(wakes).toHaveLength(2)
    expect(wakes[1]).toStartWith("intercom: 2 message(s), 1 interrupt(s)")
  })

  it("sends one for mail whose turn fails 20 times", async () => {
    const att = producer()
    send("m0.")
    for (let i = 0; i < 20; i += 1) {
      const block = offer(att)
      await tick()
      att.onDelivery(block, "discarded")
      await tick()
    }
    expect(wakes).toHaveLength(1)
    expect(notices).toBe(1)
  })

  it("does not count an offer as consumption, so the waits stay", async () => {
    const att = producer()
    for (let i = 0; i < 4; i += 1) {
      send(`m${i}.`)
      await tick(beat, 5_000)
      // The mail was announced or waits. The offer is released at once.
      att.onDelivery(offer(att), "discarded")
    }
    expect(wakes).toHaveLength(3)
  })
})

describe("truncations in place", () => {
  /** A message whose line is as long as the lines of `m4.` and `m5.` together. */
  const double = (name: string): string => name + "x".repeat(Buffer.byteLength(line("m4.")))

  for (const hasBeats of [false, true]) {
    for (const receipt of ["answered", "discarded"] as const) {
      it(`loses no mail after two, with an offer between them (${receipt}, beats: ${hasBeats})`, async () => {
        const maybeBeat = async (): Promise<void> => {
          if (hasBeats) await tick()
        }
        const att = producer()
        send(...numbered(0, 3, "x".repeat(3_000)))
        att.onDelivery(offer(att), "answered")
        await maybeBeat()
        writeFileSync(inbox, line(double("m3.")))
        const oldEnd = size()
        const block = offer(att)
        writeFileSync(inbox, line("m4."))
        att.onDelivery(block, receipt)
        await maybeBeat()
        send("m5.")
        expect(size()).toBe(oldEnd)
        await maybeBeat()
        expect(names(att.toAttachment()?.text ?? "")).toEqual(["m4.", "m5."])
      })
    }
  }

  for (const check of ["receipt", "beat", "turn"]) {
    for (const receipt of ["answered", "discarded"] as const) {
      it(`resets a stored position after the end of the file (${check} first, ${receipt})`, async () => {
        const att = producer()
        send(double("m0."))
        const oldEnd = size()
        att.onDelivery(offer(att), "answered")
        send("m1.")
        const block = offer(att)
        // A turn on the empty file offers nothing, but it sees the truncation.
        writeFileSync(inbox, check === "turn" ? "" : line("m4."))
        if (check === "beat") await tick()
        if (check === "turn") expect(att.toAttachment()).toBeNull()
        att.onDelivery(block, receipt)
        if (check === "turn") send("m4.")
        send("m5.")
        expect(size()).toBe(oldEnd)
        expect(names(att.toAttachment()?.text ?? "")).toEqual(["m4.", "m5."])
      })
    }
  }

  for (const moment of ["before", "after"]) {
    it(`resets nothing when another process appends and marks ${moment} the stat`, () => {
      let isArmed = false
      const io: InboxIo = {
        read: (...args) => nodeInboxIo.read(...args),
        stat(path) {
          const old = nodeInboxIo.stat(path)
          if (!isArmed || !old) return old
          isArmed = false
          send("m8.")
          advanceCursor(cursorFile, { identity: old, seenEnd: size() })
          return moment === "before" ? nodeInboxIo.stat(path) : old
        },
      }
      const att = producer({ io })
      send("m0.")
      att.onDelivery(offer(att), "answered")
      advanceCursor(cursorFile, { read: 1 })
      const interrupted = <T>(run: () => T): T => {
        isArmed = true
        const result = run()
        expect(isArmed).toBe(false)
        expect(readCursor(cursorFile)).toMatchObject({ read: 1, pos: { seenEnd: size() } })
        return result
      }
      interrupted(() => att.toAttachment())
      for (const receipt of ["answered", "discarded"] as const) {
        send("m1.")
        const block = offer(att)
        interrupted(() => att.onDelivery(block, receipt))
      }
      const stored = readCursor(cursorFile)
      expect(interrupted(() => scanInbox(inbox, stored, { io })).reset).toBeNull()
    })
  }

  it("loses no mail when the truncated file is then replaced during an offer", () => {
    const att = producer()
    send("m0.", "m1.")
    att.onDelivery(offer(att), "answered")
    writeFileSync(inbox, line("m2."))
    const block = offer(att)
    writeFileSync(`${inbox}.new`, line("m3."))
    renameSync(`${inbox}.new`, inbox)
    att.onDelivery(block, "answered")
    expect(names(att.toAttachment()?.text ?? "")).toEqual(["m3."])
  })
})

/** A small seeded generator (mulberry32). Gives numbers from 0 to below 1. */
function seeded(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

describe("random sequences", () => {
  /**
   * Why mail can be lost after a truncation in place. `same-end`: a line ends
   * at an old position before any check, so no check sees the truncation.
   * `old-version`: there are only counts, which cannot show it.
   */
  type Limit = "same-end" | "old-version"
  type Mode = "all" | "no old version" | "append-only"

  async function runSequence(
    seed: number,
    mode: Mode = "all",
  ): Promise<{ lost: string[]; limits: Set<Limit> }> {
    const random = seeded(seed)
    const pick = (n: number): number => Math.floor(random() * n)
    let isBusy = mode === "append-only"
    const io: InboxIo = {
      read: (...args) => nodeInboxIo.read(...args),
      stat(path) {
        const stat = nodeInboxIo.stat(path)
        // Another process appends between the stat and the read.
        if (isBusy && random() < 0.1) append(1)
        return stat
      },
    }
    const options = { windowBytes: 4_000, io }
    writeFileSync(inbox, "")
    rmSync(cursorFile, { force: true })
    let rest = ""
    let run = await restarted()
    let att = producer(options)
    // Names of one length, so that the line ends of two files can be equal.
    let next = 1_000
    const limits = new Set<Limit>()
    let isTruncated = false
    const offerEnds = new Set<number>([0])
    const answered = new Set<string>()
    const pending = new Map<AttachmentTextBlock, string[]>()
    const inFile = (): string[] =>
      parseInbox(readFileSync(inbox, "utf-8")).flatMap((env) => names(env.body))
    /** The end of the last complete line, and the messages before it. */
    const complete = (): { end: number; all: string[] } => {
      const bytes = readFileSync(inbox)
      const end = bytes.lastIndexOf(0x0a) + 1
      const envelopes = parseInbox(bytes.toString("utf-8", 0, end))
      return { end, all: envelopes.flatMap((env) => names(env.body)) }
    }

    const append = (count: number): void => {
      if (rest) appendFileSync(inbox, rest)
      rest = ""
      send(...numbered(next, next + count, random() < 0.7 ? "" : "x".repeat(pick(80))))
      next += count
    }
    /** Call it before each operation that checks the file. Does it notice a truncation? */
    const beforeCheck = (by: "beat" | "offer" | "receipt"): void => {
      if (!isTruncated) return
      const bytes = readFileSync(inbox)
      const isValid = (end: number): boolean =>
        end === 0 || (end <= bytes.length && bytes[end - 1] === 0x0a)
      const covers = sessionOffers.find(cursorFile)?.coverage()
      const inFlight = [...offerEnds].filter((end) => end > 0 && covers?.(end - 1, end))
      const lastOffer = Math.max(0, ...inFlight)
      if (lastOffer > 0 && isValid(lastOffer)) limits.add("same-end")
      const { seen, woken, pos } = readCursor(cursorFile)
      if (!pos) {
        if (seen + woken > 0) limits.add("old-version")
        isTruncated = false
        return
      }
      const scanEnd = pos.skipFrom ?? pos.scanEnd
      const ends = [pos.scanEnd, pos.seenEnd ?? 0, pos.wokenEnd ?? 0]
      // Here the cursor is reset. In the other cases a later check can still see it.
      const tested = by === "beat" ? scanEnd : (pos.seenEnd ?? scanEnd)
      if (bytes.length < Math.max(...ends) || (by !== "receipt" && !isValid(tested))) {
        isTruncated = false
      } else if (ends.some((end) => end > 0 && isValid(end))) limits.add("same-end")
    }
    const nextBeat = async (): Promise<void> => {
      beforeCheck("beat")
      await tick(run)
    }
    const offerNext = (): void => {
      const taken = new Set([...pending.values()].flat())
      beforeCheck("offer")
      // Mail that arrives during the call is not in its summary.
      const before = complete().all
      const block = att.toAttachment()
      if (!block) return
      offerEnds.add(size())
      const shown = names(block.text)
      const free = before.filter((name) => !taken.has(name) && !shown.includes(name))
      // A summary with a count covers only that number, the oldest first. One
      // with an unknown count covers all mail that no other block has.
      const count = block.text.includes("Its count is not known")
        ? free.length
        : Number(/\[summary\] (\d+) more/.exec(block.text)?.[1] ?? 0)
      const unanswered = free.filter((name) => !answered.has(name))
      pending.set(block, [...shown, ...unanswered.slice(0, count)])
    }
    const settle = (outcome: "answered" | "discarded"): void => {
      const [block, covered] = [...pending][pick(pending.size)] ?? []
      if (!block || !covered) return
      pending.delete(block)
      beforeCheck("receipt")
      att.onDelivery(block, outcome)
      if (outcome === "answered") for (const name of covered) answered.add(name)
    }
    const common: (() => void | Promise<void>)[] = [
      () => append(1 + pick(4)),
      () => append(pick(40)),
      nextBeat,
      offerNext,
      offerNext,
      () => {
        // A last line with no newline yet. It can be longer than the window.
        append(0)
        const full = line(`m${next}.${random() < 0.3 ? "x".repeat(9_000) : ""}`)
        next += 1
        const cutAt = random() < 0.3 ? full.length - 1 : 1 + pick(full.length - 1)
        appendFileSync(inbox, full.slice(0, cutAt))
        rest = full.slice(cutAt)
      },
      () => {
        // The same disk can have another device number after a restart.
        const cursor = readCursor(cursorFile)
        if (cursor.pos) writeCursor(cursorFile, { ...cursor, pos: { ...cursor.pos, dev: "old" } })
      },
      () => settle("answered"),
      () => settle("discarded"),
      async () => {
        pending.clear()
        att = producer(options)
        run = await restarted()
      },
    ]
    /** Another process got an answer for all complete mail. */
    const secondWriter = (): void => {
      const identity = nodeInboxIo.stat(inbox)
      const { end, all } = complete()
      if (!identity) return
      advanceCursor(cursorFile, { identity, seenEnd: end })
      for (const name of all) answered.add(name)
    }
    const oldVersion = (): void => {
      // It shows all mail after its count at once, and drops `pos`.
      const cursor = readCursor(cursorFile)
      const all = inFile()
      if (isTruncated) limits.add("old-version")
      for (const name of all.slice(cursor.seen)) answered.add(name)
      const { woken, read } = cursor
      writeCursor(cursorFile, { seen: Math.max(cursor.seen, all.length), woken, read })
    }
    const changes: (() => void | Promise<void>)[] = [
      () => {
        // In place, at any moment, also while blocks are in flight.
        writeFileSync(inbox, "")
        rest = ""
        isTruncated = true
        append(pick(6))
      },
      async () => {
        await nextBeat()
        writeFileSync(`${inbox}.new`, "")
        renameSync(`${inbox}.new`, inbox)
        rest = ""
        append(1)
        await nextBeat()
      },
    ]
    const operations = [
      ...common,
      ...(mode === "append-only" ? [secondWriter] : changes),
      ...(mode === "no old version" ? [] : [oldVersion]),
    ]
    for (let i = 0; i < 30; i += 1) await operations[pick(operations.length)]?.()

    isBusy = false
    while (pending.size > 0) settle("discarded")
    append(1)
    for (let i = 0; i < 20; i += 1) await nextBeat()
    offerNext()
    settle("answered")
    await nextBeat()
    const all = inFile()
    const lost = all.filter((name) => !answered.has(name))
    if (limits.size === 0) {
      const { seen, woken } = readCursor(cursorFile)
      const counts = { seen: all.length, woken: all.length }
      expect({ seed, lost, seen, woken }).toEqual({ seed, lost: [], ...counts })
      expect(att.toAttachment()).toBeNull()
    }
    return { lost, limits }
  }

  it("answers or summarizes each message, and ends with exact counts", async () => {
    for (let seed = 1; seed <= 20; seed += 1) await runSequence(seed)
  })

  it("resets no cursor and loses no mail when the inbox only grows", async () => {
    const reset = spyOn(cursors, "resetCursor")
    try {
      for (let seed = 1; seed <= 20; seed += 1) await runSequence(seed, "append-only")
      expect(reset).toHaveBeenCalledTimes(0)
      // The spy sees a real reset.
      truncateSync(inbox, 0)
      producer().toAttachment()
      expect(reset).toHaveBeenCalledTimes(1)
    } finally {
      reset.mockRestore()
    }
  })
})
