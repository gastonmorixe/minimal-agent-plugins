import { afterEach, describe, expect, it } from "bun:test"

import { toBeatNotice } from "./arrival-notice.ts"
import { buildEnvelope, type Envelope } from "./envelope.ts"
import { slots } from "./style-slots.ts"

afterEach(() => slots.reset())

function mail(
  body: string,
  kind: Envelope["kind"] = "message",
  from: { short?: string; name?: string } = {},
): Envelope {
  const sender = { sid: "p", short: "peer-2", pid: 2, host: "h", cwd: "/p", model: "m" }
  const nowMs = Date.parse("2026-06-13T12:00:00.000Z")
  return buildEnvelope({ from: { ...sender, ...from }, to: "s", scope: "s", kind, body, nowMs })
}

const LONG_LINE = { start: 120, bytes: 9_000_000, complete: true }

describe("toBeatNotice", () => {
  it("gives nothing for a beat with no news", () => {
    expect(toBeatNotice([], [])).toBeNull()
  })

  it("summarizes several messages with at most 5 senders", () => {
    const fresh = Array.from({ length: 200 }, (_, i) =>
      mail(`body ${i}`, "message", { short: `s${i % 8}`, name: `N${i % 8}` }),
    )
    const notice = toBeatNotice(fresh, [])
    expect(notice?.block.title).toBe("Intercom")
    expect(notice?.text).toBe(
      [
        "↓ Intercom · 200 new messages · 12:00:00",
        "  from N0 (s0), N1 (s1), N2 (s2), N3 (s3), N4 (s4) and 3 more",
        "  Latest from N7 (s7): body 199",
      ].join("\n"),
    )
  })

  it("shows one row for each of 2 to 5 messages", () => {
    slots.styles.red = (text) => `<red>${text}</red>`
    const fresh = [mail("a\nb"), mail("stop", "interrupt", { name: "Ann" }), mail("z".repeat(300))]
    const notice = toBeatNotice(fresh, [])
    expect(notice?.block.title).toBe("Intercom <red>interrupt</red>")
    expect(notice?.block.body[1]).toBe("<red>interrupt</red> Ann (peer-2): stop")
    expect(notice?.text).toBe(
      [
        "↓ Intercom interrupt · 3 new messages · 12:00:00",
        "  peer-2: a b",
        "  interrupt Ann (peer-2): stop",
        `  peer-2: ${"z".repeat(200)}…`,
      ].join("\n"),
    )
  })

  it("prefers an interrupt in the summary of more than 5 messages", () => {
    slots.styles.red = (text) => `<red>${text}</red>`
    const stop = mail("stop", "interrupt", { name: "Ann" })
    const notice = toBeatNotice(
      [mail("a"), stop, ...Array.from({ length: 4 }, () => mail("c"))],
      [],
    )
    expect(notice?.block.body).toContain("<red>1 interrupt</red>")
    expect(notice?.text).toEndWith("  1 interrupt\n  Latest interrupt from Ann (peer-2): stop")
  })

  it("accepts a time only as HH:MM:SS", () => {
    for (const ts of ["2026-06-13Tab:cd:ef.000Z", "2026-06-13T99:00:00.000Z", "x"]) {
      const bad = { ...mail("a"), ts }
      for (const fresh of [[bad], [bad, bad], Array.from({ length: 6 }, () => bad)]) {
        expect(toBeatNotice(fresh, [])?.block.timestamp).toBeUndefined()
      }
    }
  })

  it("removes terminal escapes and clips each peer field", () => {
    const attack = `\x1b[31mred\x07\n${"z".repeat(5_000)}`
    const notice = toBeatNotice(
      [mail("a"), mail(attack, "message", { short: attack, name: attack })],
      [],
    )
    expect(notice?.text).not.toContain("\x1b")
    expect(notice?.text.split("\n")).toHaveLength(3)
    expect(notice?.text.length).toBeLessThan(700)
  })

  it("shows a skipped line alone, or in the notice for the new mail", () => {
    const note = "  Skipped a malformed inbox line at byte 120: 9000000 bytes, too long to read."
    expect(toBeatNotice([], [LONG_LINE])?.text).toBe(`↓ Intercom · inbox problem\n${note}`)
    const both = toBeatNotice([mail("hello")], [LONG_LINE])
    expect(both?.text).toEndWith(`\n${note}`)
    expect(both?.block.body).toEqual(["hello", note.trim()])
  })
})
