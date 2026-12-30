/**
 * Tests for the arrival-notice renderers. These lock the bug fix: the human
 * terminal surface must NOT html-escape peer text (the `&lt;/&gt;` regression),
 * while still stripping smuggled escape/control sequences.
 *
 * @module lib/render.test
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { TEST_TERMINAL_KIT } from "../../scripts/ui/test-terminal-kit.ts"
import setup from "../ui/setup.ts"

import type { Envelope } from "./envelope.ts"
import type { Liveness } from "./liveness.ts"
import type { PresenceRecord } from "./presence.ts"
import {
  arrivalLabel,
  type InspectBundle,
  peerLabel,
  peerLabelDisplay,
  renderArrivalLines,
  renderArrivalText,
  renderFooter,
  renderInspectText,
  renderRosterDisplay,
  renderRosterText,
  renderSendDisplay,
  renderSendHeader,
  toArrivalNotice,
  toArrivalNotices,
} from "./render.ts"
import type { RosterCounts, RosterRow } from "./roster.ts"
import { slots } from "./style-slots.ts"

// The display tests below check styled bytes: install the test kit (S41).
beforeAll(() => setup({ tui: { kit: TEST_TERMINAL_KIT } } as UiSetupContext))
afterAll(() => slots.reset())

/** Strip ANSI SGR so assertions read against plain text. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI for assertions.
const noAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "")

function env(over: Partial<Envelope> = {}): Envelope {
  return {
    id: "id-1",
    kind: "message",
    body: "hello",
    ts: "2026-06-25T13:00:04.805Z",
    from: { sid: "s-aaaaaa", short: "aaaaaa", model: "opus", cwd: "/x/proj" },
    to: "bbbbbb",
    scope: "bbbbbb",
    ...over,
  } as Envelope
}

describe("renderFooter", () => {
  const counts: RosterCounts = { total: 3, online: 0, busy: 1, idle: 1, other: 1 }
  const noPeers: RosterCounts = { total: 0, online: 0, busy: 0, idle: 0, other: 0 }

  test("shows the local title after the roster counts on the same line", () => {
    const title = "  Fix \x1b[31mthe\x1b[0m\nfooter  "
    const footer = renderFooter(counts, title) ?? ""
    expect(noAnsi(footer)).toBe("⇆ intercom · 2 online · 1 busy · 1 gone · Fix the footer")
    expect(footer).not.toContain("\x1b[31m")
  })

  test("omits the title separator when there is no saved title", () => {
    expect(noAnsi(renderFooter(counts, " \n ") ?? "")).toBe(
      "⇆ intercom · 2 online · 1 busy · 1 gone",
    )
    expect(renderFooter(noPeers)).toBeNull()
  })

  test("still shows a saved title when there are no reachable peers", () => {
    expect(noAnsi(renderFooter(noPeers, "Fix the footer") ?? "")).toBe(
      "⇆ intercom · 0 online · Fix the footer",
    )
  })

  // The title is faint: SGR 2 (the `dim` style) around the text, closed with
  // SGR 22 at the end of the line. The test kit writes these exact bytes.
  const faint = (s: string): string => `\x1b[2m${s}\x1b[22m`

  test("paints the title faint, last on the line", () => {
    expect((renderFooter(counts, "Fix the footer") ?? "").endsWith(faint("Fix the footer"))).toBe(
      true,
    )
  })

  test("paints the title faint when there are no reachable peers", () => {
    expect((renderFooter(noPeers, "Fix the footer") ?? "").endsWith(faint("Fix the footer"))).toBe(
      true,
    )
  })

  test("a title cannot end the faint style early or start another style", () => {
    // The escape sequences go away before the style is added.
    const footer = renderFooter(counts, "Fix\x1b[22m the \x1b[1mfooter\x1b[0m") ?? ""
    expect(footer.endsWith(faint("Fix the footer"))).toBe(true)
    expect(footer.slice(footer.lastIndexOf("\x1b[2mFix"))).toBe(faint("Fix the footer"))
  })

  test("the other segments keep their own styles (only the title is new)", () => {
    const withTitle = renderFooter(counts, "Fix the footer") ?? ""
    const without = renderFooter(counts) ?? ""
    // The title adds one separator and one faint block. Nothing else changes.
    expect(withTitle.startsWith(without)).toBe(true)
    expect(withTitle.slice(without.length)).toBe(`\x1b[2m · \x1b[22m${faint("Fix the footer")}`)
  })
})

describe("arrivalLabel", () => {
  test("singular vs plural", () => {
    expect(arrivalLabel(1)).toBe("1 new message")
    expect(arrivalLabel(3)).toBe("3 new messages")
  })
})

describe("peerLabel", () => {
  test("Name (short) when named, short alone when not", () => {
    expect(peerLabel("c3c85e2d", "Sergio")).toBe("Sergio (c3c85e2d)")
    expect(peerLabel("c3c85e2d")).toBe("c3c85e2d")
    expect(peerLabel("c3c85e2d", "")).toBe("c3c85e2d")
    expect(peerLabel("", "Sergio")).toBe("Sergio")
  })

  test("display form keeps short dimmed in parens", () => {
    const out = noAnsi(peerLabelDisplay("c3c85e2d", "Sergio"))
    expect(out).toBe("Sergio (c3c85e2d)")
  })
})

describe("renderSendHeader / renderSendDisplay", () => {
  test("send header is destination only (no 'message' word)", () => {
    const h = noAnsi(
      renderSendHeader({
        kind: "message",
        scope: "c3c85e2d",
        delivered: [{ short: "c3c85e2d", sid: "c3c85e2d-full", name: "Sergio" }],
        body: "hi",
      }),
    )
    expect(h).toBe("→ Sergio (c3c85e2d)")
    expect(h).not.toContain("message")
    expect(h).not.toContain("◇")
  })

  test("interrupt keeps urgency word, still destination-first", () => {
    const h = noAnsi(
      renderSendHeader({
        kind: "interrupt",
        scope: "c3c85e2d",
        delivered: [{ short: "c3c85e2d", sid: "x", name: "Sergio" }],
        body: "stop",
      }),
    )
    expect(h).toContain("interrupt")
    expect(h).toContain("→")
    expect(h).toContain("Sergio (c3c85e2d)")
    expect(h).not.toContain("message")
  })

  test("send display is the body only (no recipient glyph), trailing pad only", () => {
    const d = noAnsi(
      renderSendDisplay({
        kind: "message",
        scope: "c3c85e2d",
        delivered: [{ short: "c3c85e2d", sid: "x" }],
        body: "hello there",
      }),
    )
    // Host already draws a blank │ after the header — no leading pad.
    expect(d.startsWith("\n")).toBe(false)
    expect(d.startsWith("hello there")).toBe(true)
    expect(d.endsWith("\n")).toBe(true)
    expect(d).not.toContain("◇")
    expect(d).not.toContain("c3c85e2d")
  })

  test("broadcast header shows scope + peer count", () => {
    const h = noAnsi(
      renderSendHeader({
        kind: "message",
        scope: "all",
        delivered: [
          { short: "aaaa", sid: "a" },
          { short: "bbbb", sid: "b" },
        ],
        body: "hi all",
      }),
    )
    expect(h).toContain("→")
    expect(h).toContain("all")
    expect(h).toContain("2 peers")
  })
})

describe("renderArrivalLines (human terminal)", () => {
  test("does NOT html-escape angle brackets in the body (the &lt; bug)", () => {
    const lines = renderArrivalLines(env({ body: "use <ma::foo> and a < b > c" })).map(noAnsi)
    const joined = lines.join("\n")
    expect(joined).toContain("use <ma::foo> and a < b > c")
    expect(joined).not.toContain("&lt;")
    expect(joined).not.toContain("&gt;")
    expect(joined).not.toContain("‹ma::")
  })

  test("returns bare rows: no box frame glyphs (host owns chrome)", () => {
    const lines = renderArrivalLines(env())
    for (const l of lines) {
      expect(l).not.toContain("╭")
      expect(l).not.toContain("│")
      expect(l).not.toContain("╰")
    }
  })

  test("strips smuggled ANSI/control sequences from peer body", () => {
    const evil = "safe\x1b[31mRED\x1b[0m\x1b]0;title\x07tail"
    const out = noAnsi(renderArrivalLines(env({ body: evil })).join("\n"))
    expect(out).toContain("safe")
    expect(out).toContain("RED")
    expect(out).toContain("tail")
    expect(out).not.toContain("\x1b")
    expect(out).not.toContain("\x07")
  })

  test("body is message text only — who/when live in header/footer", () => {
    const lines = renderArrivalLines(
      env({
        kind: "interrupt",
        body: "hi from sergio",
        from: {
          sid: "s-aaaaaa",
          short: "aaaaaa",
          model: "opus",
          cwd: "/x/proj",
          pid: 1,
          host: "h",
          name: "Sergio",
        },
      }),
    ).map(noAnsi)
    expect(lines).toEqual(["hi from sergio"])
  })
})

describe("renderArrivalLines bare-row contract (host frames per-row)", () => {
  // The host's renderCommandNoticeBlock prefixes a "│ " gutter to EACH row it
  // receives and wraps to terminal width itself. That only holds if every row we
  // hand it is a single physical line: an embedded "\n" would slip past the
  // per-row gutter and tear the frame (the row after the newline gets no gutter).
  // And we must never emit our own frame glyphs — the host owns the chrome.

  test("every row is a single physical line (no embedded newline)", () => {
    const rows = renderArrivalLines(env({ body: "line one\nline two\nline three" }))
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect(r).not.toContain("\n")
      expect(r).not.toContain("\r")
    }
  })

  test("a multi-line body is split into one row per source line", () => {
    const rows = renderArrivalLines(env({ body: "a\nb\nc" })).map(noAnsi)
    expect(rows).toEqual(["a", "b", "c"])
  })

  test("no row carries a frame glyph (╭ │ ╰) — host draws the box", () => {
    const rows = renderArrivalLines(env({ kind: "interrupt", body: "x\ny" }))
    for (const r of rows) {
      expect(r).not.toContain("╭")
      expect(r).not.toContain("│")
      expect(r).not.toContain("╰")
    }
  })

  test("a very long unbreakable token stays one row (host hard-breaks at render)", () => {
    // The plugin must NOT pre-wrap: it can't know the reader's width. A 200-char
    // path with no spaces stays a single row here; the host wordWrap hard-breaks
    // it (and re-gutters each fragment) at paint time.
    const longTok = `/Users/x/${"a".repeat(200)}/sid.blobs/id.raw`
    const rows = renderArrivalLines(env({ body: longTok }))
    const bodyRows = rows.filter((r) => noAnsi(r).includes("a".repeat(50)))
    expect(bodyRows.length).toBe(1)
    expect(bodyRows[0]).not.toContain("\n")
  })
})

describe("toArrivalNotice (the notification.emit payload contract)", () => {
  test("assembles the full payload: source, framed block, plain text", () => {
    const e = env({
      body: "hi",
      from: {
        sid: "s-aaaaaa",
        short: "aaaaaa",
        model: "opus",
        cwd: "/x/proj",
        pid: 1,
        host: "h",
        name: "Sergio",
      },
    })
    const n = toArrivalNotice(e)
    expect(n.source).toBe("intercom")
    expect(n.block.icon).toBe("↓")
    expect(n.block.title).toBe("Intercom") // capitalized, survives host coerceNoticeBlock drop-guard
    expect(n.block.info).toBe("from Sergio (aaaaaa)")
    expect(n.block.footer).toBe("opus")
    expect(n.block.timestamp).toBe("13:00:04")
    expect(n.block.color).toBe("magenta") // real host palette key, not the gold fallback
    expect(n.block.body).toEqual(["hi"])
    expect(n.text).toBe(renderArrivalText(e))
  })

  test("block.body is message-only and carries no frame glyphs (host owns chrome)", () => {
    const n = toArrivalNotice(env({ kind: "interrupt", body: "a\nb" }))
    expect(n.block.body).toEqual(["a", "b"])
    for (const r of n.block.body) {
      expect(r).not.toContain("╭")
      expect(r).not.toContain("│")
      expect(r).not.toContain("╰")
      expect(r).not.toContain("\n")
    }
  })

  test("interrupt puts palette-red urgency in the title; info stays from-who only", () => {
    const irq = toArrivalNotice(
      env({
        kind: "interrupt",
        from: { ...env().from, short: "aaaaaa", name: "Sergio" },
      }),
    )
    expect(irq.block.info).toBe("from Sergio (aaaaaa)")
    // Title carries the red word (host dims info, so red would wash out there).
    expect(noAnsi(irq.block.title)).toBe("Intercom interrupt")
    expect(irq.block.title).not.toBe(noAnsi(irq.block.title)) // has ANSI
    expect(irq.block.title).toContain("interrupt")
  })

  test("toArrivalNotices emits one toast per envelope", () => {
    const notices = toArrivalNotices([
      env({ id: "a", from: { ...env().from, short: "aaaaaa", name: "Sergio" } }),
      env({ id: "b", from: { ...env().from, short: "bbbbbb", name: "Karen" } }),
    ])
    expect(notices).toHaveLength(2)
    expect(notices[0]!.block.info).toBe("from Sergio (aaaaaa)")
    expect(notices[1]!.block.info).toBe("from Karen (bbbbbb)")
  })
})

describe("renderArrivalText (persistence)", () => {
  test("plain, no ANSI, no html-escape, carries who + body", () => {
    const text = renderArrivalText(
      env({
        body: "x < y",
        from: { ...env().from, short: "aaaaaa", name: "Sergio", model: "opus" },
      }),
    )
    expect(text).toBe(noAnsi(text)) // already plain
    expect(text).toContain("from Sergio (aaaaaa)")
    expect(text).toContain("x < y")
    expect(text).toContain("opus")
    expect(text).not.toContain("&lt;")
  })
})

describe("renderInspectText — name line", () => {
  function rec(over: Partial<PresenceRecord> = {}): PresenceRecord {
    return {
      v: 1,
      sid: "d08087c1-0000-4000-8000-9d5cfe726adf",
      short: "d08087c1",
      pid: 69701,
      host: "host.local",
      ts: "2026-06-26T23:50:02.000Z",
      startedAt: "2026-06-26T23:50:00.000Z",
      agentVersion: "0.1.0",
      model: "claude-opus-4-8",
      cwd: "/Users/user/Projects/minimal-agent",
      projectRoot: "/Users/user/Projects/minimal-agent",
      phase: "idle",
      activity: null,
      ...over,
    }
  }
  const liveness: Liveness = {
    status: "online",
    phase: "idle",
    pid: 69701,
    since: "2026-06-26T23:50:00.000Z",
    ageMs: 1000,
  }

  test("header uses Name (short) when set, with sid on its own line", () => {
    const out = renderInspectText({ record: rec({ name: "Camila" }), liveness } as InspectBundle)
    expect(out).toContain("Peer Camila (d08087c1)")
    expect(out).toContain("  sid: d08087c1-0000-4000-8000-9d5cfe726adf")
    expect(out.indexOf("Peer Camila")).toBeLessThan(out.indexOf("  liveness:"))
  })

  test("header is short alone when the peer carries no name", () => {
    const out = renderInspectText({ record: rec(), liveness } as InspectBundle)
    expect(out).toContain("Peer d08087c1")
    expect(out).not.toContain("Peer d08087c1 (")
    expect(out).toContain("  sid:")
  })
})

describe("renderRoster — agent name in the list", () => {
  function rec(over: Partial<PresenceRecord> = {}): PresenceRecord {
    return {
      v: 1,
      sid: "d08087c1-0000-4000-8000-9d5cfe726adf",
      short: "d08087c1",
      pid: 69701,
      host: "host.local",
      ts: "2026-06-26T23:50:02.000Z",
      startedAt: "2026-06-26T23:50:00.000Z",
      agentVersion: "0.1.0",
      model: "claude-opus-4-8",
      cwd: "/Users/user/Projects/minimal-agent",
      projectRoot: "/Users/user/Projects/minimal-agent",
      phase: "idle",
      activity: null,
      ...over,
    }
  }
  function row(over: Partial<PresenceRecord> = {}): RosterRow {
    return {
      record: rec(over),
      liveness: {
        status: "online",
        phase: "idle",
        pid: 69701,
        since: "2026-06-26T23:50:00.000Z",
        ageMs: 1000,
      },
      isSelf: false,
      isRemote: false,
    }
  }
  const counts: RosterCounts = { total: 1, online: 0, busy: 0, idle: 1, other: 0 }

  test("text roster shows Name (short) when set", () => {
    const out = renderRosterText([row({ name: "Jerry" })], counts)
    expect(out).toContain(`Jerry (d08087c1)`)
  })

  test("text roster is short alone when the peer is unnamed", () => {
    const out = noAnsi(renderRosterText([row()], counts))
    expect(out).toContain("d08087c1")
    expect(out).not.toContain("Jerry")
    expect(out).not.toContain(`"`)
  })

  test("display roster shows Name (short) when set", () => {
    const out = noAnsi(renderRosterDisplay([row({ name: "Jerry" })]))
    expect(out).toContain(`Jerry (d08087c1)`)
  })

  test("display roster reads the live width and reserves room for the frame", () => {
    const rows = [row({ activity: "x".repeat(200) })]
    expect(renderRosterDisplay(rows)).toBe(renderRosterDisplay(rows, 94))
    let columns = 50
    const tui = {
      kit: TEST_TERMINAL_KIT,
      get columns() {
        return columns
      },
    }
    try {
      setup({ tui } as UiSetupContext)
      expect(renderRosterDisplay(rows)).toBe(renderRosterDisplay(rows, 44))
      columns = 72
      expect(renderRosterDisplay(rows)).toBe(renderRosterDisplay(rows, 66))
    } finally {
      setup({ tui: { kit: TEST_TERMINAL_KIT } } as UiSetupContext)
    }
  })

  test("display roster aligns columns and never wraps past the width", () => {
    const rows: RosterRow[] = [
      row({ name: "Rachel", short: "a59f47bf", activity: "x".repeat(200) }),
      { ...row({ name: "Amy", short: "fe1ba0f2", cwd: "/u/app" }), isSelf: true },
      row({ name: "Kyle", short: "b4879aa5", cwd: "/u/web-home", model: "m" }),
    ]
    const width = 80
    const lines = noAnsi(renderRosterDisplay(rows, width))
      .split("\n")
      .filter((l) => l.length > 0)
    expect(lines).toHaveLength(3)
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(width)
    // The status and model columns start at the same cell on every row.
    const statusCols = lines.map((l) => l.indexOf("idle"))
    expect(new Set(statusCols).size).toBe(1)
    const modelCols = [
      lines[0]!.indexOf("claude"),
      lines[1]!.indexOf("claude"),
      lines[2]!.indexOf(" m ") + 1,
    ]
    expect(new Set(modelCols).size).toBe(1)
    // The first column has no extra indent (the host frame owns the gutter).
    for (const l of lines) expect(l.startsWith("●")).toBe(true)
    expect(lines[0]).toContain("…")
  })
})
