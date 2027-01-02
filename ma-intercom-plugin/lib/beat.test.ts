import { describe, expect, it } from "bun:test"

import { type BeatDeps, buildSelfPresenceRecord, runBeat } from "./beat.ts"
import type { Thresholds } from "./config.ts"
import { type Cursor, type CursorMarks, ZERO_CURSOR } from "./cursors.ts"
import { buildEnvelope, type Envelope, type EnvelopeFrom } from "./envelope.ts"
import type { SelfIdentity } from "./identity.ts"
import type { InboxScan } from "./inbox-scan.ts"
import type { PresenceRecord } from "./presence.ts"
import { createWakeState } from "./wake-policy.ts"

const TH: Thresholds = { heartbeatMs: 5_000, freshMs: 20_000, staleMs: 90_000 }
const NOW = Date.parse("2026-06-13T12:00:00.000Z")
const SELF: SelfIdentity = {
  sid: "self-1",
  short: "self-1".slice(0, 6),
  pid: 10,
  host: "h",
  model: "m",
  agentVersion: "0.1.0",
  computerId: "cid-self",
}
const PEER_FROM: EnvelopeFrom = {
  sid: "peer-2",
  short: "peer-2".slice(0, 6),
  pid: 20,
  host: "h",
  cwd: "/p",
  model: "m",
}

function msg(kind: Envelope["kind"], body: string): Envelope {
  return buildEnvelope({ from: PEER_FROM, to: SELF.sid, scope: SELF.sid, kind, body, nowMs: NOW })
}

/** A scan of the whole fake inbox, in which each message has one byte. */
function fakeScan(inbox: readonly Envelope[], cursor: Cursor): InboxScan {
  const end = inbox.length
  const items = inbox.map((env, i) => ({ env, start: i, end: i + 1 }))
  return {
    fresh: items.slice(cursor.woken),
    reset: null,
    marks: { ...cursor },
    range: { start: 0, startCount: 0, end, count: end, lineEnd: end },
    oversized: [],
  }
}

/** Build BeatDeps with capturing fakes. */
function harness(opts: { inbox?: Envelope[]; cursor?: Cursor; presence?: PresenceRecord[] }) {
  const published: PresenceRecord[] = []
  const injected: { channel: string; payload: unknown }[] = []
  let written: CursorMarks | null = null
  const deps: BeatDeps = {
    self: SELF,
    state: { phase: "busy", activity: "doing x", cwd: "/work", projectRoot: "/work" },
    startedAt: new Date(NOW - 60_000).toISOString(),
    nowMs: NOW,
    thresholds: TH,
    probe: { now: NOW, pidAlive: () => true, host: "h" },
    publish: (rec) => published.push(rec),
    readAllPresence: () => opts.presence ?? [],
    readMyCursor: () => opts.cursor ?? ZERO_CURSOR,
    scanMyInbox: (cursor) => fakeScan(opts.inbox ?? [], cursor),
    resetMyCursor: () => {},
    writeMyCursor: (c) => {
      written = c
    },
    wakeState: createWakeState(),
    emit: (channel, payload) => injected.push({ channel, payload }),
  }
  return {
    deps,
    published,
    injected,
    get written() {
      return written
    },
  }
}

describe("buildSelfPresenceRecord", () => {
  it("captures identity + state + timestamps", () => {
    const rec = buildSelfPresenceRecord(
      SELF,
      { phase: "busy", activity: "x", cwd: "/w", projectRoot: "/w" },
      "started",
      "now",
    )
    expect(rec.sid).toBe("self-1")
    expect(rec.pid).toBe(10)
    expect(rec.phase).toBe("busy")
    expect(rec.ts).toBe("now")
    expect(rec.startedAt).toBe("started")
  })
})

describe("runBeat — presence publish", () => {
  it("always publishes my presence record", () => {
    const h = harness({})
    runBeat(h.deps)
    expect(h.published.length).toBe(1)
    expect(h.published[0]?.sid).toBe("self-1")
  })
})

describe("runBeat — wake channel", () => {
  it("injects prompt.inject when a message arrives past the woken cursor", () => {
    const h = harness({ inbox: [msg("message", "hello")] })
    const res = runBeat(h.deps)
    expect(res.woke).toBe(1)
    expect(h.injected.length).toBe(1)
    expect(h.injected[0]?.channel).toBe("prompt.inject")
    const payload = h.injected[0]?.payload as { text: string; source: string }
    expect(payload.source).toBe("intercom")
    expect(payload.text).toContain("message")
    // advances woken to the full inbox length
    expect(h.written).toEqual({ seen: 0, woken: 1, read: 0, wokenEnd: 1 })
  })

  it("injects for an interrupt and surfaces it in the text", () => {
    const h = harness({ inbox: [msg("interrupt", "stop now")] })
    const res = runBeat(h.deps)
    expect(res.woke).toBe(1)
    const payload = h.injected[0]?.payload as { text: string }
    expect(payload.text).toContain("interrupt")
    expect(payload.text).toContain("stop now")
  })

  it("does not re-wake for messages already past the woken cursor", () => {
    const h = harness({ inbox: [msg("message", "old")], cursor: { seen: 1, woken: 1, read: 0 } })
    const res = runBeat(h.deps)
    expect(res.woke).toBe(0)
    expect(h.injected.length).toBe(0)
  })

  it("wakes for all fresh messages regardless of kind", () => {
    const h = harness({ inbox: [msg("message", "a"), msg("message", "b")], cursor: ZERO_CURSOR })
    const res = runBeat(h.deps)
    expect(res.woke).toBe(2)
    const payload = h.injected[0]?.payload as { text: string }
    expect(payload.text).toContain("2 message(s)")
  })
})

describe("runBeat — cursor writes", () => {
  it("resets the cursor first, then wakes, then writes the next cursor", () => {
    const h = harness({})
    const calls: string[] = []
    runBeat({
      ...h.deps,
      scanMyInbox: (cursor) => ({
        ...fakeScan([msg("message", "a")], cursor),
        reset: { dev: "1", ino: "2" },
      }),
      resetMyCursor: () => calls.push("reset"),
      emit: () => calls.push("emit"),
      writeMyCursor: () => calls.push("write"),
    })
    expect(calls).toEqual(["reset", "emit", "write"])
  })

  it("does not move `woken` when the wake fails, so the next beat tries again", () => {
    const h = harness({ inbox: [msg("message", "a")] })
    const res = runBeat({
      ...h.deps,
      emit: () => {
        throw new Error("no bus")
      },
    })
    expect(res.woke).toBe(0)
    expect(h.written).toEqual({ seen: 0, woken: 0, read: 0 })
  })
})

describe("wake text", () => {
  const wakeText = (inbox: Envelope[]): string => {
    const h = harness({ inbox })
    runBeat(h.deps)
    const payload = h.injected[0]?.payload as { text: string } | undefined
    return payload?.text ?? ""
  }

  it("leads with total count and names interrupts when present", () => {
    const text = wakeText([msg("message", "p"), msg("interrupt", "i")])
    expect(text.startsWith("intercom: 2 message(s), 1 interrupt(s)")).toBe(true)
    expect(text).toContain("i")
  })
  it("points at the inbox attachment and names the sender, without forging the tag", () => {
    const text = wakeText([msg("message", "p")])
    expect(text).toContain("intercom: 1 message(s)")
    expect(text).toContain("intercom-inbox attachment")
    // It must NOT contain a live `<ma::` framing sequence (that would let a peer
    // forge runtime framing into the woken session's injected prompt).
    expect(text).not.toContain("<ma::")
    expect(text).toContain("peer-2".slice(0, 6))
  })
})
