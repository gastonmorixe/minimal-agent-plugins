import { describe, expect, test } from "bun:test"

import { classify, isPlain, PROGRESS } from "../__fixtures__/osc-host.ts"

import { initialFacts, step } from "./machine.ts"
import {
  alertOf,
  encodeNotification,
  NOTIFICATION_MAX_BYTES,
  type NotificationCode,
  notificationId,
  notificationRule,
  notificationText,
  wantsNotifications,
} from "./notify.ts"
import type { Facts, MachineEvent } from "./types.ts"

const CODES: NotificationCode[] = [9, 99, 777]
const size = (code: number, payload: string): number =>
  Buffer.byteLength(`\x1b]${code};${payload}\x1b\\`, "utf8")
const textOf = (payload: string): string =>
  Buffer.from(payload.slice(payload.indexOf(";") + 1), "base64").toString("utf8")

describe("vectors of SPEC 7.5", () => {
  const PLAIN = { title: "Minimal Agent", body: "Needs your answer" }
  const VECTORS: [number, NotificationCode, typeof PLAIN, number, string, number][] = [
    [38, 9, { ...PLAIN, body: "4;1;50" }, 0, "Minimal Agent: 4;1;50", 27],
    [39, 777, { ...PLAIN, body: "a;b" }, 0, "notify;Minimal Agent;a,b", 32],
    [61, 99, PLAIN, 0, "i=ma:d=0:e=1:o=unfocused:p=title;TWluaW1hbCBBZ2VudA==", 60],
    [62, 99, PLAIN, 1, "i=ma:d=1:e=1:o=unfocused:p=body;TmVlZHMgeW91ciBhbnN3ZXI=", 63],
    [63, 9, notificationText("Juan", PLAIN.body), 0, "Minimal Agent, Juan: Needs your answer", 44],
    [64, 777, notificationText("Juan", "Finished"), 0, "notify;Minimal Agent, Juan;Finished", 43],
  ]
  test.each(VECTORS)("vector %d", (_id, code, text, index, payload, bytes) => {
    const payloads = encodeNotification(code, text, "ma")
    expect(payloads).toHaveLength(code === 99 ? 2 : 1)
    expect(payloads[index]).toBe(payload)
    expect(size(code, payload)).toBe(bytes)
    expect(classify(code, payload)).toBe("event")
  })
})

describe("which terminal gets a notification", () => {
  const probe = (name: string | null, status: string | null = null, settled = true) => ({
    settled,
    name,
    status,
  })

  test.each([
    ["kitty(0.49.0)", 99, 6_000],
    ["ghostty 1.3.0", 777, 6_000],
    ["WezTerm 20240203-110809", 777, 60_000],
    ["iTerm2 3.7.4", 9, 60_000],
  ])("%s", (name, code, doneMs) => {
    expect(notificationRule(probe(name))).toMatchObject({ code, doneMs, attentionMs: 6_000 })
    expect(notificationRule(probe(name, "?"))).toBeNull()
    expect(notificationRule(probe(name, ""))).toBeNull()
    expect(notificationRule(probe(name, null, false))).toBeNull()
  })

  test.each([null, "", "tmux 3.8b", "xterm.js(5.5.0)", "Konsole 24", "not kitty"])(
    "%j gets none",
    (name) => {
      expect(notificationRule(probe(name))).toBeNull()
    },
  )

  test("the settings", () => {
    expect(wantsNotifications({ notifications: "auto", signal: "auto" })).toBe(true)
    expect(wantsNotifications({ notifications: "auto", signal: "progress" })).toBe(true)
    expect(wantsNotifications({ notifications: "auto", signal: "status" })).toBe(false)
    expect(wantsNotifications({ notifications: "off", signal: "auto" })).toBe(false)
  })
})

describe("the key of an alert", () => {
  const run = (facts: Facts, ...events: MachineEvent[]): Facts => {
    let next = facts
    for (const event of events) next = step(next, event, event.type === "tick" ? Infinity : 0)
    return next
  }
  const open = (waitId: string): MachineEvent => ({
    type: "wait",
    state: "open",
    waitId,
    kind: "question",
  })
  const turn = (workId: number, payload: unknown): MachineEvent[] => [
    { type: "work", state: "active", workId },
    { type: "turnEnd", payload },
    { type: "work", state: "idle", workId },
    { type: "tick" },
  ]

  test("rest, work and a neutral end give no alert", () => {
    const start = initialFacts()
    expect(alertOf(start)).toBeNull()
    expect(alertOf(run(start, { type: "work", state: "active", workId: 1 }))).toBeNull()
    expect(alertOf(run(start, ...turn(1, { ok: true })))).toBeNull()
  })

  test("a wait: the id of the first one", () => {
    const facts = run(
      initialFacts(),
      { type: "work", state: "active", workId: 1 },
      open("a"),
      open("b"),
    )
    expect(alertOf(facts)).toMatchObject({ key: "a", view: { state: "blocked" } })
  })

  test("a result: two equal errors have two keys, and upkeep keeps the key", () => {
    const failed = { ok: false, outcome: "failed" }
    const one = run(initialFacts(), ...turn(1, failed))
    const upkeep = run(one, ...turn(2, { ok: true, source: "cron:x" }))
    const two = run(one, ...turn(2, failed))
    expect(alertOf(one)?.view.state).toBe("error")
    expect(alertOf(upkeep)?.key).toBe(alertOf(one)?.key ?? "")
    expect(alertOf(two)?.view).toEqual(alertOf(one)?.view as never)
    expect(alertOf(two)?.key).not.toBe(alertOf(one)?.key)
  })
})

describe("hostile agent names", () => {
  const NAMES: [string, string][] = [
    ["a;b", "Minimal Agent, a,b"],
    ["4;1;50", "Minimal Agent, 4,1,50"],
    ["a\x1b]52;c;QUJD\x07b", "Minimal Agent, ab"],
    ["a\x1b\\\x1b]9;4;1;50\x1b\\b", "Minimal Agent, ab"],
    ["a\u202eb\u2066c", "Minimal Agent, abc"],
    ["a\r\nb\u009b2Jc", "Minimal Agent, a bc"],
    ["a\ud800b", "Minimal Agent, a\ufffdb"],
    ["\u{1f468}\u200d\u{1f4bb}", "Minimal Agent, \u{1f468}\u200d\u{1f4bb}"],
    ["\x1b[31m \u200b", "Minimal Agent"],
    ["\u200d\u200c", "Minimal Agent"],
    ["", "Minimal Agent"],
  ]
  test.each(NAMES)("%j", (name, title) => {
    const text = notificationText(name, "Finished")
    expect(text).toEqual({ title, body: "Finished" })
    for (const code of CODES) {
      for (const payload of encodeNotification(code, text, "ma")) {
        expect(classify(code, payload)).toBe("event")
        expect(payload).not.toMatch(PROGRESS)
        expect(payload.startsWith("4;")).toBe(false)
      }
    }
  })

  test("a very long name or text stays below the limits", () => {
    const text = notificationText("\u{1f600}".repeat(5_000), "\u65e5".repeat(5_000))
    expect(Buffer.byteLength(text.title)).toBeLessThanOrEqual(NOTIFICATION_MAX_BYTES.title)
    expect(Buffer.byteLength(text.body)).toBeLessThanOrEqual(NOTIFICATION_MAX_BYTES.body)
    for (const code of CODES) {
      for (const payload of encodeNotification(code, text, "ma")) {
        expect(classify(code, payload)).toBe("event")
      }
    }
    expect(encodeNotification(99, text, "ma").map(textOf).every(isPlain)).toBe(true)
  })
})

test.each([
  [undefined, "ma"],
  [null, "ma"],
  ["", "ma"],
  ["e529bcdc-b0ba-4e5b", "ma-e529bcdc"],
  ["a:b;c=d\x1b", "ma-abcd"],
])("the id of the session %j", (sid, id) => {
  expect(notificationId(sid)).toBe(id)
  const [title = ""] = encodeNotification(99, { title: "T", body: "B" }, notificationId(sid))
  expect(classify(99, title)).toBe("event")
})
