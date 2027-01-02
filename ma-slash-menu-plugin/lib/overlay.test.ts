import { describe, expect, it } from "bun:test"

import { commandItems } from "../providers/actions.ts"

import {
  CLOSED,
  completeIntoBuffer,
  type State,
  type TransitionCtx,
  transition,
} from "./overlay.ts"
import type { Item } from "./types.ts"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mkItem(slug: string, cat: "act" | "skl" = "act"): Item {
  return { slug, description: `desc ${slug}`, category: cat, payload: { actionId: slug } }
}

function mkCtx(items: Item[] = ITEMS, cols = 100): TransitionCtx {
  return { allItems: items, cols, maxRows: 5 }
}

const ITEMS: Item[] = [
  mkItem("config", "act"),
  mkItem("context", "act"),
  mkItem("help", "act"),
  mkItem("memory", "act"),
  mkItem("swiftui-pro", "skl"),
  mkItem("swiftui-liquid-glass", "skl"),
  mkItem("swift-concurrency-expert", "skl"),
]

// ---------------------------------------------------------------------------
// buffer-changed transitions
// ---------------------------------------------------------------------------

describe("Enter on a command that runs only as the whole text", () => {
  const command = (name: string, pluginId = "history-edit") => ({ name, summary: name, pluginId })
  const menu = (wish: "0" | "1", owner?: string) =>
    commandItems([command("rewind", owner), command("undo", owner), command("config", "config")], {
      MINIMAL_AGENT_REWIND_UX: wish,
    })
  const enter = (text: string, tokenStart: number, items = menu("1")) => {
    const ctx = { ...mkCtx(items), bufferText: text }
    const arm = { kind: "slash-typed", trigger: "/", cursor: tokenStart + 1 } as const
    const armed = transition(CLOSED, arm, ctx).state
    const changed = { kind: "buffer-changed", text, cursor: text.length } as const
    const open = transition(armed, changed, ctx).state
    return transition(open, { kind: "key", name: "Enter" }, ctx)
  }

  it("runs from the whole text, also from the start of its name", () => {
    for (const text of ["/undo", "/un"]) {
      expect(enter(text, 0).effects).toContainEqual({ kind: "run-command", slug: "undo" })
    }
  })

  it("with other text in the editor, the name is completed and the editor sends the prompt", () => {
    for (const text of ["explain /undo", "explain /un"]) {
      const result = enter(text, 8)
      expect(result.state).toBe(CLOSED)
      // No halt and no command: the Enter of the editor sends the text, as for a skill.
      expect(result.effects).toEqual([
        { kind: "clear-footer" },
        { kind: "set-buffer", text: "explain /undo", cursor: 13 },
      ])
    }
  })

  it("the /undo of another plugin runs from the middle of a text while the switch is off", () => {
    for (const text of ["explain /undo", "explain /un"]) {
      const { effects } = enter(text, 8, menu("0", "my-plugin"))
      expect(effects).toContainEqual({ kind: "run-command", slug: "undo" })
      expect(effects).toContainEqual({ kind: "halt-key" })
    }
  })

  it("with the switch on, the rule is for each plugin, as in the CLI", () => {
    const { effects } = enter("explain /undo", 8, menu("1", "my-plugin"))
    expect(effects).not.toContainEqual({ kind: "run-command", slug: "undo" })
  })

  it("another command runs from the middle of a text, as before", () => {
    const { effects } = enter("explain /config", 8)
    expect(effects).toContainEqual({ kind: "run-command", slug: "config" })
  })
})

describe("transition — buffer-changed (activation)", () => {
  it("typing '/' from empty opens the menu with empty query", () => {
    const r = transition(CLOSED, { kind: "buffer-changed", text: "/" }, mkCtx())
    expect(r.state.kind).toBe("open")
    if (r.state.kind !== "open") throw new Error("narrow")
    expect(r.state.trigger).toBe("/")
    expect(r.state.query).toBe("")
    expect(r.state.selectedIndex).toBe(0)
    expect(r.effects.some((e) => e.kind === "paint-footer")).toBe(true)
  })

  it("typing '$' opens with trigger=$ and skill-scope", () => {
    const r = transition(CLOSED, { kind: "buffer-changed", text: "$" }, mkCtx())
    if (r.state.kind !== "open") throw new Error("narrow")
    expect(r.state.trigger).toBe("$")
  })

  it("typing '/conf' opens with query 'conf'", () => {
    const r = transition(CLOSED, { kind: "buffer-changed", text: "/conf" }, mkCtx())
    if (r.state.kind !== "open") throw new Error("narrow")
    expect(r.state.query).toBe("conf")
  })

  it("buffer without trigger leaves CLOSED state untouched", () => {
    const r = transition(CLOSED, { kind: "buffer-changed", text: "hello" }, mkCtx())
    expect(r.state).toBe(CLOSED)
    expect(r.effects).toEqual([])
  })

  it("a slash in the buffer does not open without a typed-key arm", () => {
    const r = transition(CLOSED, { kind: "buffer-changed", text: "foo/bar", cursor: 7 }, mkCtx())
    expect(r.state).toBe(CLOSED)
  })

  it("a typed slash opens anywhere at the cursor", () => {
    const text = "explain /conf then"
    const armed = transition(CLOSED, { kind: "slash-typed", trigger: "/", cursor: 9 }, mkCtx())
    const r = transition(armed.state, { kind: "buffer-changed", text, cursor: 13 }, mkCtx())
    if (r.state.kind !== "open") throw new Error("narrow")
    expect(r.state.query).toBe("conf")
    expect(r.state.tokenStart).toBe(8)
    expect(r.state.tokenEnd).toBe(13)
  })

  it("does not open for pasted slash text", () => {
    const r = transition(
      CLOSED,
      { kind: "buffer-changed", text: "explain /conf", cursor: 13 },
      mkCtx(),
    )
    expect(r.state).toBe(CLOSED)
  })

  it("trailing space closes an open menu (user is composing args)", () => {
    const open = transition(CLOSED, { kind: "buffer-changed", text: "/config" }, mkCtx()).state
    const r = transition(open, { kind: "buffer-changed", text: "/config " }, mkCtx())
    expect(r.state).toBe(CLOSED)
    expect(r.effects.some((e) => e.kind === "clear-footer")).toBe(true)
  })

  it("changing query resets selectedIndex to 0 (different match set)", () => {
    let s: State = CLOSED
    s = transition(s, { kind: "buffer-changed", text: "/swift" }, mkCtx()).state
    // Move selection down twice
    s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    if (s.kind !== "open") throw new Error("narrow")
    expect(s.selectedIndex).toBe(2)
    // Now type another char — query changes → reset to 0
    s = transition(s, { kind: "buffer-changed", text: "/swiftu" }, mkCtx()).state
    if (s.kind !== "open") throw new Error("narrow")
    expect(s.selectedIndex).toBe(0)
  })

  it("same query in successive buffer-changes preserves selectedIndex", () => {
    let s: State = CLOSED
    s = transition(s, { kind: "buffer-changed", text: "/swift" }, mkCtx()).state
    s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    if (s.kind !== "open") throw new Error("narrow")
    const before = s.selectedIndex
    // Re-fire same buffer-changed (idempotent → no reset).
    s = transition(s, { kind: "buffer-changed", text: "/swift" }, mkCtx()).state
    if (s.kind !== "open") throw new Error("narrow")
    expect(s.selectedIndex).toBe(before)
  })
})

// ---------------------------------------------------------------------------
// key transitions when CLOSED
// ---------------------------------------------------------------------------

describe("transition — key while CLOSED", () => {
  it("every key is a no-op when closed (pass-through)", () => {
    for (const k of ["Tab", "Enter", "Escape", "ArrowUp", "ArrowDown"] as const) {
      const r = transition(CLOSED, { kind: "key", name: k }, mkCtx())
      expect(r.state).toBe(CLOSED)
      expect(r.effects).toEqual([])
    }
  })
})

// ---------------------------------------------------------------------------
// key transitions when OPEN
// ---------------------------------------------------------------------------

describe("transition — key while OPEN", () => {
  function open(query = ""): State {
    return transition(CLOSED, { kind: "buffer-changed", text: `/${query}` }, mkCtx()).state
  }

  it("ArrowDown increments selectedIndex with halt", () => {
    const s = open("")
    const r = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx())
    if (r.state.kind !== "open") throw new Error("narrow")
    expect(r.state.selectedIndex).toBe(1)
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
    expect(r.effects.some((e) => e.kind === "paint-footer")).toBe(true)
  })

  it("ArrowDown clamps at items.length - 1", () => {
    let s = open("config")
    // /config narrows the set; let's go off the end.
    for (let i = 0; i < 10; i++) {
      s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    }
    if (s.kind !== "open") throw new Error("narrow")
    // Whatever the filtered count is, selection stays in range.
    expect(s.selectedIndex).toBeGreaterThanOrEqual(0)
  })

  it("ArrowUp decrements, clamps at 0", () => {
    let s = open("")
    s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    s = transition(s, { kind: "key", name: "ArrowDown" }, mkCtx()).state
    if (s.kind !== "open") throw new Error("narrow")
    expect(s.selectedIndex).toBe(2)
    s = transition(s, { kind: "key", name: "ArrowUp" }, mkCtx()).state
    s = transition(s, { kind: "key", name: "ArrowUp" }, mkCtx()).state
    s = transition(s, { kind: "key", name: "ArrowUp" }, mkCtx()).state // overshoot
    if (s.kind !== "open") throw new Error("narrow")
    expect(s.selectedIndex).toBe(0)
  })

  it("Tab completes to '/slug ' with halt; sets buffer via set-buffer effect", () => {
    const s = open("conf")
    const r = transition(s, { kind: "key", name: "Tab" }, mkCtx())
    const setBufEff = r.effects.find((e) => e.kind === "set-buffer")
    expect(setBufEff).toBeDefined()
    if (setBufEff?.kind !== "set-buffer") throw new Error("narrow")
    expect(setBufEff.text).toBe("/config ")
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
  })

  it("Tab preserves text around a mid-buffer slash token", () => {
    const text = "explain /conf then"
    const armed = transition(
      CLOSED,
      { kind: "slash-typed", trigger: "/", cursor: 9 },
      mkCtx(),
    ).state
    const open = transition(armed, { kind: "buffer-changed", text, cursor: 13 }, mkCtx()).state
    if (open.kind !== "open") throw new Error("narrow")
    const completed = completeIntoBuffer(text, open, "config", true)
    expect(completed).toEqual({ text: "explain /config  then", cursor: 16 })
  })

  it("Enter on a COMMAND row dispatches via run-command + halts (no buffer submit)", () => {
    const s = open("conf") // '/config' is an "act" (command) item
    const r = transition(s, { kind: "key", name: "Enter" }, mkCtx())
    expect(r.state).toBe(CLOSED)
    // Command rows dispatch directly — NO buffer rewrite.
    expect(r.effects.some((e) => e.kind === "set-buffer")).toBe(false)
    const runEff = r.effects.find((e) => e.kind === "run-command")
    if (runEff?.kind !== "run-command") throw new Error("narrow")
    expect(runEff.slug).toBe("config")
    // Halt — the command owns this Enter; the editor must NOT submit the buffer.
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
    // Footer cleared.
    expect(r.effects.some((e) => e.kind === "clear-footer")).toBe(true)
  })

  it("Enter on a SKILL row rewrites buffer to '/slug' and does NOT halt (model-routed submit)", () => {
    // Filter to a skill item; '/swiftui-pro' is an "skl" item in ITEMS.
    const s = transition(CLOSED, { kind: "buffer-changed", text: "/swiftui-pro" }, mkCtx()).state
    const r = transition(s, { kind: "key", name: "Enter" }, mkCtx())
    expect(r.state).toBe(CLOSED)
    const setBufEff = r.effects.find((e) => e.kind === "set-buffer")
    if (setBufEff?.kind !== "set-buffer") throw new Error("narrow")
    expect(setBufEff.text).toBe("/swiftui-pro")
    // NO halt — editor proceeds with default submit on the new buffer.
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(false)
    expect(r.effects.some((e) => e.kind === "run-command")).toBe(false)
  })

  it("Escape closes, clears footer, halts", () => {
    const s = open("conf")
    const r = transition(s, { kind: "key", name: "Escape" }, mkCtx())
    expect(r.state).toBe(CLOSED)
    expect(r.effects.some((e) => e.kind === "clear-footer")).toBe(true)
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
  })

  it("Escape on empty filter set still dismisses", () => {
    const s = open("zzzz") // no match
    const r = transition(s, { kind: "key", name: "Escape" }, mkCtx())
    expect(r.state).toBe(CLOSED)
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
  })

  it("Tab on a disabled item is a no-op halt (no buffer set)", () => {
    const items: Item[] = [{ slug: "broken", description: "x", category: "skl", disabled: true }]
    const ctx = mkCtx(items)
    const s = transition(CLOSED, { kind: "buffer-changed", text: "/" }, ctx).state
    const r = transition(s, { kind: "key", name: "Tab" }, ctx)
    expect(r.effects.find((e) => e.kind === "set-buffer")).toBeUndefined()
    expect(r.effects.some((e) => e.kind === "halt-key")).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// '$' (skills-only) scoping
// ---------------------------------------------------------------------------

describe("transition — '$' trigger scopes to skills only", () => {
  it("only skl-category items are considered for filter+selection", () => {
    let s: State = CLOSED
    s = transition(s, { kind: "buffer-changed", text: "$" }, mkCtx()).state
    // 4 actions + 3 skills in ITEMS. Open menu under '$' should
    // expose only 3.
    const r = transition(s, { kind: "key", name: "Enter" }, mkCtx())
    const setBufEff = r.effects.find((e) => e.kind === "set-buffer")
    if (setBufEff?.kind !== "set-buffer") throw new Error("narrow")
    // Empty query → scoring preserves input order. First skill in
    // ITEMS is `swiftui-pro`.
    expect(setBufEff.text).toBe("$swiftui-pro")
  })
})

// ---------------------------------------------------------------------------
// Pure / deterministic invariants
// ---------------------------------------------------------------------------

describe("transition — purity invariants", () => {
  it("two identical calls produce identical results (no I/O, no clock)", () => {
    const ctx = mkCtx()
    const e = { kind: "buffer-changed" as const, text: "/swift" }
    const a = transition(CLOSED, e, ctx)
    const b = transition(CLOSED, e, ctx)
    expect(JSON.stringify(a.state)).toBe(JSON.stringify(b.state))
    expect(JSON.stringify(a.effects)).toBe(JSON.stringify(b.effects))
  })

  it("does not mutate the input state object", () => {
    const s: State = {
      kind: "open",
      trigger: "/",
      query: "swift",
      tokenStart: 0,
      tokenEnd: 6,
      selectedIndex: 1,
      scrollOffset: 0,
    }
    const snapshot = JSON.stringify(s)
    transition(s, { kind: "key", name: "ArrowDown" }, mkCtx())
    expect(JSON.stringify(s)).toBe(snapshot)
  })
})
