/**
 * The plugin in the real loader, with the real `sessions:write` provider and a
 * real session file: the manifest, the hooks, one rewind and its undo. The CLI
 * is a small fake: it answers `command.run` and keeps the editor text.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test } from "bun:test"

import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

import { type Raw, shortSession } from "./lib/index.fixture.ts"
import type { RewindPanelView } from "./lib/panel-types.ts"

const SID = "3f9a1c2e"
const META: Raw = {
  formatVersion: 1,
  cwd: "/",
  systemHash: "",
  toolsHash: "",
  agentVersion: "0",
}
const wish = process.env.MINIMAL_AGENT_REWIND_UX
const REFLEX_MS = 260
let dir = ""

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-rewind-"))
  process.env.MINIMAL_AGENT_REWIND_UX = "1"
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (wish === undefined) delete process.env.MINIMAL_AGENT_REWIND_UX
  else process.env.MINIMAL_AGENT_REWIND_UX = wish
})

test("Esc Esc to a rewind, then /undo, on a real session file", async () => {
  const file = join(dir, `${SID}.jsonl`)
  const [meta, ...records] = shortSession()
  const text = [{ ...meta, ...META }, ...records].map((record) => `${JSON.stringify(record)}\n`)
  writeFileSync(file, text.join(""))
  const kinds = () =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as Raw).kind)
  const users = () => kinds().filter((kind) => kind === "user").length

  const loader = await PluginLoader.load({
    roots: { embedded: [join(import.meta.dir, "..")], user: [], project: [] },
    enabledPluginIds: new Set(["history-edit"]),
    agent: { sessionId: SID, pid: process.pid, model: "sample", version: "0" },
    hostOptions: { sessionsDir: dir },
  })
  const markers: string[] = []
  let view: RewindPanelView | null = null
  loader.setRewindHandler({
    beforeWrite: () => void markers.push(view?.marker?.title ?? "no marker"),
    afterWrite: () => Promise.resolve(false),
  })

  const hooks = loader.hooks()
  let buffer = ""
  const results: unknown[] = []
  const listen = (channel: string, run: (payload: Raw) => void) =>
    hooks.on(channel, (payload: unknown) => run(payload as Raw), {
      caller: "agent",
      label: `test:${channel}`,
    })
  const setBuffer = (next: string): void => {
    buffer = next
    hooks.emitAsync("editor.buffer.changed", { text: next, cursor: { row: 0, col: 0 } })
  }
  listen("editor.buffer.set", (payload) => setBuffer(String(payload.text)))
  listen("editor.picker.set", (payload) => {
    view = payload.panel as RewindPanelView
  })
  listen("command.run", (payload) => {
    void loader.dispatchCommand(String(payload.line)).then((result) => results.push(result))
  })
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(5)
    expect(done()).toBe(true)
  }
  const press = (key: string): boolean => {
    const result: { halt?: boolean } = {}
    hooks.emitSync("editor.key", { key, buffer, panel: 1, termColumns: 120, termRows: 40, result })
    return result.halt === true
  }

  expect(press("EscapeEscape")).toBe(true)
  await until(() => (view?.rows?.length ?? 0) > 0)
  for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) expect(press(key)).toBe(true)
  setBuffer("a new text")
  await until(() => view?.title.text.includes("edited") === true)
  const before = users()
  // An `Enter` less than 250 ms after the last one runs no act.
  await Bun.sleep(REFLEX_MS)
  press("Enter")
  await until(() => results.length === 1)
  expect(results[0]).toMatchObject({ kind: "expand", prompt: "a new text" })
  expect(users()).toBeLessThan(before)
  expect(kinds().at(-1)).toBe("history_edit")

  // A new prompt with no reply, then the undo.
  const prompt = { kind: "user", ts: "2027-01-01T11:30:00.000Z", id: "x1", content: "a new text" }
  writeFileSync(file, `${readFileSync(file, "utf8")}${JSON.stringify(prompt)}\n`)
  setBuffer("")
  expect(await loader.dispatchCommand("/undo")).toMatchObject({ kind: "none" })
  await Bun.sleep(REFLEX_MS)
  press("Enter")
  await until(() => results.length === 2)
  expect(results[1]).toMatchObject({ kind: "none" })
  expect(users()).toBe(before)
  expect(kinds().at(-1)).toBe("history_restore")
  expect(markers).toEqual([
    expect.stringContaining("↶ Rewound to prompt 6 of 9"),
    expect.stringContaining("↶ Undo"),
  ])
})
