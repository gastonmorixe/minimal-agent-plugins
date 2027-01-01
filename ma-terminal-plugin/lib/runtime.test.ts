import { afterEach, describe, expect, test } from "bun:test"

import { Bench, type BenchOptions, HANDLERS } from "../__fixtures__/bench.ts"
import { OscHost } from "../__fixtures__/osc-host.ts"
import onSessionWillStart from "../handlers/on_session_will_start.ts"
import onTitleSaved from "../handlers/on_title_saved.ts"
import type { TerminalSignals } from "../lib/host-types.ts"

import { CRASH_STATUS } from "./encode.ts"
import { REAL_CLOCK } from "./runtime.ts"
import { RuntimeHolder, terminalStatus } from "./runtime-holder.ts"

const CLEAN = { ok: true, outcome: "completed", stopReason: "end_turn" }
const FAILED = { ok: false, outcome: "failed" }

let bench: Bench | undefined
afterEach(() => {
  bench?.close()
  bench = undefined
})

function make(options?: BenchOptions): Bench {
  bench = new Bench(options)
  return bench
}

/** A start, an end and the wait for the result. */
async function turn(b: Bench, payload: unknown): Promise<void> {
  await b.start()
  await b.finish(payload)
  b.clock.advance(2_000)
}

describe("connect", () => {
  test("the terminal gets the title and `idle` when it attaches, and no bar", () => {
    const b = make()
    expect(b.terminal.frames).toEqual([])
    b.attach({ name: "ghostty 1.3.0" })
    expect(b.statuses).toEqual(["idle: Ready"])
    expect(b.titles).toEqual(["Juan \u00b7 project"])
    expect(b.bars).toEqual([])
    expect(b.clock.active).toBe(0)
  })

  test("a second connection frees the codes, and each event gives one record", async () => {
    const b = make()
    b.attach({ status: "?" })
    terminalStatus.connect({
      terminal: b.terminal,
      settings: { enabled: true, signal: "auto", title: true, notifications: "auto" },
      env: {},
      directory: "/",
      home: "/home/user",
      clock: b.clock,
    })
    expect(b.terminal.payloads(7501).slice(1, 2)).toEqual(["state=clear"])
    expect(b.status).toBe("idle: Ready")
    b.clear()
    await b.start()
    expect(b.statuses).toEqual(["working: Working"])
  })

  test("a disconnect during work stops the timers and resets each code", async () => {
    const b = make()
    b.attach({ name: "kitty(0.49.0)" })
    await b.start()
    b.clear()
    terminalStatus.disconnect()
    expect(b.clock.active).toBe(0)
    expect(b.terminal.payloads(9)).toEqual(["4;0;0"])
    expect(b.terminal.payloads(7501)).toEqual(["state=clear"])
    expect(b.terminal.wantsProbe).toBe(false)
    await b.start()
    expect(b.terminal.frames).toHaveLength(3)
  })

  test("a disconnect during the hold of a result stops the timer", async () => {
    const b = make()
    b.attach({ status: "?" })
    await b.start()
    await b.finish(CLEAN)
    expect(b.clock.active).toBe(1)
    terminalStatus.disconnect()
    expect(b.clock.active).toBe(0)
  })

  test("a crash leaves an error record", async () => {
    const b = make()
    b.attach({ status: "?" })
    await b.start()
    b.terminal.detach({ crash: true })
    expect(b.terminal.payloads(7501).slice(-2)).toEqual(["state=clear", CRASH_STATUS])
  })
})

describe("status", () => {
  test("no record is equal to the record before it", async () => {
    const b = make()
    b.attach({ status: "?" })
    await turn(b, CLEAN)
    await b.emit(["editor.buffer.changed", {}], ["editor.buffer.changed", {}])
    await turn(b, FAILED)
    await b.emit(["editor.submitted", {}])
    await turn(b, { ok: false, aborted: true })
    expect(b.statuses).toEqual([
      "idle: Ready",
      "working: Working",
      "done: Finished",
      "idle: Ready",
      "working: Working",
      "error: Stopped with an error",
      "idle: Ready",
      "working: Working",
      "idle: Ready",
    ])
  })

  test("background work shows its count, then the result", async () => {
    const b = make()
    b.attach({ name: "ghostty 1.3.0" })
    await b.start()
    await b.emit(["background.didChange", { sid: "s", source: "sub-agents", waking: 2 }])
    await b.finish(CLEAN)
    b.clock.advance(2_000)
    expect(b.status).toBe("working: Waiting for 2 background tasks")
    b.clear().clock.advance(60_000)
    expect(b.bars).toHaveLength(12)
    await b.emit(["background.didChange", { sid: "s", source: "sub-agents", waking: 0 }])
    b.clock.advance(2_000)
    expect(b.status).toBe("done: Finished")
    expect(b.bars.at(-1)).toBe("4;0;0")
    expect(b.clock.active).toBe(0)
  })

  test("a hold timer that fires too early does not keep `working`", async () => {
    const b = make()
    b.attach({ status: "?" })
    await b.start()
    const { after } = b.clock
    let early = true
    b.clock.after = (ms, fn) => {
      const wait = early ? ms - 5 : ms
      early = false
      return after.call(b.clock, wait, fn)
    }
    await b.finish(CLEAN)
    b.clock.advance(1_499)
    expect(b.status).toBe("working: Working")
    b.clock.advance(1)
    expect(b.status).toBe("done: Finished")
    expect(b.clock.active).toBe(0)
  })
})

describe("progress bar", () => {
  test("it starts when the probe permits it during work", async () => {
    const b = make()
    b.terminal.attach()
    await b.start()
    b.clock.advance(7_000)
    b.terminal.reply({ name: "ghostty 1.3.0" })
    expect(b.bars).toEqual([])
    b.terminal.reply({ settled: true })
    expect(b.terminal.frames.at(-1)).toEqual({ at: 7_000, code: 9, payload: "4;3;0" })
  })

  test("a late status reply removes it", async () => {
    const b = make()
    b.attach({ name: "iTerm2 3.7.11" })
    await b.start()
    b.terminal.reply({ status: "?" })
    expect(b.bars).toEqual(["4;3;0", "4;0;0"])
    expect(b.clock.active).toBe(0)
    b.clock.advance(60_000)
    expect(b.bars).toHaveLength(2)
  })

  test("an error shows one time, and an edit removes it", async () => {
    const b = make()
    b.attach({ name: "ghostty 1.3.0" })
    await turn(b, FAILED)
    expect(b.bars).toEqual(["4;3;0", "4;2;100"])
    expect(b.clock.active).toBe(0)
    await b.emit(["editor.buffer.changed", {}])
    expect(b.bars.at(-1)).toBe("4;0;0")
  })

  test.each([
    ["Windows Terminal", { WT_SESSION: "x" }, 1],
    ["tmux in Windows Terminal", { WT_SESSION: "x", TMUX: "y" }, 0],
    ["a terminal with no name", {}, 0],
  ])("%s", async (_name, env, count) => {
    const b = make({ env })
    b.attach()
    await b.start()
    expect(b.bars).toHaveLength(count)
  })

  test("no probe result: no bar, and the status record still operates", async () => {
    const b = make()
    b.terminal.attach()
    await b.start()
    b.clock.advance(60_000)
    expect(b.bars).toEqual([])
    expect(b.status).toBe("working: Working")
    expect(b.clock.active).toBe(0)
  })
})

describe("a payload that the host did not send goes out at the next change", () => {
  const open = (): { b: Bench; host: OscHost } => {
    const host = new OscHost()
    const b = make({ host: () => host })
    host.reply({ name: "ghostty 1.3.0", settled: true })
    return { b, host }
  }

  test("the title and the status", async () => {
    const { b, host } = open()
    const save = () =>
      onTitleSaved({
        payload: { sid: "s", title: "Fix login" },
        agent: { sessionId: "s" },
      } as never)
    host.fails = () => true
    await b.start()
    save()
    host.fails = () => false
    save()
    expect(host.payloads(0).at(-1)).toBe("Fix login \u00b7 Juan")
    // A submit changes the facts, but not the view.
    await b.emit(["editor.submitted", {}])
    expect(host.payloads(7501).at(-1)).toStartWith("state=working")
  })

  test("the end of the bar", async () => {
    const { b, host } = open()
    await b.start()
    host.fails = () => true
    await b.finish(CLEAN)
    b.clock.advance(2_000)
    host.fails = () => false
    expect(host.payloads(9)).toEqual(["4;3;0"])
    await b.emit(["editor.buffer.changed", {}])
    expect(host.payloads(9)).toEqual(["4;3;0", "4;0;0"])
  })
})

describe("settings", () => {
  test.each([
    ["auto", [0, 7, 9, 99, 777, 7501]],
    ["status", [0, 7, 7501]],
    ["progress", [0, 7, 9, 99, 777]],
  ] as const)("signal %s claims only the codes that it uses", (signal, codes) => {
    const host = new OscHost()
    make({ host: () => host, settings: { signal } })
    expect([...host.claimed].toSorted((x, y) => x - y)).toEqual([...codes])
  })

  test("progress: no status record, and the bar does not wait for the probe", async () => {
    const b = make({ settings: { signal: "progress" } })
    b.terminal.attach()
    expect(b.terminal.wantsProbe).toBe(true)
    await b.start()
    expect(b.terminal.payloads(7501)).toEqual([])
    expect(b.bars).toEqual(["4;3;0"])
    // The probe then finds tmux, and the values must alternate.
    b.terminal.reply({ name: "tmux 3.8b", settled: true })
    b.clock.advance(10_000)
    expect(b.bars).toEqual(["4;3;0", "4;3;1", "4;3;0"])
  })

  test("status: no probe and no bar", async () => {
    const b = make({ settings: { signal: "status" } })
    expect(b.terminal.wantsProbe).toBe(false)
    b.attach({ name: "ghostty 1.3.0" })
    await b.start()
    b.clock.advance(60_000)
    expect(b.bars).toEqual([])
    expect(b.status).toBe("working: Working")
  })

  test("title false: the plugin does not claim the title", () => {
    const b = make({ settings: { title: false } })
    b.attach()
    expect(b.titles).toEqual([])
    expect(b.terminal.claim(0)).not.toBeNull()
  })
})

describe("title", () => {
  const host = (title: () => string | null) => ({ host: { sessions: { title } } }) as never
  const saved = (sid: string, title: string, own = "s1") =>
    onTitleSaved({ payload: { sid, title, source: "ai" }, agent: { sessionId: own } } as never)

  test("the saved title shows at the session start", () => {
    const b = make()
    b.attach().clear()
    onSessionWillStart(
      { source: "resume", sid: "s1" },
      host(() => "Fix login"),
    )
    expect(b.titles).toEqual(["Fix login \u00b7 Juan"])
  })

  test("only a new title of this session changes it", () => {
    const b = make()
    b.attach().clear()
    onSessionWillStart(
      { source: "startup", sid: "s1" },
      host(() => null),
    )
    saved("s2", "Other session")
    expect(b.titles).toEqual([])
    saved("s1", "Fix login")
    saved("s1", "Fix login")
    expect(b.titles).toEqual(["Fix login \u00b7 Juan"])
  })

  test("with no session start, the session of the agent counts", () => {
    const b = make()
    b.attach().clear()
    saved("s2", "Other")
    saved("s1", "Fix login")
    expect(b.titles).toEqual(["Fix login \u00b7 Juan"])
  })

  test("a compaction keeps the title, and a new session replaces it", () => {
    const b = make()
    b.attach().clear()
    saved("s1", "Fix login")
    onSessionWillStart(
      { source: "compact", sid: "s1" },
      host(() => null),
    )
    expect(b.titles).toHaveLength(1)
    onSessionWillStart(
      { source: "clear", sid: "s2" },
      host(() => {
        throw new Error("no file")
      }),
    )
    expect(b.titles.at(-1)).toBe("Juan \u00b7 project")
  })

  test("a hostile title cannot start a sequence", () => {
    const b = make()
    b.attach().clear()
    saved("s1", "a\u001b]52;c;eA==\u0007b\u009b2J\u202ec")
    expect(b.terminal.rejected).toEqual([])
    expect(b.titles).toEqual(["abc \u00b7 Juan"])
  })
})

describe("the agent is never disturbed", () => {
  /** Runs all events and gives what the bus logged. */
  const runAll = async (b: Bench): Promise<string[]> => {
    await b.emit(["editor.submitted", {}])
    await b.start()
    const wait = { sid: "s", waitId: "w", kind: "question" }
    await b.emit(["wait.didChange", { ...wait, state: "open" }])
    await b.emit(["wait.didChange", { ...wait, state: "closed" }])
    await b.emit(["background.didChange", { sid: "s", source: "x", waking: 1 }])
    await b.emit(["background.didChange", { sid: "s", source: "x", waking: 0 }])
    await b.finish(CLEAN)
    b.clock.advance(20_000)
    onSessionWillStart({ source: "startup", sid: "s" }, {})
    onTitleSaved({ payload: { sid: "s", title: "T" } })
    return b.logs
  }

  test("with no connection, the handlers do nothing", async () => {
    const b = make()
    terminalStatus.disconnect()
    expect(await runAll(b)).toEqual([])
    expect(b.terminal.frames).toEqual([])
    expect(b.clock.active).toBe(0)
  })

  const noOp = (): void => {}
  const refuses: TerminalSignals = { claim: () => null, onProbe: () => noOp }
  const rejects: TerminalSignals = {
    claim: () => ({ write: () => false, release: noOp }),
    onProbe: () => noOp,
  }
  const throws: TerminalSignals = {
    claim: () => ({
      write: () => {
        throw new Error("write")
      },
      release: () => {
        throw new Error("release")
      },
    }),
    onProbe: () => {
      throw new Error("probe")
    },
  }
  const claimThrows: TerminalSignals = {
    claim: () => {
      throw new Error("claim")
    },
    onProbe: () => noOp,
  }
  test.each([
    ["gives null slots", refuses],
    ["rejects each write", rejects],
    ["throws in write, release and onProbe", throws],
    ["throws in claim", claimThrows],
  ])("a host that %s", async (_name, host) => {
    for (const signal of ["auto", "progress", "status"] as const) {
      const b = make({ host: () => host, settings: { signal } })
      expect(await runAll(b)).toEqual([])
      expect(b.clock.active).toBe(0)
      b.close()
    }
  })

  test("one null slot stops only its own output", async () => {
    const b = make({
      host: (terminal) => {
        terminal.claim(7501)
        return terminal
      },
    })
    b.attach({ name: "ghostty 1.3.0" })
    await b.start()
    expect(b.statuses).toEqual([])
    expect(b.titles).toHaveLength(1)
    expect(b.bars).toEqual(["4;3;0"])
  })

  test("with no slot for the bar, no repeat timer runs", async () => {
    const b = make({
      host: (terminal) => {
        terminal.claim(9)
        return terminal
      },
    })
    b.attach({ name: "ghostty 1.3.0" })
    await b.start()
    expect(b.status).toBe("working: Working")
    expect(b.clock.active).toBe(0)
  })

  test("a write after the end of the program gives no frame and no error", async () => {
    const b = make()
    b.attach({ name: "ghostty 1.3.0" })
    await b.start()
    b.terminal.detach()
    b.clear()
    b.clock.advance(20_000)
    await b.finish(CLEAN)
    b.clock.advance(20_000)
    expect(b.terminal.frames).toEqual([])
    expect(b.logs).toEqual([])
    expect(b.clock.active).toBe(0)
  })

  test("bad payloads change nothing", async () => {
    const b = make()
    b.attach({ status: "?" }).clear()
    const bad = [undefined, null, 1, "x", [], {}, { state: "active" }, { state: 1, workId: 1 }]
    for (const channel of Object.keys(HANDLERS)) {
      await b.emit(...bad.map((payload): [string, unknown] => [channel, payload]))
    }
    onSessionWillStart(null, {})
    onTitleSaved({ payload: null })
    expect(b.terminal.frames).toEqual([])
    expect(b.logs).toEqual([])
  })

  test("a wait with an unknown kind still shows that the user is needed", async () => {
    const b = make()
    b.attach({ status: "?" })
    await b.start()
    await b.emit(["wait.didChange", { waitId: "w", state: "open", kind: 7 }])
    expect(b.status).toBe("blocked: Needs you")
  })

  test("the holder keeps an error of a call", () => {
    const holder = new RuntimeHolder()
    const b = make()
    holder.connect({
      terminal: b.terminal,
      settings: { enabled: true, signal: "auto", title: true, notifications: "auto" },
      env: {},
      directory: "/",
      home: "/",
      clock: b.clock,
    })
    expect(() =>
      holder.use(() => {
        throw new Error("x")
      }),
    ).not.toThrow()
    holder.disconnect()
  })
})

test("the editor handlers never read the text of the user", async () => {
  const b = make()
  b.attach({ status: "?" })
  const reads: PropertyKey[] = []
  const payload = new Proxy(
    { text: "secret" },
    {
      get(target, key) {
        reads.push(key)
        return Reflect.get(target, key)
      },
    },
  )
  await turn(b, CLEAN)
  await b.emit(["editor.buffer.changed", payload])
  expect(b.status).toBe("idle: Ready")
  await turn(b, CLEAN)
  await b.emit(["editor.submitted", payload])
  expect(b.status).toBe("idle: Ready")
  expect(reads).toEqual([])
})

test("the real timers do not keep the process alive", () => {
  // A bar timer of 5 s and a hold of 1.5 s are active when the script ends.
  const script = `
    import { TerminalRuntime } from ${JSON.stringify(`${import.meta.dir}/runtime.ts`)}
    const slot = { write: () => true, release() {} }
    const make = () => new TerminalRuntime({
      terminal: { claim: () => slot, onProbe: () => () => {} },
      settings: { enabled: true, signal: "progress", title: true, notifications: "auto" },
      env: {}, directory: "/", home: "/",
    })
    make().send({ type: "work", state: "active", workId: 1 })
    const ended = make()
    ended.send({ type: "work", state: "active", workId: 1 })
    ended.send({ type: "turnEnd", payload: { ok: true } })
    ended.send({ type: "work", state: "idle", workId: 1 })
    const start = performance.now()
    process.on("exit", () => console.log(performance.now() - start))
  `
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    env: { PATH: process.env.PATH ?? "" },
    timeout: 10_000,
  })
  expect(child.stderr.toString()).toBe("")
  expect(child.exitCode).toBe(0)
  expect(Number(child.stdout.toString())).toBeLessThan(1_000)
})

test("the real clock fires, and a canceled timer does not", async () => {
  const fired: string[] = []
  const cancel = REAL_CLOCK.after(1, () => fired.push("canceled"))
  cancel()
  const before = REAL_CLOCK.now()
  await new Promise<void>((resolve) => {
    REAL_CLOCK.after(5, () => {
      fired.push("yes")
      resolve()
    })
    // The timer of the clock does not keep the process alive, so this one does.
    setTimeout(resolve, 1_000)
  })
  expect(fired).toEqual(["yes"])
  expect(REAL_CLOCK.now()).toBeGreaterThan(before)
})
