/**
 * The numbers are those of the vectors in SPEC 7.2. Vectors 48 and 49 belong
 * to the runtime, and 33 to 39 to the notifications. The host sends vector 10,
 * the `clear` record.
 */

import { createHash } from "node:crypto"

import { describe, expect, test } from "bun:test"

import type { StatusRecord } from "./encode.ts"
import { CRASH_STATUS, encodeProgress, encodeStatus, encodeTitle } from "./encode.ts"
import { initialFacts, step, view } from "./machine.ts"
import type { MachineEvent, StatusState, StatusView } from "./types.ts"

/** The frame that the host makes. */
const frame = (code: number, payload: string): string => `\x1b]${code};${payload}\x1b\\`
const size = (text: string): number => Buffer.byteLength(text, "utf8")
const WORKING = "state=working:app=minimal-agent"

describe("OSC 7501", () => {
  const VECTORS: [number, StatusRecord, string, number][] = [
    [1, { state: "idle" }, "state=idle:app=minimal-agent", 37],
    [2, { state: "working", msg: "Running Bash" }, `${WORKING}:msg=UnVubmluZyBCYXNo`, 61],
    [
      7,
      { state: "blocked", kind: "question", msg: "Waiting for your answer" },
      "state=blocked:kind=question:app=minimal-agent:msg=V2FpdGluZyBmb3IgeW91ciBhbnN3ZXI=",
      91,
    ],
    [
      8,
      { state: "blocked", kind: "permission", msg: "Approve Bash?" },
      "state=blocked:kind=permission:app=minimal-agent:msg=QXBwcm92ZSBCYXNoPw==",
      81,
    ],
    [
      9,
      { state: "error", msg: "Turn failed" },
      "state=error:app=minimal-agent:msg=VHVybiBmYWlsZWQ=",
      59,
    ],
  ]
  test.each(VECTORS)("vector %d", (_id, record, payload, bytes) => {
    expect(encodeStatus(record)).toBe(payload)
    expect(size(frame(7501, payload))).toBe(bytes)
  })

  const HOSTILE: [number, string, string, number][] = [
    [15, "ok\x1b]52;c;QUJD\x07 done", ":msg=b2sgZG9uZQ==", 57],
    [16, "a\u009b2Jb", ":msg=YWI=", 49],
    [17, "a\r\nb\tc", ":msg=YSBiIGM=", 53],
    [18, "abc\u202etxt.exe", ":msg=YWJjdHh0LmV4ZQ==", 61],
    [19, "x\ud800y", ":msg=eO+/vXk=", 53],
    [20, "\x1b[31m\x07", "", 40],
    [21, "\u{1f468}\u200d\u{1f4bb} ok", ":msg=8J+RqOKAjfCfkrsgb2s=", 65],
    [22, "x:state=done", ":msg=eDpzdGF0ZT1kb25l", 61],
  ]
  test.each(HOSTILE)("vector %d: hostile text", (_id, msg, middle, bytes) => {
    const payload = encodeStatus({ state: "working", msg })
    expect(payload).toBe(`${WORKING}${middle}`)
    expect(size(frame(7501, payload))).toBe(bytes)
  })

  const LIMITS: [number, string, number, string][] = [
    [23, "a".repeat(2_048), 2_048, "123c434f249f6c61"],
    [24, "a".repeat(2_049), 2_048, "e757b53f0f9cc153"],
    [25, "\u{1f600}".repeat(600), 2_047, "cd3ed068a907c096"],
  ]
  test.each(LIMITS)("vector %d: the limit of the text", (_id, msg, decoded, sha) => {
    const payload = encodeStatus({ state: "working", msg })
    const base64 = payload.slice(payload.indexOf(":msg=") + 5)
    expect(Buffer.from(base64, "base64").length).toBe(decoded)
    expect(base64.length).toBe(2_732)
    const full = frame(7501, payload)
    expect(size(full)).toBe(2_777)
    expect(createHash("sha256").update(full).digest("hex").slice(0, 16)).toBe(sha)
  })

  /** The view comes from the machine, so this also tests the fixed texts. */
  const end = (payload: unknown): MachineEvent[] => [
    { type: "work", state: "active", workId: 1 },
    { type: "turnEnd", payload },
    { type: "work", state: "idle", workId: 1 },
    { type: "tick" },
  ]
  const start: MachineEvent = { type: "work", state: "active", workId: 1 }
  const question: MachineEvent = { type: "wait", state: "open", waitId: "a", kind: "question" }
  const app = "app=minimal-agent"
  const FIXED: [number, MachineEvent[], string, number][] = [
    [50, [], `state=idle:${app}:msg=UmVhZHk=`, 50],
    [51, end({ ok: true }), `state=idle:${app}:msg=VHVybiBlbmRlZA==`, 58],
    [52, [start], `state=working:${app}:msg=V29ya2luZw==`, 57],
    [
      53,
      [{ type: "background", source: "a", waking: 1 }],
      `state=working:${app}:msg=V2FpdGluZyBmb3IgMSBiYWNrZ3JvdW5kIHRhc2s=`,
      85,
    ],
    [54, [start, question], `state=blocked:kind=question:${app}:msg=TmVlZHMgeW91ciBhbnN3ZXI=`, 83],
    [
      55,
      end({ ok: true, outcome: "completed", stopReason: "end_turn" }),
      `state=done:${app}:msg=RmluaXNoZWQ=`,
      54,
    ],
    [56, end({ ok: false }), `state=error:${app}:msg=U3RvcHBlZCB3aXRoIGFuIGVycm9y`, 71],
    [
      57,
      end({ ok: true, outcome: "truncated" }),
      `state=error:${app}:msg=U3RvcHBlZCBiZWZvcmUgdGhlIHJlcGx5IHdhcyBjb21wbGV0ZQ==`,
      95,
    ],
    [
      58,
      end({ ok: true, outcome: "completed", stopReason: "refusal" }),
      `state=error:${app}:msg=U3RvcHBlZCBieSB0aGUgcHJvdmlkZXI=`,
      75,
    ],
    [
      59,
      end({ ok: true, outcome: "completed", stopReason: null }),
      `state=error:${app}:msg=RW5kZWQsIGNoZWNrIHRoZSByZXN1bHQ=`,
      75,
    ],
  ]
  test.each(FIXED)("vector %d: a view of the machine", (_id, events, payload, bytes) => {
    let facts = initialFacts()
    for (const [at, event] of events.entries()) facts = step(facts, event, at * 2_000)
    expect(encodeStatus(view(facts))).toBe(payload)
    expect(size(frame(7501, payload))).toBe(bytes)
  })

  test("vector 60: the crash record", () => {
    expect(CRASH_STATUS).toBe("state=error:app=minimal-agent:msg=Q2xvc2VkIHVuZXhwZWN0ZWRseQ==")
    expect(size(frame(7501, CRASH_STATUS))).toBe(71)
  })

  test("kind is only in a blocked record", () => {
    const record: StatusView = { state: "working", kind: "auth", msg: "" }
    expect(encodeStatus(record)).toBe(WORKING)
  })
})

describe("OSC 9;4", () => {
  const ROWS: [StatusState, string, string][] = [
    ["working", "4;3;0", "4;3;1"],
    ["blocked", "4;4;100", "4;4;99"],
    ["error", "4;2;100", "4;2;100"],
    ["idle", "4;0;0", "4;0;0"],
    ["done", "4;0;0", "4;0;0"],
  ]
  test.each(ROWS)("%s", (state, plain, alternate) => {
    expect(encodeProgress(state)).toBe(plain)
    expect(encodeProgress(state, true)).toBe(alternate)
  })
})

describe("OSC 0", () => {
  const VECTORS: [number, string, string | null, number][] = [
    [29, "Fix\x1b\\\x1b]52;c;QUJD\x07 bug", "Fix bug", 13],
    [30, "a\x07b", "ab", 8],
    [31, "\x1b[0m", null, 0],
    [32, "A\u00f1o \u65e5\u672c", "A\u00f1o \u65e5\u672c", 17],
  ]
  test.each(VECTORS)("vector %d", (_id, input, expected, bytes) => {
    const payload = encodeTitle(input)
    expect(payload).toBe(expected)
    expect(payload === null ? 0 : size(frame(2, payload))).toBe(bytes)
  })

  test("the limit is 256 bytes", () => {
    expect(encodeTitle("a".repeat(256))).toBe("a".repeat(256))
    expect(encodeTitle("a".repeat(257))).toBe(`${"a".repeat(253)}\u2026`)
  })
})
