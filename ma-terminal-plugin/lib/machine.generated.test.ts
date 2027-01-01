/**
 * 500 generated sequences with a fixed seed. The generator makes correct
 * lifecycles, then moves, repeats and drops events.
 *
 * Two checks run after each step. The invariants of `design-test.md` section
 * 4 use only the history of the events. The reference model uses labels from
 * the generator, and not the reader of the payload.
 */

import { describe, expect, test } from "bun:test"

import { APP_ID, encodeProgress, encodeStatus } from "./encode.ts"
import { initialFacts, step, view } from "./machine.ts"
import type { Facts, MachineEvent, StatusState, StatusView } from "./types.ts"

const SEED = 20_261_231
const SEQUENCES = 500

type Label = "done" | "error" | "idle"
interface Item {
  event: MachineEvent
  /** Time before the event. */
  after: number
  /** For a turn end: the correct result. */
  label?: Label
  /** For a turn end: a good end of upkeep. */
  upkeep?: boolean
}
type Step = typeof step

/** mulberry32: small, and the same on each machine. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const ENDS: [Record<string, unknown>, Label][] = [
  [{ ok: true, outcome: "completed", stopReason: "end_turn" }, "done"],
  [{ ok: true, outcome: "completed", stopReason: "stop_sequence" }, "done"],
  [{ ok: true, outcome: "completed", stopReason: "tool_use" }, "done"],
  [{ ok: true, outcome: "completed" }, "idle"],
  [{ ok: true, outcome: "completed", stopReason: "refusal" }, "error"],
  [{ ok: true, outcome: "completed", stopReason: null }, "error"],
  [{ ok: true, outcome: "truncated", stopReason: "end_turn" }, "error"],
  [{ ok: false, outcome: "failed" }, "error"],
  [{ ok: false, outcome: "waiting" }, "error"],
  [{ ok: true, outcome: "new_outcome", stopReason: "end_turn" }, "error"],
  [{ ok: false, aborted: true, outcome: "truncated" }, "idle"],
  [{ ok: true }, "idle"],
  [{ ok: false }, "error"],
]
const SOURCES = [undefined, undefined, undefined, "intercom", "cron:a", "memory-summary"]

function generate(seed: number): Item[] {
  const next = random(seed)
  const int = (max: number): number => Math.floor(next() * max)
  const pick = <T>(list: readonly T[]): T => list[int(list.length)] as T
  const chance = (p: number): boolean => next() < p
  const gap = (): number => pick([0, 0, 1, 100, 249, 250, 1_000, 1_499, 1_500, 5_000, 120_000])

  const items: Item[] = []
  const add = (event: MachineEvent, more: Partial<Item> = {}): void => {
    items.push({ event, after: gap(), ...more })
  }
  const background = (): void =>
    add({ type: "background", source: pick(["sub-agents", "jobs"]), waking: pick([0, 0, 1, 2]) })
  let waits = 0

  const turns = 1 + int(5)
  for (let workId = 1; workId <= turns; workId += 1) {
    if (chance(0.4)) add({ type: "edit" })
    if (chance(0.5)) add({ type: "submit" })
    add({ type: "work", state: "active", workId })
    for (let i = int(4); i > 0; i -= 1) {
      const kind = int(5)
      if (kind === 0) background()
      else if (kind === 1) add({ type: "submit" })
      else if (kind === 2) add({ type: "tick" })
      else {
        waits += 1
        const wait = {
          type: "wait",
          waitId: `w${waits}`,
          kind: pick(["question", "auth", "x"]),
        } as const
        add({ ...wait, state: "open" })
        if (chance(0.8)) add({ ...wait, state: "closed" })
      }
    }
    if (chance(0.85)) {
      const [payload, label] = pick(ENDS)
      const source = pick(SOURCES)
      const good = label === "done" || (payload.ok === true && payload.outcome === undefined)
      const upkeep = good && source !== undefined && source !== "intercom"
      add({ type: "turnEnd", payload: { ...payload, source } }, { label, upkeep, after: int(50) })
    }
    add({ type: "work", state: "idle", workId })
    if (chance(0.4)) background()
    if (chance(0.3)) add({ type: "edit" })
  }

  // Faults: move, repeat or drop an event.
  for (let i = int(4); i > 0; i -= 1) {
    const at = int(items.length)
    const item = items[at] as Item
    const fault = int(3)
    if (fault === 0) items.splice(at, 1)
    else if (fault === 1) items.splice(at, 0, { ...item })
    else items.splice(int(items.length), 0, ...items.splice(at, 1))
    if (items.length === 0) break
  }

  // A last correct lifecycle closes work whose end was dropped.
  if (chance(0.5)) {
    add({ type: "work", state: "active", workId: turns + 1 })
    add({ type: "work", state: "idle", workId: turns + 1 })
  }
  return items
}

/** The reference model: one result with a label, and not two stored views. */
class Model {
  work: number | null = null
  submitted = false
  waits = new Set<string>()
  background = new Map<string, number>()
  end: { label: Label; quick: boolean; shown: boolean } | null = null
  hold: number | null = null

  get count(): number {
    return [...this.background.values()].reduce((sum, n) => sum + n, 0)
  }

  apply({ event, label, upkeep }: Item, now: number): void {
    const atRest = this.work === null && this.hold === null
    switch (event.type) {
      case "work":
        if (event.state === "active") {
          if (this.work !== event.workId) this.waits.clear()
          this.work = event.workId
          this.submitted = false
          this.hold = null
        } else if (this.work === event.workId) {
          this.work = null
          this.waits.clear()
          this.hold = now + (this.end === null || this.end.shown || this.end.quick ? 250 : 1_500)
        }
        return
      case "wait":
        if (event.state === "closed") this.waits.delete(event.waitId)
        else if (this.work !== null) this.waits.add(event.waitId)
        return
      case "background": {
        const before = this.count
        this.background.set(event.source, event.waking)
        const ended = before > 0 && this.count === 0
        if (ended && atRest && this.expected(before) !== "error") this.hold = now + 1_500
        return
      }
      case "turnEnd":
        if (this.work !== null && label !== undefined && !(upkeep === true && !this.submitted)) {
          const { aborted } = event.payload as { aborted?: boolean }
          this.end = { label, quick: aborted === true, shown: false }
        }
        return
      case "edit":
      case "submit":
        if (this.end?.shown === true && this.end.label !== "idle") this.end = null
        if (event.type === "submit" && atRest && this.end?.shown === false) this.end = null
        if (event.type === "submit" && this.work !== null) this.submitted = true
        return
      case "tick":
        if (this.hold === null || now < this.hold) return
        this.hold = null
        if (this.end !== null && (this.end.label === "error" || this.count === 0)) {
          this.end.shown = true
        }
    }
  }

  expected(count = this.count): StatusState {
    if (this.work !== null) return this.waits.size > 0 ? "blocked" : "working"
    if (this.hold !== null) return "working"
    const label = this.end?.shown === true ? this.end.label : "idle"
    return label !== "error" && count > 0 ? "working" : label
  }
}

/** Invariants 6, 7 and 10: limits, full record, and agreement of the two signals. */
function checkRecord(shown: StatusView): string | null {
  const record = encodeStatus(shown)
  const keys = new Map(record.split(":").map((pair) => pair.split(/=(.*)/s) as [string, string]))
  const msg = Buffer.from(keys.get("msg") ?? "", "base64").toString("utf8")
  if (record.length > 4_000) return "6: the record is too long"
  if (msg !== shown.msg || /[\x00-\x1f\x7f-\x9f]/.test(msg)) return "6: the text is not clean"
  if (keys.get("state") !== shown.state || keys.get("app") !== APP_ID) return "7: not a full record"
  if (keys.has("kind") && shown.state !== "blocked") return "7: kind without blocked"
  const bar = { working: "3", blocked: "4", error: "2", idle: "0", done: "0" }[shown.state]
  return encodeProgress(shown.state).split(";")[1] === bar ? null : "10: the signals disagree"
}

/** Run one sequence. Gives the first broken rule, or null. */
function check(items: readonly Item[], machine: Step): string | null {
  const model = new Model()
  let facts: Facts = initialFacts()
  let now = 0
  let active: number | null = null
  let lastEnd: Label | undefined

  const apply = (item: Item): string | null => {
    const before = structuredClone(facts)
    const previous = facts
    facts = machine(facts, item.event, now)
    if (!Bun.deepEquals(previous, before)) return "step changed its input"
    model.apply(item, now)
    const { event } = item
    if (event.type === "work") {
      if (event.state === "active") active = event.workId
      else if (event.workId === active) active = null
    }
    if (event.type === "turnEnd" && active !== null && item.upkeep !== true) lastEnd = item.label
    if (event.type === "turnEnd" && active !== null && item.upkeep === true && facts.submitted) {
      lastEnd = item.label
    }

    const shown = view(facts)
    const { state } = shown
    if (active !== null && state !== "working" && state !== "blocked") return "2: a gap in working"
    if (state === "blocked" && (active === null || facts.waits.size === 0)) {
      return "1: blocked with no work or no wait"
    }
    if (state === "done" && lastEnd !== "done") return "4: done with no clean end"
    if (state === "done" && model.count > 0) return "4: done with background work"
    if (facts.holdUntil !== null && facts.holdUntil - now > 1_500) return "the hold is too long"
    if (state !== model.expected()) return `the model expects ${model.expected()}, not ${state}`
    return checkRecord(shown)
  }

  /** Send the ticks that a timer sends, 3 ms late. */
  const advance = (ms: number): string | null => {
    const until = now + ms
    while (facts.holdUntil !== null && facts.holdUntil + 3 <= until) {
      now = facts.holdUntil + 3
      const broken = apply({ event: { type: "tick" }, after: 0 })
      if (broken !== null) return broken
      if (facts.holdUntil !== null && facts.holdUntil <= now) return "a tick did not end the hold"
    }
    now = until
    return null
  }

  for (const [index, item] of items.entries()) {
    const broken = advance(item.after) ?? apply(item)
    if (broken !== null) return `step ${index}: ${broken}`
  }
  const broken = advance(2_000)
  if (broken !== null) return `at the end: ${broken}`
  if (active !== null) return null
  // Invariants 1 and 11, at rest only.
  if (facts.holdUntil !== null) return "at the end: 11: a timer runs at rest"
  const { state } = view(facts)
  return model.count === 0 && (state === "working" || state === "blocked")
    ? `at the end: 1: ${state} with no work`
    : null
}

/** Run all sequences. A failure gives the seed and the sequence. */
function runAll(machine: Step): void {
  for (let i = 0; i < SEQUENCES; i += 1) {
    const seed = SEED + i
    const items = generate(seed)
    const broken = check(items, machine)
    if (broken !== null) {
      const lines = items.map((item, at) => `  ${at}: +${item.after} ${JSON.stringify(item.event)}`)
      throw new Error(`seed ${seed}: ${broken}\n${lines.join("\n")}`)
    }
  }
}

describe("generated sequences", () => {
  test(`${SEQUENCES} sequences keep each invariant`, () => {
    runAll(step)
  })

  test("the sequences reach each state and each event type", () => {
    const states = new Set<string>()
    const events = new Set<string>()
    for (let i = 0; i < SEQUENCES; i += 1) {
      runOne(SEED + i, states, events)
    }
    expect([...states].toSorted()).toEqual(["blocked", "done", "error", "idle", "working"])
    expect([...events].toSorted()).toEqual([
      "background",
      "edit",
      "submit",
      "tick",
      "turnEnd",
      "wait",
      "work",
    ])
  })

  test("the same seed gives the same sequence", () => {
    expect(generate(SEED)).toEqual(generate(SEED))
    expect(generate(SEED)).not.toEqual(generate(SEED + 1))
  })

  /** Each fault is one broken rule of the machine. The generator must find it. */
  const FAULTS: [string, Step][] = [
    [
      "work idle with a different id ends the work",
      (f, e, now) =>
        e.type === "work" && e.state === "idle" && f.workId !== null
          ? step(f, { ...e, workId: f.workId }, now)
          : step(f, e, now),
    ],
    [
      "the work has no hold",
      (f, e, now) => {
        const next = step(f, e, now)
        return e.type === "work" && e.state === "idle"
          ? step(next, { type: "tick" }, now + 9_999)
          : next
      },
    ],
    [
      "the waits stay after the work",
      (f, e, now) => {
        const next = step(f, e, now)
        return e.type === "work" ? { ...next, waits: f.waits } : next
      },
    ],
    [
      "a submit during work does not count",
      (f, e, now) => ({
        ...step(f, e, now),
        submitted: false,
      }),
    ],
    [
      "done shows while background work runs",
      (f, e, now) =>
        e.type === "tick"
          ? { ...step({ ...f, waking: new Map() }, e, now), waking: f.waking }
          : step(f, e, now),
    ],
    [
      "an edit drops the pending end",
      (f, e, now) => (e.type === "edit" ? { ...step(f, e, now), pending: null } : step(f, e, now)),
    ],
    [
      "each ok: true is a success",
      (f, e, now) =>
        e.type === "turnEnd" && (e.payload as { ok?: unknown }).ok === true
          ? step(
              f,
              {
                type: "turnEnd",
                payload: { ok: true, outcome: "completed", stopReason: "end_turn" },
              },
              now,
            )
          : step(f, e, now),
    ],
  ]
  test.each(FAULTS)("finds the fault: %s", (_name, broken) => {
    expect(() => runAll(broken)).toThrow(/^seed \d+: [\s\S]+\n {2}0: \+\d+ \{"type"/)
  })
})

/** Collect the states and the event types of one sequence. */
function runOne(seed: number, states: Set<string>, events: Set<string>): void {
  check(generate(seed), (facts, event, now) => {
    const next = step(facts, event, now)
    states.add(view(next).state)
    events.add(event.type)
    return next
  })
}
