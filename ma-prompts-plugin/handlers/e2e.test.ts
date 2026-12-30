/**
 * End-to-end handler tests: the `&` menu arm path and the turn expansion.
 *
 * These drive the REAL handlers (`on_buffer_changed`, `on_key`,
 * `on_turn_will_start`) with fake host contexts, so the wiring is exercised
 * end to end, not just the pure modules.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { loadSidebandOnly } from "@minimal-agent/core/host/sideband"
import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { styleSlots } from "../../ma-autocomplete-kit/src/index.ts"
import { TEST_TERMINAL_KIT } from "../../scripts/ui/test-terminal-kit.ts"
import onBufferChanged from "../handlers/on_buffer_changed.ts"
import onKey from "../handlers/on_key.ts"
import onTurnWillStart from "../handlers/on_turn_will_start.ts"
import type { EventHandlerContext, HookHandlerContext } from "../lib/host-types.ts"
import { _resetForTests, getFsmState } from "../lib/menu.ts"
import { createPrompt, defaultDeps } from "../lib/store.ts"
import setup from "../ui/setup.ts"

it("reads the host width on open and after a resize", async () => {
  const tui = { kit: TEST_TERMINAL_KIT, columns: 42 }
  setup({ tui } as UiSetupContext)
  try {
    const cursor = { row: 0, col: 4 }
    const opened = eventCtx({ text: "&rev", cursor })
    await onBufferChanged(opened.ctx)
    const { ctx, emitted } = hookCtx()
    tui.columns = 65
    onKey({ key: "ArrowDown", buffer: "&rev", cursor, result: {} }, ctx)
    const widths = [opened.emitted, emitted].map((events) => {
      const footer = events.find(([channel]) => channel === "editor.footer.set")?.[1]
      return Bun.stringWidth((footer as { lines: string[] }).lines.at(-2)!)
    })
    expect(widths).toEqual([41, 64])
  } finally {
    tui.columns = 100
    styleSlots.reset()
  }
})

let dir: string
const savedHome = process.env.HOME
const savedMaHome = process.env.MINIMAL_AGENT_HOME

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-prompts-e2e-"))
  process.env.HOME = dir
  delete process.env.MINIMAL_AGENT_HOME
  _resetForTests()
  // Seed one prompt into the sandboxed user store.
  createPrompt(defaultDeps({ HOME: dir } as Record<string, string>, dir, false), {
    name: "review-pr",
    description: "review a PR",
    body: "REVIEW THE PR CAREFULLY",
  })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (savedHome !== undefined) process.env.HOME = savedHome
  if (savedMaHome !== undefined) process.env.MINIMAL_AGENT_HOME = savedMaHome
  _resetForTests()
})

function hookCtx(): { ctx: HookHandlerContext; emitted: Array<[string, unknown]> } {
  const emitted: Array<[string, unknown]> = []
  return {
    emitted,
    ctx: {
      channel: "editor.key",
      packageDir: dir,
      cwd: dir,
      env: { ...process.env } as Record<string, string>,
      abort: new AbortController().signal,
      priority: 60,
      emit: (channel, payload) => emitted.push([channel, payload]),
      stderr: process.stderr,
    },
  }
}

function eventCtx(payload: unknown): {
  ctx: EventHandlerContext
  emitted: Array<[string, unknown]>
} {
  const emitted: Array<[string, unknown]> = []
  return {
    emitted,
    ctx: {
      event: "editor.buffer.changed",
      payload,
      packageDir: dir,
      cwd: dir,
      env: { ...process.env } as Record<string, string>,
      emit: (channel, p) => emitted.push([channel, p]),
      abort: new AbortController().signal,
      stderr: process.stderr,
    },
  }
}

describe("menu arm path (real handlers)", () => {
  it("typing `&rev` opens the menu and paints a footer", async () => {
    const { ctx, emitted } = eventCtx({ text: "&rev", cursor: { row: 0, col: 4 } })
    await onBufferChanged(ctx)
    expect(getFsmState().kind).toBe("open")
    const footer = emitted.find(([c]) => c === "editor.footer.set")
    expect(footer).toBeDefined()
    const lines = (footer![1] as { lines: string[] }).lines
    expect(lines.length).toBeGreaterThan(0)
  })

  it("a buffer without `&` never opens the menu", async () => {
    const { ctx } = eventCtx({ text: "hello world", cursor: { row: 0, col: 11 } })
    await onBufferChanged(ctx)
    expect(getFsmState().kind).toBe("closed")
  })

  it("deleting the `&` from an open menu closes it", async () => {
    const opened = eventCtx({ text: "&rev", cursor: { row: 0, col: 4 } })
    await onBufferChanged(opened.ctx)
    expect(getFsmState().kind).toBe("open")

    const { ctx, emitted } = eventCtx({ text: "rev", cursor: { row: 0, col: 3 } })
    await onBufferChanged(ctx)
    expect(getFsmState().kind).toBe("closed")
    const footer = emitted.find(([c]) => c === "editor.footer.set")
    expect((footer![1] as { lines: string[] }).lines).toEqual([])
  })

  it("sends display data on open and navigation, and clears only its source", async () => {
    const cursor = { row: 0, col: 4 }
    const opened = eventCtx({ text: "&rev", cursor })
    await onBufferChanged(opened.ctx)
    const { ctx, emitted } = hookCtx()
    await onKey({ key: "ArrowDown", buffer: "&rev", cursor, result: {} }, ctx)
    for (const events of [opened.emitted, emitted]) {
      const footer = events.find(([channel]) => channel === "editor.footer.set")?.[1]
      expect(footer).toMatchObject({
        source: "prompts",
        completion: {
          title: "Prompts",
          rows: [{ id: "prm:review-pr", label: "&review-pr", hint: "review a PR" }],
          selected: 0,
          actions: expect.arrayContaining([{ key: "Alt+Enter", verb: "insert body" }]),
        },
      })
      expect(JSON.stringify(footer)).not.toContain("REVIEW THE PR CAREFULLY")
      expect(JSON.stringify(footer)).not.toContain(dir)
    }
    await onKey({ key: "Escape", buffer: "&rev", cursor, result: {} }, ctx)
    expect(emitted.at(-1)).toEqual(["editor.footer.set", { source: "prompts", lines: [] }])
  })

  it.each(["Enter", "Tab", "Alt+Enter", "ArrowUp", "ArrowDown", "Escape"])(
    "handles %s before the editor reads the result",
    async (key) => {
      const cursor = { row: 0, col: 4 }
      await onBufferChanged(eventCtx({ text: "&rev", cursor }).ctx)
      const { ctx, emitted } = hookCtx()
      const payload = { key, buffer: "&rev", cursor, result: {} as Record<string, unknown> }
      onKey(payload, ctx)
      expect(payload.result.halt).toBe(true)
      if (key === "Enter" || key === "Tab" || key === "Alt+Enter") {
        expect(payload.result.buffer).toBe(
          key === "Alt+Enter" ? "REVIEW THE PR CAREFULLY" : "&review-pr ",
        )
        expect(getFsmState().kind).toBe("closed")
        expect(emitted.some(([channel]) => channel === "editor.buffer.set")).toBe(false)
      }
    },
  )

  it("drops pending prompt results and passes keys through during history edits", async () => {
    const cursor = { row: 0, col: 4 }
    const pending = onBufferChanged(eventCtx({ text: "&rev", cursor }).ctx)
    const edit = eventCtx({ text: "&rev", cursor, suppressCompletions: true })
    await onBufferChanged(edit.ctx)
    await pending
    expect(getFsmState().kind).toBe("closed")
    expect(edit.emitted).toContainEqual(["editor.footer.set", { source: "prompts", lines: [] }])
    await onBufferChanged(eventCtx({ text: "&rev", cursor }).ctx)
    const payload = { key: "Tab", buffer: "&rev", cursor, result: {}, suppressCompletions: true }
    await onKey(payload, hookCtx().ctx)
    expect(payload.result).toEqual({})
    expect(getFsmState().kind).toBe("closed")
  })

  it("ignores Enter when a higher priority listener claimed it", async () => {
    const cursor = { row: 0, col: 4 }
    await onBufferChanged(eventCtx({ text: "&rev", cursor }).ctx)
    const { ctx, emitted } = hookCtx()
    const payload = { key: "Enter", buffer: "&rev", cursor, result: { halt: true } }
    await onKey(payload, ctx)
    expect(payload.result).toEqual({ halt: true })
    expect(emitted).toHaveLength(0)
  })

  it("Enter on the open menu inserts the name and halts the key", async () => {
    const opened = eventCtx({ text: "&rev", cursor: { row: 0, col: 4 } })
    await onBufferChanged(opened.ctx)
    expect(getFsmState().kind).toBe("open")

    const { ctx } = hookCtx()
    const payload = {
      key: "Enter",
      buffer: "&rev",
      cursor: { row: 0, col: 4 },
      result: {} as Record<string, unknown>,
    }
    await onKey(payload, ctx)
    expect(payload.result.halt).toBe(true)
    expect(payload.result.buffer).toBe("&review-pr ")
  })

  it("Alt+Enter inserts the body and halts", async () => {
    const opened = eventCtx({ text: "&rev", cursor: { row: 0, col: 4 } })
    await onBufferChanged(opened.ctx)

    const { ctx } = hookCtx()
    const payload = {
      key: "Alt+Enter",
      buffer: "&rev",
      cursor: { row: 0, col: 4 },
      result: {} as Record<string, unknown>,
    }
    await onKey(payload, ctx)
    expect(payload.result.halt).toBe(true)
    expect(payload.result.buffer).toBe("REVIEW THE PR CAREFULLY")
  })

  it("Alt+Enter with the menu CLOSED does not halt (falls through to newline)", async () => {
    const { ctx } = hookCtx()
    const payload = {
      key: "Alt+Enter",
      buffer: "just text",
      cursor: { row: 0, col: 9 },
      result: {} as Record<string, unknown>,
    }
    await onKey(payload, ctx)
    expect(payload.result.halt).toBeUndefined()
  })
})

const sb = await loadSidebandOnly({
  roots: { embedded: [join(import.meta.dir, "../..")], user: [], project: [] },
  display: {},
})

describe("turn.willStart expansion (real handler)", () => {
  it("marks each resolved reference and keeps the surrounding user text", () => {
    const { ctx } = hookCtx()
    const input = { text: "Check (&ReV), &unknown and &review-pr now", sid: "s1" }
    const result = onTurnWillStart(input, { ...ctx, sideband: sb })
    const text = result?.payload.text ?? ""
    expect(input.text).toBe("Check (&ReV), &unknown and &review-pr now")
    expect(result?.payload).toMatchObject({ sid: "s1" })
    const nodes = sb.find(text)
    expect(nodes.map((n) => n.attrs)).toEqual([
      { name: "review-pr", ref: "&ReV", scope: "user" },
      { name: "review-pr", ref: "&review-pr", scope: "user" },
    ])
    for (const n of nodes) {
      expect(n.kind).toBe("prompt")
      expect(n.body).toBe("REVIEW THE PR CAREFULLY")
    }
    expect(sb.replace(text, (n) => n.attrs.ref)).toBe(input.text)
  })

  it("uses the saved snapshot after deletion, in label mode and full mode", () => {
    const { ctx } = hookCtx()
    const text = onTurnWillStart({ text: "&Rev" }, { ...ctx, sideband: sb })?.payload.text ?? ""
    rmSync(dir, { recursive: true })
    const node = sb.find(text)[0]!
    expect(sb.displayNode(node, { mode: "label" })).toEqual({ label: "&Rev" })
    expect(sb.displayNode(node, { mode: "full" })).toEqual({
      label: "&Rev",
      text: "REVIEW THE PR CAREFULLY",
    })
    expect(sb.displayNode(node, { mode: "full", maxBytes: 6 })).toEqual({
      label: "&Rev",
      text: "REVIEW",
      truncated: true,
    })
  })

  it("neutralizes control tags and skips prompt and paste bodies on a second pass", () => {
    const { ctx } = hookCtx()
    const close = sb.close("prompt")
    const body = `if (a < b && b > c)\n&review-pr ${close} ${sb.render("policy", { body: "note" })}`
    createPrompt(defaultDeps(ctx.env, dir, false), {
      name: "review-code",
      description: "code",
      body,
    })
    const paste = sb.render("paste", { attrs: { id: "1" }, body: "&review-pr" })
    const run = (text: string) => onTurnWillStart({ text }, { ...ctx, sideband: sb })?.payload.text
    const text = run(`&rev ${paste} &review-code`) ?? ""
    expect(text.startsWith(`&rev ${paste} `)).toBe(true)
    expect(sb.find(text).map((n) => n.kind)).toEqual(["paste", "prompt"])
    expect(sb.find(text)[1]?.body).toBe(sb.neutralize(body))
    expect(run(text)).toBeUndefined()
  })

  it("warns once when plain text expansion is necessary", () => {
    const { ctx } = hookCtx()
    const warnings: string[] = []
    ctx.log = { warn: (source) => warnings.push(source) }
    expect(onTurnWillStart({ text: "&rev &rev" }, ctx)?.payload.text).toBe(
      "REVIEW THE PR CAREFULLY REVIEW THE PR CAREFULLY",
    )
    expect(warnings).toEqual(["ma-prompts"])
  })

  it("expands `&name` to the body", () => {
    const { ctx } = hookCtx()
    const out = onTurnWillStart({ text: "please &review-pr now" }, ctx) as
      | { payload: { text: string } }
      | undefined
    expect(out?.payload.text).toBe("please REVIEW THE PR CAREFULLY now")
  })

  it("passes through text with no sigil", () => {
    const { ctx } = hookCtx()
    const out = onTurnWillStart({ text: "nothing here" }, ctx)
    expect(out).toBeUndefined()
  })

  it("leaves an unknown token untouched", () => {
    const { ctx } = hookCtx()
    const out = onTurnWillStart({ text: "&nope" }, ctx)
    expect(out).toBeUndefined()
  })
})
