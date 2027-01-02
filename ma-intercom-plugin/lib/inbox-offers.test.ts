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

import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test"

import { pluginSideband } from "../../tests/support/sideband.ts"
import beat from "../handlers/beat.ts"
import { InboxAttachment, type InboxAttachmentOptions } from "../handlers/inbox_attachment.ts"

import { readCursor, writeCursor } from "./cursors.ts"
import { buildEnvelope, type Envelope, parseInbox, serializeEnvelope } from "./envelope.ts"
import type { AttachmentTextBlock } from "./host-types.ts"
import { type InboxOffers, OffersRegistry } from "./inbox-offers.ts"
import { type InboxIo, nodeInboxIo } from "./inbox-reader.ts"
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
  async function runSequence(seed: number): Promise<void> {
    const random = seeded(seed)
    const pick = (n: number): number => Math.floor(random() * n)
    const options = { windowBytes: 4_000 }
    writeFileSync(inbox, "")
    rmSync(cursorFile, { force: true })
    let run = await restarted()
    let att = producer(options)
    let next = 0
    const answered = new Set<string>()
    const pending = new Map<AttachmentTextBlock, string[]>()
    const inFile = (): string[] => names(readFileSync(inbox, "utf-8"))

    const append = (count: number): void => {
      send(...numbered(next, next + count, "x".repeat(pick(80))))
      next += count
    }
    const offerNext = (): void => {
      const taken = new Set([...pending.values()].flat())
      const block = att.toAttachment()
      if (!block) return
      // A summary names all mail that no other block has.
      const all = block.text.includes("[summary]") ? inFile() : names(block.text)
      pending.set(
        block,
        all.filter((name) => !taken.has(name)),
      )
    }
    const settle = (outcome: "answered" | "discarded"): void => {
      const [block, covered] = [...pending][pick(pending.size)] ?? []
      if (!block || !covered) return
      pending.delete(block)
      att.onDelivery(block, outcome)
      if (outcome === "answered") for (const name of covered) answered.add(name)
    }
    const operations: (() => void | Promise<void>)[] = [
      () => append(1 + pick(4)),
      () => append(pick(40)),
      () => tick(run),
      offerNext,
      offerNext,
      () => settle("answered"),
      () => settle("discarded"),
      async () => {
        pending.clear()
        att = producer(options)
        run = await restarted()
      },
      () => {
        // An old version shows all mail after its count at once, and drops `pos`.
        const cursor = readCursor(cursorFile)
        const all = inFile()
        for (const name of all.slice(cursor.seen)) answered.add(name)
        const { woken, read } = cursor
        writeCursor(cursorFile, { seen: Math.max(cursor.seen, all.length), woken, read })
      },
      async () => {
        await tick(run)
        writeFileSync(`${inbox}.new`, "")
        renameSync(`${inbox}.new`, inbox)
        pending.clear()
        append(1)
        await tick(run)
      },
    ]
    for (let i = 0; i < 30; i += 1) await operations[pick(operations.length)]?.()

    while (pending.size > 0) settle("discarded")
    append(1)
    for (let i = 0; i < 20; i += 1) await tick(run)
    offerNext()
    settle("answered")
    await tick(run)
    const all = inFile()
    const { seen, woken } = readCursor(cursorFile)
    expect({ seed, lost: all.filter((name) => !answered.has(name)), seen, woken }).toEqual({
      seed,
      lost: [],
      seen: all.length,
      woken: all.length,
    })
    expect(att.toAttachment()).toBeNull()
  }

  it("answers or summarizes each message, and ends with exact counts", async () => {
    for (let seed = 1; seed <= 20; seed += 1) await runSequence(seed)
  })
})
