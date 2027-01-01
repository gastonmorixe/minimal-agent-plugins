/** The notifications and the directory, through the real bus and the handlers. */

import { hostname } from "node:os"

import { afterEach, describe, expect, test } from "bun:test"

import { Bench, type BenchOptions, HANDLERS } from "../__fixtures__/bench.ts"
import { OscHost, PROGRESS } from "../__fixtures__/osc-host.ts"
import onSessionWillStart from "../handlers/on_session_will_start.ts"
import manifest from "../manifest.json" with { type: "json" }

import { encodeDirectory } from "./directory.ts"
import { terminalStatus } from "./runtime-holder.ts"

const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }
const FAILED = { ok: false, outcome: "failed" }
const GHOSTTY = "ghostty 1.3.0"
/** More than each hold and each delay. */
const LONG = 200_000

let bench: Bench | undefined
afterEach(() => {
  bench?.close()
  bench = undefined
})

interface Setup {
  b: Bench
  host: OscHost
}

function open(name: string | null, options: BenchOptions & { refused?: number[] } = {}): Setup {
  const host = new OscHost(options.refused)
  const b = new Bench({ ...options, host: () => host })
  bench = b
  if (name !== null) host.reply({ name, settled: true })
  return { b, host }
}

const wait = (state: "open" | "closed", waitId = "w1"): [string, unknown] => [
  "wait.didChange",
  { sid: "s", waitId, kind: "question", state },
]

/** Show a status. The hold of a result is over, and its delay starts now. */
async function show(b: Bench, state: "blocked" | "done" | "error"): Promise<void> {
  await b.start()
  if (state === "blocked") return b.emit(wait("open"))
  await b.finish(state === "done" ? CLEAN : FAILED)
  b.clock.advance(1_500)
}

describe("each terminal", () => {
  const ROWS: [string, number, number, number][] = [
    ["kitty(0.49.0)", 99, 6_000, 6_000],
    [GHOSTTY, 777, 6_000, 6_000],
    ["WezTerm 20240203", 777, 6_000, 60_000],
    ["iTerm2 3.7.4", 9, 6_000, 60_000],
  ]
  const CASES = ROWS.flatMap(([name, code, attention, done]) => [
    [name, "blocked", code, attention, "Needs your answer"] as const,
    [name, "error", code, attention, "Stopped with an error"] as const,
    [name, "done", code, done, "Finished"] as const,
  ])
  test.each(CASES)("%s, %s", async (name, state, code, delay, body) => {
    const { b, host } = open(name)
    await show(b, state)
    b.clock.advance(delay - 1)
    expect(host.notifications).toEqual([])
    b.clock.advance(1)
    const sent = host.notifications
    expect(sent.map((item) => item.code)).toEqual(code === 99 ? [99, 99] : [code])
    const text = sent
      .map(({ payload }) =>
        code === 99 ? Buffer.from(payload.split(";")[1] ?? "", "base64").toString() : payload,
      )
      .join("|")
    expect(text).toContain("Minimal Agent, Juan")
    expect(text).toContain(body)
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(sent.length)
    expect(host.rejected).toEqual([])
    if (state !== "blocked") expect(b.clock.active).toBe(0)
  })

  test.each(["tmux 3.8b", "xterm.js(5.5.0)", "Other 1.0", ""])("%j gets none", async (name) => {
    const { b, host } = open(name, { env: { WT_SESSION: "x" } })
    for (const state of ["blocked", "done", "error"] as const) {
      await show(b, state)
      b.clock.advance(LONG)
    }
    expect(host.notifications).toEqual([])
  })
})

describe("a terminal with OSC 7501", () => {
  const SIGNALS = ["auto", "progress"] as const
  const NAMES = ["iTerm2 3.7.5", "kitty(0.50.0)", GHOSTTY, "WezTerm 1", "Rex 1", "tmux 3.9"]
  const CASES = SIGNALS.flatMap((signal) => NAMES.map((name) => [signal, name] as const))

  test.each(CASES)("signal %s, %s: no notification", async (signal, name) => {
    const { b, host } = open(null, { settings: { signal } })
    host.reply({ status: "?" })
    host.reply({ name })
    host.reply({ settled: true })
    for (const state of ["blocked", "done", "error"] as const) {
      await show(b, state)
      b.clock.advance(LONG)
    }
    expect(host.notifications).toEqual([])
  })

  test.each(SIGNALS)("signal %s: a late reply cancels the one that waits", async (signal) => {
    const { b, host } = open(GHOSTTY, { settings: { signal } })
    await show(b, "error")
    b.clock.advance(5_999)
    expect(b.clock.active).toBe(1)
    host.reply({ status: "?" })
    expect(b.clock.active).toBe(0)
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
  })

  test.each(SIGNALS)("signal %s: a reply after one stops all later ones", async (signal) => {
    const { b, host } = open(GHOSTTY, { settings: { signal } })
    await show(b, "error")
    b.clock.advance(6_000)
    expect(host.notifications).toHaveLength(1)
    host.reply({ status: "?" })
    for (const state of ["blocked", "done", "error"] as const) {
      await show(b, state)
      b.clock.advance(LONG)
    }
    expect(host.notifications).toHaveLength(1)
  })
})

describe("no notification", () => {
  test("before the probe has a result", async () => {
    const { b, host } = open(null)
    host.reply({ name: GHOSTTY })
    for (const state of ["blocked", "done", "error"] as const) {
      await show(b, state)
      b.clock.advance(LONG)
    }
    expect(host.notifications).toEqual([])
  })

  // Not for `blocked`: the question dialog keeps each key, so no such event comes.
  const STATES = ["done", "error"] as const
  const ACTIONS = ["editor.buffer.changed", "editor.submitted"]
  const SEEN = STATES.flatMap((state) => ACTIONS.map((action) => [state, action] as const))
  test.each(SEEN)("%s, then %s", async (state, action) => {
    const { b, host } = open(GHOSTTY)
    await show(b, state)
    b.clock.advance(5_999)
    await b.emit([action, {}])
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
  })

  test.each(SEEN)("%s, with %s in the hold before it shows", async (state, action) => {
    const { b, host } = open(GHOSTTY)
    await b.start()
    await b.finish(state === "done" ? CLEAN : FAILED)
    b.clock.advance(1_000)
    await b.emit([action, {}])
    b.clock.advance(LONG)
    expect(host.payloads(7501).at(-1)).toStartWith(`state=${state}`)
    expect(host.notifications).toEqual([])
    // Only that result was seen. The next one notifies.
    await show(b, state)
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(1)
  })

  test("but an edit during the next turn does not count as seen: one", async () => {
    const { b, host } = open(GHOSTTY)
    await b.start()
    await b.finish(FAILED)
    b.clock.advance(1_000)
    await b.start()
    await b.emit(["editor.buffer.changed", {}])
    await b.finish({ ...CLEAN, source: "cron:daily" })
    b.clock.advance(LONG)
    expect(host.payloads(777)).toEqual(["notify;Minimal Agent, Juan;Stopped with an error"])
  })

  test("after an answer", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "blocked")
    b.clock.advance(5_999)
    await b.emit(wait("closed"))
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
  })

  test("after a new turn, a user stop or a neutral end", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "done")
    b.clock.advance(5_999)
    await b.start()
    b.clock.advance(LONG)
    await b.finish({ ok: false, aborted: true }, "turn.aborted")
    b.clock.advance(LONG)
    await b.start()
    await b.finish({ ok: true })
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
    expect(b.clock.active).toBe(0)
  })

  test("after the plugin disconnects", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "error")
    terminalStatus.disconnect()
    expect(b.clock.active).toBe(0)
    expect(host.claimed.size).toBe(0)
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
  })

  test("when a different plugin has the code. The other outputs operate", async () => {
    const { b, host } = open(GHOSTTY, { refused: [777] })
    await show(b, "error")
    expect(b.clock.active).toBe(0)
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
    expect(host.payloads(9).at(-1)).toBe("4;2;100")
    expect(host.payloads(7)).toHaveLength(1)
  })
})

test("keys in the question dialog do not stop its notification", async () => {
  const { b, host } = open(GHOSTTY)
  await show(b, "blocked")
  b.clock.advance(5_999)
  // The dialog halts the key, so no `editor.buffer.changed` follows.
  b.hooks.emitSync("editor.key", { key: "ArrowDown", result: { halt: true } })
  b.clock.advance(1)
  expect(host.notifications).toHaveLength(1)
})

test("kitty gets no body if the title was not sent", async () => {
  const { b, host } = open("kitty(0.49.0)")
  host.fails = (_code, payload) => payload.includes(":p=title;")
  await show(b, "error")
  b.clock.advance(LONG)
  expect(host.notifications).toEqual([])
})

describe("one notification for each result", () => {
  test("a `done` that returns after a `cron:` turn", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "done")
    b.clock.advance(LONG)
    await b.start()
    await b.finish({ ...CLEAN, source: "cron:daily" })
    b.clock.advance(LONG)
    expect(host.payloads(7501).at(-1)).toStartWith("state=done")
    expect(host.notifications).toHaveLength(1)
  })

  test("a `done` that returns after a `cron:` turn with a question that notified", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "done")
    b.clock.advance(LONG)
    await b.start()
    await b.emit(wait("open"))
    b.clock.advance(LONG)
    await b.emit(wait("closed"))
    await b.finish({ ...CLEAN, source: "cron:daily" })
    b.clock.advance(LONG)
    expect(host.payloads(7501).at(-1)).toStartWith("state=done")
    expect(host.payloads(777)).toEqual([
      "notify;Minimal Agent, Juan;Finished",
      "notify;Minimal Agent, Juan;Needs your answer",
    ])
  })

  test("an upkeep turn before the end of the delay: the result still notifies", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "done")
    b.clock.advance(3_000)
    await b.start()
    await b.finish({ ...CLEAN, source: "cron:daily" })
    b.clock.advance(250 + 5_999)
    expect(host.notifications).toEqual([])
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(1)
  })

  test("two equal errors give two", async () => {
    const { b, host } = open(GHOSTTY)
    for (const count of [1, 2]) {
      await show(b, "error")
      b.clock.advance(LONG)
      expect(host.notifications).toHaveLength(count)
    }
  })

  test("two questions give two, in sequence or at the same time", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "blocked")
    b.clock.advance(6_000)
    await b.emit(wait("open", "w2"))
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(1)
    await b.emit(wait("closed"))
    b.clock.advance(5_999)
    expect(host.notifications).toHaveLength(1)
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(2)
    await b.emit(wait("closed", "w2"), wait("open", "w3"))
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(3)
  })

  test("a timer that fires too early does not notify too early or two times", async () => {
    const { b, host } = open(GHOSTTY)
    await show(b, "blocked")
    b.clock.lateMs = -5
    await b.emit(wait("open", "w2"))
    b.clock.lateMs = 0
    b.clock.advance(5_999)
    expect(host.notifications).toEqual([])
    b.clock.advance(LONG)
    expect(host.notifications).toHaveLength(1)
  })

  test("the result of the probe comes after the delay: one, at once", async () => {
    const { b, host } = open(null)
    await show(b, "error")
    b.clock.advance(10_000)
    host.reply({ name: GHOSTTY, settled: true })
    b.clock.advance(1)
    expect(host.notifications).toHaveLength(1)
  })
})

describe("the settings", () => {
  test("off: no notification and no claim, and the bar still operates", async () => {
    const { b, host } = open(GHOSTTY, { settings: { notifications: "off" } })
    expect([...host.claimed].toSorted((x, y) => x - y)).toEqual([0, 7, 9, 7501])
    for (const state of ["blocked", "done", "error"] as const) {
      await show(b, state)
      b.clock.advance(LONG)
    }
    expect(host.notifications).toEqual([])
    expect(host.payloads(9)).toContain("4;3;0")
    expect(host.payloads(9).at(-1)).toBe("4;2;100")
    expect(b.clock.active).toBe(0)
  })

  test("off in iTerm2: the slot of the bar sends no text", async () => {
    const { b, host } = open("iTerm2 3.7.4", { settings: { notifications: "off" } })
    await show(b, "error")
    b.clock.advance(LONG)
    expect(host.payloads(9).every((payload) => PROGRESS.test(payload))).toBe(true)
  })

  test("signal status: no notification", async () => {
    const { b, host } = open(GHOSTTY, { settings: { signal: "status" } })
    await show(b, "error")
    b.clock.advance(LONG)
    expect(host.notifications).toEqual([])
    expect(host.payloads(7)).toHaveLength(1)
  })
})

describe("the text", () => {
  test("in kitty, the id is that of the session, so a new one replaces the old one", async () => {
    const { b, host } = open("kitty(0.49.0)", { env: { MINIMAL_AGENT_SESSION_ID: "11111111-a" } })
    await show(b, "error")
    b.clock.advance(6_000)
    onSessionWillStart({ source: "clear", sid: "22222222-b" }, {})
    await show(b, "error")
    b.clock.advance(6_000)
    const ids = host.payloads(99).map((payload) => payload.split(":")[0])
    expect(ids).toEqual(["i=ma-11111111", "i=ma-11111111", "i=ma-22222222", "i=ma-22222222"])
  })

  test.each(["a;b", "4;1;50", "a\x1b]9;4;1;50\x07b", "a\u202eb"])(
    "the host accepts the agent name %j in each terminal",
    async (name) => {
      for (const terminal of ["kitty(0.49.0)", GHOSTTY, "iTerm2 3.7.4"]) {
        const { b, host } = open(terminal, { env: { MINIMAL_AGENT_AGENT_NAME: name } })
        await show(b, "error")
        b.clock.advance(6_000)
        expect(host.notifications.length).toBeGreaterThan(0)
        expect(host.rejected).toEqual([])
        b.close()
      }
    },
  )
})

describe("the directory", () => {
  const at = (path: string): string => encodeDirectory(path, hostname()) ?? "not permitted"
  const cd = (to: unknown): [string, unknown] => ["cwd.didChange", { from: "/", to }]

  test("the start directory goes out at connect, then each change, one time", async () => {
    const { b, host } = open(null)
    expect(host.payloads(7)).toEqual([at("/home/user/project")])
    await b.emit(cd("/tmp/My Project"), cd("/tmp/My Project"), cd("/tmp/a\u00f1o"))
    expect(host.payloads(7).slice(1)).toEqual([at("/tmp/My Project"), at("/tmp/a\u00f1o")])
    expect(host.payloads(7)[1]).toEndWith("/tmp/My%20Project")
  })

  test("a path that is not permitted sends nothing, and the host gets no bad payload", async () => {
    const { b, host } = open(null)
    await b.emit(cd("/a\x1bb"), cd("/a\u202eb"), cd("a"), cd(7), cd(`/${"a".repeat(5_000)}`))
    expect(host.payloads(7)).toHaveLength(1)
    expect(host.rejected).toEqual([])
    expect(b.logs).toEqual([])
  })

  test("with no correct start directory, no directory goes out, so none stays after exit", async () => {
    const { b, host } = open(null)
    b.close()
    const second = new OscHost()
    terminalStatus.connect({
      terminal: second,
      settings: { enabled: true, signal: "auto", title: true, notifications: "auto" },
      env: {},
      directory: "",
      home: "/",
      clock: b.clock,
    })
    HANDLERS["cwd.didChange"]?.({ from: "", to: "/tmp" })
    expect(second.payloads(7)).toEqual([])
    expect(second.claimed.has(7)).toBe(false)
    expect(host.claimed.size).toBe(0)
  })
})

test("the manifest connects the handlers of the test bench", async () => {
  for (const { channel, handler } of manifest.headless.hooks) {
    if (channel === "session.willStart") continue
    const module = (await import(`../${handler.path}`)) as { default: unknown }
    expect(module.default).toBe(HANDLERS[channel])
  }
})
