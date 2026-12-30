/**
 * End-to-end-ish integration tests for the slash-menu plugin.
 *
 * These tests wire the real handlers (handlers/on_key.ts and
 * handlers/on_buffer_changed.ts) to a minimal fake of the
 * HookHandlerContext / EventHandlerContext shapes the loader
 * provides. The FSM, scoring, rendering, and effect-application all
 * run as they would in production.
 *
 * The host-side footer painter is mocked as a closure that captures
 * every editor.footer.set emit. Assertions are made against those
 * captured payloads.
 *
 * Each test calls _resetForTests() to discard the singleton state.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { TEST_TERMINAL_KIT } from "../scripts/ui/test-terminal-kit.ts"

import onBufferChanged from "./handlers/on_buffer_changed.ts"
import onKey from "./handlers/on_key.ts"
import type { CommandInfo, EventHandlerContext, HookHandlerContext } from "./lib/host-types.ts"
import { stripSgr } from "./lib/palette.ts"
import { _resetForTests, _setSkillsForTests, getFsmState } from "./lib/state.ts"
import { slots } from "./lib/style-slots.ts"
import type { Item } from "./lib/types.ts"
import setup from "./ui/setup.ts"

it("reads the host width on open and after a resize", async () => {
  const tui = { kit: TEST_TERMINAL_KIT, columns: 42 }
  setup({ tui } as UiSetupContext)
  try {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/", cursor: { row: 0, col: 1 } }))
    expect(Bun.stringWidth(footerEmits.at(-1)!.lines.at(-2)!)).toBe(41)
    tui.columns = 65
    onKey(keyPayload("ArrowDown", "/"), hookCtx)
    expect(Bun.stringWidth(footerEmits.at(-1)!.lines.at(-2)!)).toBe(64)
  } finally {
    tui.columns = 100
    slots.reset()
  }
})

/** Hermetic skill fixtures — CI has no ~/.agents/skills. */
const FIXTURE_SKILLS: Item[] = [
  {
    slug: "swiftui-pro",
    description: "SwiftUI patterns",
    category: "skl",
    payload: { skillPath: "/fixture/swiftui-pro/SKILL.md" },
  },
  {
    slug: "swiftui-liquid-glass",
    description: "Liquid glass materials",
    category: "skl",
    payload: { skillPath: "/fixture/swiftui-liquid-glass/SKILL.md" },
  },
  {
    slug: "swift-concurrency-expert",
    description: "Swift concurrency",
    category: "skl",
    payload: { skillPath: "/fixture/swift-concurrency-expert/SKILL.md" },
  },
]

beforeEach(() => {
  _resetForTests()
  _setSkillsForTests(FIXTURE_SKILLS)
})

afterEach(() => {
  _resetForTests()
})

/** Registered commands the fake host exposes via ctx.listCommands(). */
const COMMANDS: CommandInfo[] = [
  { name: "config", summary: "Edit minimal-agent settings interactively", pluginId: "config" },
  { name: "memory", summary: "manage saved memories", pluginId: "memory" },
  { name: "tasks", summary: "show task list", pluginId: "tasks" },
  { name: "help", summary: "list shortcuts & commands", pluginId: "core" },
]

interface FootSet {
  channel: string
  lines: string[]
}

function mkCtx(): {
  hookCtx: HookHandlerContext
  eventCtx: <P>(payload: P) => EventHandlerContext<P>
  footerEmits: FootSet[]
  commandRuns: string[]
  styleEmits: { start: number; end: number; style: string }[][]
} {
  const footerEmits: FootSet[] = []
  const commandRuns: string[] = []
  const styleEmits: { start: number; end: number; style: string }[][] = []
  const emit = (channel: string, payload?: unknown): void => {
    if (channel === "editor.footer.set" && typeof payload === "object" && payload !== null) {
      const p = payload as { lines?: unknown }
      if (Array.isArray(p.lines)) {
        footerEmits.push({ ...p, channel, lines: p.lines as string[] })
      }
    }
    if (channel === "command.run" && typeof payload === "object" && payload !== null) {
      const p = payload as { line?: unknown }
      if (typeof p.line === "string") commandRuns.push(p.line)
    }
    if (channel === "editor.buffer.styles" && typeof payload === "object" && payload !== null) {
      const p = payload as { spans?: unknown }
      if (Array.isArray(p.spans))
        styleEmits.push(p.spans as { start: number; end: number; style: string }[])
    }
  }
  const listCommands = (): CommandInfo[] => COMMANDS
  const hookCtx: HookHandlerContext = {
    channel: "editor.key",
    packageDir: process.cwd(),
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    abort: new AbortController().signal,
    priority: 70,
    emit,
    listCommands,
    stderr: process.stderr,
  }
  const eventCtx = <P>(payload: P): EventHandlerContext<P> => ({
    event: "editor.buffer.changed",
    payload,
    packageDir: process.cwd(),
    cwd: process.cwd(),
    env: { ...process.env } as Record<string, string>,
    emit,
    listCommands,
    abort: new AbortController().signal,
    stderr: process.stderr,
  })
  return { hookCtx, eventCtx, footerEmits, commandRuns, styleEmits }
}

function keyPayload(key: string, buffer = "", col = buffer.length) {
  return {
    key,
    buffer,
    cursor: {
      row: 0,
      col,
      visualRow: 0,
      rowsInLogicalLine: 1,
      totalLines: 1,
    },
    result: {} as { halt?: boolean; buffer?: string; cursor?: { row: number; col: number } },
  }
}

describe("integration — menu activation", () => {
  it.each(["/", "$"])("adds display data for %s on open, move and clear", async (sigil) => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload(sigil, sigil), hookCtx)
    await onBufferChanged(eventCtx({ text: sigil, cursor: { row: 0, col: 1 } }))
    onKey(keyPayload("ArrowDown", sigil), hookCtx)
    expect(footerEmits).toHaveLength(2)
    for (const [selected, footer] of footerEmits.entries()) {
      expect(footer).toMatchObject({
        source: "slash-menu",
        completion: {
          selected,
          maxRows: 5,
          rows: expect.arrayContaining([
            { id: "skl:swiftui-pro", label: `${sigil}swiftui-pro`, hint: "SwiftUI patterns" },
          ]),
        },
      })
      expect(footer.lines.length).toBeGreaterThan(0)
      expect(JSON.stringify(footer)).not.toContain("/fixture/")
    }
    onKey(keyPayload("Escape", sigil), hookCtx)
    expect(footerEmits.at(-1)).toMatchObject({ source: "slash-menu", lines: [] })
  })

  it("shows an empty result and clears on buffer change", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("$", "$"), hookCtx)
    await onBufferChanged(eventCtx({ text: "$zzz", cursor: { row: 0, col: 4 } }))
    expect(footerEmits.at(-1)).toMatchObject({
      completion: {
        rows: [],
        selected: 0,
        empty: "No matches",
        actions: [{ key: "Esc", verb: "close" }],
      },
    })
    await onBufferChanged(eventCtx({ text: "", cursor: { row: 0, col: 0 } }))
    expect(footerEmits.at(-1)).toMatchObject({ source: "slash-menu", lines: [] })
  })

  it.each(["/", "$"])("ignores claimed %s keys and a restored buffer", async (sigil) => {
    const { eventCtx, footerEmits, hookCtx, commandRuns } = mkCtx()
    const typed = keyPayload(sigil, sigil)
    typed.result.halt = true
    onKey(typed, hookCtx)
    const restored = sigil === "/" ? "/config" : "$swiftui-pro"
    await onBufferChanged(eventCtx({ text: restored, cursor: { row: 0, col: restored.length } }))
    expect(getFsmState().kind).toBe("closed")
    expect(footerEmits).toHaveLength(0)

    onKey(keyPayload(sigil, sigil), hookCtx)
    await onBufferChanged(eventCtx({ text: restored, cursor: { row: 0, col: restored.length } }))
    expect(getFsmState().kind).toBe("open")
    const enter = keyPayload("Enter", restored)
    enter.result.halt = true
    onKey(enter, hookCtx)
    expect(enter.result).toEqual({ halt: true })
    expect(commandRuns).toHaveLength(0)
    expect(footerEmits).toHaveLength(1)
  })

  it("resets an open menu and ignores triggers during history edits", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    const buffer = { text: "/config", cursor: { row: 0, col: 7 } }
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx(buffer))
    expect(getFsmState().kind).toBe("open")
    await onBufferChanged(eventCtx({ ...buffer, suppressCompletions: true }))
    expect(getFsmState().kind).toBe("closed")
    expect(footerEmits.at(-1)).toMatchObject({ source: "slash-menu", lines: [] })
    onKey({ ...keyPayload("/", "/"), suppressCompletions: true }, hookCtx)
    await onBufferChanged(eventCtx(buffer))
    expect(getFsmState().kind).toBe("closed")
  })

  it("typing slash opens the menu and paints the footer", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/", cursor: { row: 0, col: 1 } }))
    expect(getFsmState().kind).toBe("open")
    expect(footerEmits.length).toBe(1)
    expect(footerEmits[0]!.lines.length).toBeGreaterThan(0)
  })

  it("typing slash mid-prompt opens without a pasted-slash flicker", async () => {
    const { hookCtx, eventCtx, footerEmits } = mkCtx()
    const slash = keyPayload("/", "explain /", 9)
    onKey(slash, hookCtx)
    await onBufferChanged(eventCtx({ text: "explain /conf", cursor: { row: 0, col: 13 } }))
    expect(getFsmState().kind).toBe("open")
    expect(footerEmits.length).toBe(1)

    _resetForTests()
    await onBufferChanged(eventCtx({ text: "pasted /conf", cursor: { row: 0, col: 12 } }))
    expect(getFsmState().kind).toBe("closed")
  })

  it("styles partial and completed matching slash tokens in the input", async () => {
    const { eventCtx, styleEmits } = mkCtx()
    await onBufferChanged(eventCtx({ text: "explain /conf", cursor: { row: 0, col: 13 } }))
    expect(styleEmits.at(-1)).toHaveLength(1)
    expect(styleEmits.at(-1)?.[0]).toMatchObject({ start: 8, end: 13 })

    await onBufferChanged(eventCtx({ text: "explain /config", cursor: { row: 0, col: 15 } }))
    expect(styleEmits.at(-1)?.[0]).toMatchObject({ start: 8, end: 15 })
  })

  it("typing slash-conf opens with config selected at top", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/conf", cursor: { row: 0, col: 5 } }))
    const lines = footerEmits[footerEmits.length - 1]!.lines
    const visible = lines.map(stripSgr).join("\n")
    expect(visible).toContain("/config")
  })

  it("typing dollar opens scoped to skills only", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("$", "$"), hookCtx)
    await onBufferChanged(eventCtx({ text: "$", cursor: { row: 0, col: 1 } }))
    const lines = footerEmits[footerEmits.length - 1]!.lines.map(stripSgr)
    // Item rows have a $ sigil prefix somewhere on the line (after the
    // selection-arrow + category-icon gutter). Action slugs would use /
    // and never share the $ menu.
    const itemRows = lines.filter((l) => /\$[a-zA-Z]/.test(l))
    expect(itemRows.length).toBeGreaterThan(0)
    for (const row of itemRows) {
      expect(row).not.toMatch(/\/config|\/memory|\/tasks|\/help/)
    }
  })

  it("non-trigger buffer does NOT open the menu", async () => {
    const { eventCtx, footerEmits } = mkCtx()
    await onBufferChanged(eventCtx({ text: "hello", cursor: { row: 0, col: 5 } }))
    expect(getFsmState().kind).toBe("closed")
    expect(footerEmits.length).toBe(0)
  })

  it("trailing space closes an open menu", async () => {
    const { eventCtx, footerEmits, hookCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/config", cursor: { row: 0, col: 7 } }))
    expect(getFsmState().kind).toBe("open")
    await onBufferChanged(eventCtx({ text: "/config ", cursor: { row: 0, col: 8 } }))
    expect(getFsmState().kind).toBe("closed")
    expect(footerEmits[footerEmits.length - 1]!.lines).toEqual([])
  })
})

describe("integration — navigation while open", () => {
  it("ArrowDown moves selection and re-emits footer; halts key", async () => {
    const { hookCtx, eventCtx, footerEmits } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/", cursor: { row: 0, col: 1 } }))
    const initialFooter = footerEmits.length
    const payload = keyPayload("ArrowDown", "/")
    onKey(payload, hookCtx)
    expect(payload.result.halt).toBe(true)
    expect(footerEmits.length).toBeGreaterThan(initialFooter)
  })

  it("ArrowUp at top stays at index 0", async () => {
    const { hookCtx, eventCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/", cursor: { row: 0, col: 1 } }))
    const payload = keyPayload("ArrowUp", "/")
    onKey(payload, hookCtx)
    const state = getFsmState()
    if (state.kind !== "open") throw new Error("narrow")
    expect(state.selectedIndex).toBe(0)
  })
})

describe("integration — selection", () => {
  it("Tab completes via result.buffer and halts", async () => {
    const { hookCtx, eventCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/conf", cursor: { row: 0, col: 5 } }))
    const payload = keyPayload("Tab", "/conf")
    onKey(payload, hookCtx)
    expect(payload.result.halt).toBe(true)
    expect(payload.result.buffer).toBe("/config ")
  })

  it("Tab preserves surrounding text and puts the caret after a multiline completion", async () => {
    const { hookCtx, eventCtx } = mkCtx()
    const before = "line 0\nrun "
    onKey(keyPayload("/", `${before}/`, before.length + 1), hookCtx)
    await onBufferChanged(eventCtx({ text: "line 0\nrun /conf tail", cursor: { row: 1, col: 9 } }))
    const payload = keyPayload("Tab", "line 0\nrun /conf tail", 9)
    onKey(payload, hookCtx)
    expect(payload.result.buffer).toBe("line 0\nrun /config  tail")
    expect(payload.result.cursor).toEqual({ row: 1, col: 12 })
  })

  it("Enter on a command row dispatches via command.run + halts (no buffer submit)", async () => {
    const { hookCtx, eventCtx, footerEmits, commandRuns } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/conf", cursor: { row: 0, col: 5 } }))
    const payload = keyPayload("Enter", "/conf")
    onKey(payload, hookCtx)
    // Command row → dispatch directly, halt the key, leave the buffer alone.
    expect(commandRuns).toEqual(["/config"])
    expect(payload.result.buffer).toBeUndefined()
    expect(payload.result.halt).toBe(true)
    expect(footerEmits[footerEmits.length - 1]!.lines).toEqual([])
    expect(getFsmState().kind).toBe("closed")
  })

  it("Escape halts and clears footer; buffer left alone", async () => {
    const { hookCtx, eventCtx, footerEmits } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/conf", cursor: { row: 0, col: 5 } }))
    const payload = keyPayload("Escape", "/conf")
    onKey(payload, hookCtx)
    expect(payload.result.halt).toBe(true)
    expect(payload.result.buffer).toBeUndefined()
    expect(footerEmits[footerEmits.length - 1]!.lines).toEqual([])
    expect(getFsmState().kind).toBe("closed")
  })
})

describe("integration — pass-through (menu closed)", () => {
  it("keys are no-ops when menu is closed; halt is left unset", () => {
    const { hookCtx } = mkCtx()
    for (const k of ["Tab", "Enter", "Escape", "ArrowUp", "ArrowDown"]) {
      const payload = keyPayload(k, "hello")
      onKey(payload, hookCtx)
      expect(payload.result.halt).toBeUndefined()
      expect(payload.result.buffer).toBeUndefined()
    }
  })

  it("unknown keys are silently dropped (no exception)", () => {
    const { hookCtx } = mkCtx()
    const payload = keyPayload("F1", "/conf")
    expect(() => onKey(payload, hookCtx)).not.toThrow()
  })
})

describe("integration — filter typing", () => {
  it("re-firing same buffer-changed preserves selection; different query resets to 0", async () => {
    const { hookCtx, eventCtx } = mkCtx()
    onKey(keyPayload("/", "/"), hookCtx)
    await onBufferChanged(eventCtx({ text: "/swift", cursor: { row: 0, col: 6 } }))
    onKey(keyPayload("ArrowDown", "/swift"), hookCtx)
    let state = getFsmState()
    if (state.kind !== "open") throw new Error("narrow")
    const moved = state.selectedIndex
    expect(moved).toBe(1)
    await onBufferChanged(eventCtx({ text: "/swift", cursor: { row: 0, col: 6 } }))
    state = getFsmState()
    if (state.kind !== "open") throw new Error("narrow")
    expect(state.selectedIndex).toBe(moved)
    await onBufferChanged(eventCtx({ text: "/swiftu", cursor: { row: 0, col: 7 } }))
    state = getFsmState()
    if (state.kind !== "open") throw new Error("narrow")
    expect(state.selectedIndex).toBe(0)
  })
})
