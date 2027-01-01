/**
 * The bounded wait of the unary path. A tool call that started with no
 * arguments must get them in a fixed time. If not, the reply ends with an
 * error, the connection closes, and no timer stays.
 *
 * @module ma-llm-cursor-plugin/response-stream.timeout.test
 */

import { describe, expect, test } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { assembleStreamedResponse } from "../node_modules/@minimal-agent/core/src/llm/codec/stream-assembler.ts"

import liveBidi from "./__fixtures__/live-bidi.json" with { type: "json" }
import { type LiveEvent, liveFrame } from "./__fixtures__/live-frames.ts"
import liveUnary from "./__fixtures__/live-unary.json" with { type: "json" }
import { connectFrameProto } from "./connect/stream.ts"
import { concat, encMsg, encString, encVarintField } from "./proto/wire.ts"
import {
  CURSOR_EXEC_TIMEOUT_MS,
  CURSOR_TOOL_CALL_TIMEOUT_MS,
  type StreamClock,
  translateCursorStream,
} from "./response-stream.ts"

const LIMIT = CURSOR_TOOL_CALL_TIMEOUT_MS
const TIMEOUT = { streamErrorType: "cursor_tool_call_timeout", errorClass: "transient" }

function mcpArgs(n: string, value: string | undefined, id: string): Uint8Array {
  const entry = (v: string) => encMsg(2, concat(encString(1, "v"), encMsg(2, encString(3, v))))
  return concat(
    ...(value === undefined ? [] : [entry(value)]),
    encString(3, id),
    encString(4, "minimal-agent"),
    encString(5, `Demo${n}`),
  )
}
const interaction = (field: number, body: Uint8Array) => encMsg(1, encMsg(field, body))
const update = (field: number, n: string, value?: string, id = `call_${n}`) =>
  interaction(
    field,
    concat(encString(1, id), encMsg(2, encMsg(15, encMsg(1, mcpArgs(n, value, id))))),
  )
const started = (n: string, value?: string, id?: string) => update(2, n, value, id)
const completed = (n: string, value?: string, id?: string) => update(3, n, value, id)
const exec = (n: string, value?: string, id = `call_${n}`) =>
  encMsg(2, concat(encVarintField(1, 7), encMsg(11, mcpArgs(n, value, id))))
const HEARTBEAT = interaction(13, new Uint8Array())
const TEXT = interaction(1, encString(1, "text"))
const THINKING = interaction(4, encString(1, "plan"))

/** A clock that moves only when a test moves it. It counts the timers that are set. */
class ManualClock implements StreamClock {
  time = 0
  private readonly timers = new Map<number, { at: number; run: () => void }>()
  private nextId = 1
  now = () => this.time
  setTimeout = (run: () => void, ms: number) => {
    this.timers.set(this.nextId, { at: this.time + ms, run })
    return this.nextId++
  }
  clearTimeout = (id: unknown) => {
    this.timers.delete(id as number)
  }
  get pending() {
    return this.timers.size
  }
  advanceTo(time: number): void {
    this.time = time
    for (const [id, timer] of this.timers) {
      if (timer.at > time) continue
      this.timers.delete(id)
      timer.run()
    }
  }
}

/** Let each promise that is ready settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Send each payload at its time. After the last one the server is silent and
 * keeps the stream open: the read never settles.
 */
async function play(script: Array<[number, Uint8Array]>, until = 10 * LIMIT) {
  const clock = new ManualClock()
  let wake: (() => void) | undefined
  let cancels = 0
  const queue: Uint8Array[] = []
  async function* chunks() {
    while (true) {
      const next = queue.shift()
      if (next) yield connectFrameProto(next)
      else await new Promise<void>((resolve) => (wake = resolve))
    }
  }
  const events: CanonicalEvent[] = []
  let endedAt: number | undefined
  const result = (async () => {
    async function* source() {
      const opts = { modelId: "m", clock, cancel: () => cancels++ }
      for await (const ev of translateCursorStream(chunks(), opts)) {
        events.push(ev)
        yield ev
      }
    }
    const gen = assembleStreamedResponse(source())
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return next.value
  })().finally(() => (endedAt = clock.time))
  result.catch(() => {})
  await settle()
  const steps = [...script, [until, undefined] as const]
  for (const [at, payload] of steps) {
    // Stop at each second, so that a timer sees the time that it asked for.
    while (clock.time < at && endedAt === undefined) {
      clock.advanceTo(Math.min(at, clock.time + 1000))
      await settle()
    }
    if (payload) queue.push(payload)
    wake?.()
    await settle()
  }
  expect(endedAt).toBeDefined()
  return { clock, events, endedAt, cancels: () => cancels, result }
}

const call = (n: string, input: Record<string, unknown>) => ({
  type: "tool_use" as const,
  id: `call_${n}`,
  name: `Demo${n}`,
  input,
})
const every = (step: number, payload: Uint8Array): Array<[number, Uint8Array]> =>
  Array.from({ length: 20 }, (_, i) => [(i + 1) * step, payload])

describe("a start with no arguments has a deadline", () => {
  const cases: Array<[string, Array<[number, Uint8Array]>]> = [
    ["silence", []],
    ["heartbeats", every(5000, HEARTBEAT)],
    ["text", every(5000, TEXT)],
    ["thinking", every(5000, THINKING)],
    ["repeated empty starts", every(5000, started("A"))],
    ["events of a different call", [[20_000, completed("B", "b")]]],
  ]
  for (const [name, script] of cases) {
    test(`no exec request, ${name}`, async () => {
      const run = await play([[0, started("A")], ...script])
      await expect(run.result).rejects.toMatchObject(TIMEOUT)
      expect(run.endedAt).toBe(LIMIT)
      expect(run.clock.pending).toBe(0)
      expect(run.cancels()).toBe(1)
      expect(run.events.at(-1)).toMatchObject({ type: "stream_error", retryable: true })
      expect(run.events.some((e) => e.type === "tool_use_stop" && e.index === 0)).toBe(false)
    })
  }

  test("the message has the tool and the time, and no arguments", async () => {
    const run = await play([
      [0, started("A")],
      [1000, completed("B", "private")],
    ])
    const err = (await run.result.catch((e) => e)) as Error
    expect(err.message).toContain("DemoA")
    expect(err.message).toContain(`${LIMIT / 1000} s`)
    expect(err.message).not.toContain("private")
  })

  for (const [name, end] of [
    ["exec request", exec("A", "a")],
    ["completion", completed("A", "a")],
    ["repeated start", started("A", "a")],
  ] as const) {
    test(`${name} just before the deadline`, async () => {
      const run = await play([
        [0, started("A")],
        [LIMIT - 1, end],
      ])
      expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
      expect(run.clock.pending).toBe(0)
      expect(run.cancels()).toBe(0)
    })
  }

  test("two empty starts, and an exec request for the second", async () => {
    const run = await play([
      [0, started("A")],
      [10_000, started("B")],
      [20_000, exec("B", "b")],
    ])
    expect((await run.result).blocks).toEqual([call("B", { v: "b" })])
    expect(run.clock.pending).toBe(0)
  })

  test("two empty starts, and a completion for the first: the second has its own deadline", async () => {
    const run = await play([
      [0, started("A")],
      [10_000, started("B")],
      [20_000, completed("A", "a")],
    ])
    await expect(run.result).rejects.toMatchObject(TIMEOUT)
    expect(run.endedAt).toBe(10_000 + LIMIT)
    expect(run.clock.pending).toBe(0)
  })

  test("a reply with no open call has no deadline", async () => {
    const run = await play([
      [0, TEXT],
      [5 * LIMIT, interaction(14, new Uint8Array())],
    ])
    expect((await run.result).stopReason).toBe("end_turn")
    expect(run.clock.pending).toBe(0)
  })
})

/** A start or a completion with an id and a ToolCall that the plugin cannot decode. */
const undecodable = (field: 2 | 3, id = "call_state") =>
  interaction(field, concat(encString(1, id), encMsg(2, encMsg(99, encString(1, "x")))))
const MCP_STATE = encMsg(2, encMsg(36, encString(1, "minimal-agent")))
/** A shell request: ShellArgs has the command (1) and the call id (4). */
const shellExec = (id: string) =>
  encMsg(2, encMsg(2, concat(encString(1, "private command"), encString(4, id))))
const TURN_ENDED = interaction(14, new Uint8Array())

/** Each kind of exec request except MCP arguments (11). */
const NEVER_ANSWERED: Array<[number, string]> = [
  [2, "shell_args"],
  [3, "write_args"],
  [4, "delete_args"],
  [5, "grep_args"],
  [7, "read_args"],
  [8, "ls_args"],
  [9, "diagnostics_args"],
  [10, "request_context_args"],
  [14, "shell_stream_args"],
  [16, "background_shell_spawn_args"],
  [17, "list_mcp_resources_exec_args"],
  [18, "read_mcp_resource_exec_args"],
  [20, "fetch_args"],
  [36, "mcp_state_exec_args"],
  [45, "pi_read_args"],
]

describe("a server request that gets no reply has a deadline", () => {
  const EXEC_LIMIT = CURSOR_EXEC_TIMEOUT_MS
  type Script = Array<[number, Uint8Array]>

  const cases: Array<[string, Script, string, number]> = [
    ["mcp_state alone", [[0, MCP_STATE]], "mcp_state_exec_args", 0],
    [
      "unknown start, mcp_state and heartbeats",
      [[0, undecodable(2)], [0, MCP_STATE], ...every(5000, HEARTBEAT)],
      "mcp_state_exec_args",
      0,
    ],
    [
      "empty text during the wait",
      [[0, MCP_STATE], ...every(5000, interaction(1, encString(1, "")))],
      "mcp_state_exec_args",
      0,
    ],
    [
      "silence after the last text",
      [[0, MCP_STATE], [20_000, TEXT], [25_000, THINKING], ...every(5000, HEARTBEAT).slice(5)],
      "mcp_state_exec_args",
      25_000,
    ],
    [
      "shell request, then text until 100 s",
      [[0, shellExec("x")], ...every(5000, TEXT)],
      "shell_args",
      100_000,
    ],
    [
      "MCP request, then thinking until 100 s",
      [[0, exec("A", "private")], ...every(5000, THINKING)],
      "mcp_args",
      100_000,
    ],
    [
      "MCP request, then heartbeats and empty text",
      [
        [0, exec("A", "private")],
        ...every(5000, HEARTBEAT).flatMap(
          (beat): Script => [beat, [beat[0], interaction(1, encString(1, ""))]],
        ),
      ],
      "mcp_args",
      0,
    ],
    [
      "completion with no start, its request, then silence",
      [[0, completed("A", "private")], [1000, exec("A", "private")], ...every(5000, HEARTBEAT)],
      "mcp_args",
      1000,
    ],
    [
      "a repeated request does not start the deadline again",
      [
        [0, completed("A", "private")],
        [1000, exec("A", "private")],
        [20_000, exec("A", "private")],
        [29_000, exec("A", "private")],
      ],
      "mcp_args",
      1000,
    ],
    [
      "MCP request, mcp_state, then the completion of the MCP request",
      [
        [0, exec("A", "a")],
        [0, MCP_STATE],
        [1000, completed("A", "a")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "completion of a different unknown call",
      [
        [0, undecodable(2)],
        [0, MCP_STATE],
        [1000, undecodable(3, "call_other")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "completion of an MCP call",
      [
        [0, undecodable(2)],
        [0, MCP_STATE],
        [1000, completed("B", "b")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "two requests, and a completion for the first",
      [
        [0, undecodable(2, "x")],
        [0, shellExec("x")],
        [10_000, undecodable(2, "y")],
        [10_000, shellExec("y")],
        [20_000, undecodable(3, "x")],
      ],
      "shell_args",
      10_000,
    ],
    [
      "two requests of different kinds: the first deadline counts",
      [
        [0, MCP_STATE],
        [10_000, shellExec("y")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "completion of an unknown call with a different second segment",
      [
        [0, undecodable(2, "x\nf")],
        [0, undecodable(2, "x\n\n\n")],
        [0, MCP_STATE],
        [1000, undecodable(3, "x\ng")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "completion that can be for two unknown calls",
      [
        [0, undecodable(2, "x\nf")],
        [0, undecodable(2, "x\ng")],
        [0, MCP_STATE],
        [1000, undecodable(3, "x")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    ["a kind with no name", [[0, encMsg(2, encMsg(99, encString(1, "x")))]], "exec_field_99", 0],
    ["an MCP request with no start", [[0, exec("A", "private")]], "mcp_args", 0],
    [
      "an MCP request, then mcp_state: only the first one expired",
      [
        [0, exec("A", "private")],
        [5000, MCP_STATE],
      ],
      "mcp_args",
      0,
    ],
    [
      "an MCP request and mcp_state at one time: the retry cannot help",
      [
        [0, exec("A", "private")],
        [0, MCP_STATE],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "an empty start and mcp_state at one time: the retry cannot help",
      [
        [0, started("A")],
        [0, MCP_STATE],
      ],
      "mcp_state_exec_args",
      0,
    ],
    [
      "mcp_state, then an empty start: the first one expired",
      [
        [0, MCP_STATE],
        [1000, started("A")],
      ],
      "mcp_state_exec_args",
      0,
    ],
    ...NEVER_ANSWERED.map(([no, kind]): [string, Script, string, number] => [
      `kind ${no}`,
      [[0, encMsg(2, encMsg(no, encString(9, "x")))]],
      kind,
      0,
    ]),
  ]
  for (const [name, script, kind, from] of cases) {
    test(name, async () => {
      const run = await play(script)
      // Only the wait for an MCP call can end differently after a retry.
      const retryable = kind === "mcp_args"
      await expect(run.result).rejects.toMatchObject({
        streamErrorType: "cursor_exec_timeout",
        errorClass: retryable ? "transient" : "permanent",
      })
      expect(run.events.at(-1)).toMatchObject({ type: "stream_error", retryable })
      expect(run.endedAt).toBe(from + EXEC_LIMIT)
      expect(run.clock.pending).toBe(0)
      expect(run.cancels()).toBe(1)
      const { message } = (await run.result.catch((e) => e)) as Error
      expect(message).toContain(kind)
      expect(message).toContain(`${EXEC_LIMIT / 1000} s`)
      expect(message).not.toContain("private")
    })
  }

  for (const [name, delta] of [
    ["text", TEXT],
    ["thinking", THINKING],
  ] as const) {
    for (const [before, start] of [
      ["mcp_state", [[0, MCP_STATE]]],
      [
        "an unknown start and mcp_state",
        [
          [0, undecodable(2)],
          [0, MCP_STATE],
        ],
      ],
      ["a shell request", [[0, shellExec("x")]]],
      ["an MCP request with no start", [[0, exec("A", "a")]]],
    ] as Array<[string, Script]>) {
      test(`31 ${name} deltas in 31 s after ${before}: the reply is complete`, async () => {
        const deltas = Array.from({ length: 31 }, (_, i): [number, Uint8Array] => [
          (i + 1) * 1000,
          delta,
        ])
        const run = await play([...start, ...deltas, [32_000, TURN_ENDED]])
        expect((await run.result).stopReason).toBe("end_turn")
        expect(run.events.filter((ev) => ev.type === `${name}_delta`)).toHaveLength(31)
        expect(run.endedAt).toBe(32_000)
        expect(run.clock.pending).toBe(0)
      })
    }
  }

  for (const at of [1000, 5000, 29_000]) {
    test(`mcp_state at ${at} ms does not move the deadline of a start at 0`, async () => {
      const run = await play([
        [0, started("A")],
        [at, MCP_STATE],
        [31_000, completed("A", "a")],
        [31_000, TURN_ENDED],
      ])
      await expect(run.result).rejects.toMatchObject(TIMEOUT)
      expect(run.endedAt).toBe(LIMIT)
      expect(run.events.at(-1)).toMatchObject({ type: "stream_error", retryable: true })
      expect(run.events.some((ev) => ev.type === "tool_use_stop")).toBe(false)
      expect(run.cancels()).toBe(1)
      expect(run.clock.pending).toBe(0)
    })
  }

  test("a timer that is late: each item that expired counts", async () => {
    const clock = new ManualClock()
    async function* chunks() {
      yield connectFrameProto(started("A"))
      clock.time = 1000
      yield connectFrameProto(MCP_STATE)
      await new Promise(() => {})
    }
    const all = Array.fromAsync(translateCursorStream(chunks(), { modelId: "m", clock }))
    await settle()
    clock.advanceTo(LIMIT + 2000)
    expect((await all).at(-1)).toMatchObject({
      retryable: false,
      upstreamType: "cursor_exec_timeout",
    })
  })

  test("the deadline of a tool start stays fixed when a request waits too", async () => {
    const run = await play([[0, MCP_STATE], [1000, started("A")], ...every(5000, TEXT)])
    await expect(run.result).rejects.toMatchObject(TIMEOUT)
    expect(run.endedAt).toBe(1000 + LIMIT)
    expect(run.clock.pending).toBe(0)
  })

  test("a completion with no start, its request and text for 40 s: all is delivered", async () => {
    const run = await play([
      [0, completed("A", "a")],
      [0, exec("A", "a")],
      [20_000, TEXT],
      [40_000, TEXT],
      [40_000, TURN_ENDED],
    ])
    expect((await run.result).blocks).toEqual([
      call("A", { v: "a" }),
      { type: "text", text: "texttext" },
    ])
    expect(run.clock.pending).toBe(0)
  })

  test("a request alone opens no tool call", async () => {
    const run = await play([
      [0, undecodable(2)],
      [0, MCP_STATE],
    ])
    expect(run.events.map((ev) => ev.type)).toEqual(["stream_error"])
  })

  /** The reply goes on after the request, for longer than the limit. */
  const ends: Array<[string, Script]> = [
    [
      "its completion",
      [
        [0, undecodable(2)],
        [0, MCP_STATE],
        [1000, undecodable(3)],
      ],
    ],
    [
      "the completion of a shell request",
      [
        [0, shellExec("x")],
        [1000, undecodable(3, "x")],
      ],
    ],
    [
      "two requests and two completions",
      [
        [0, undecodable(2, "x")],
        [0, undecodable(2, "y")],
        [0, MCP_STATE],
        [0, MCP_STATE],
        [1000, undecodable(3, "y")],
        [2000, undecodable(3, "x")],
      ],
    ],
  ]
  for (const [name, script] of ends) {
    test(`${name} ends the deadline`, async () => {
      const run = await play([...script, [3 * EXEC_LIMIT, TEXT], [3 * EXEC_LIMIT, TURN_ENDED]])
      expect((await run.result).blocks).toEqual([{ type: "text", text: "text" }])
      expect(run.clock.pending).toBe(0)
      expect(run.cancels()).toBe(0)
    })
  }

  test("an MCP request with no start: its completion runs and ends the deadline", async () => {
    const run = await play([
      [0, exec("A", "a")],
      [1000, completed("A", "a")],
      [3 * EXEC_LIMIT, TURN_ENDED],
    ])
    expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
    expect(run.clock.pending).toBe(0)
  })

  test("a valid MCP call after the request runs", async () => {
    const run = await play([
      [0, MCP_STATE],
      [1000, started("A")],
      [EXEC_LIMIT - 1, exec("A", "a")],
    ])
    expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
    expect(run.clock.pending).toBe(0)
    expect(run.cancels()).toBe(0)
  })

  test("the end of the turn before the deadline keeps its result", async () => {
    const run = await play([
      [0, TEXT],
      [1, MCP_STATE],
      [EXEC_LIMIT - 1, TURN_ENDED],
    ])
    expect((await run.result).stopReason).toBe("end_turn")
    expect(run.clock.pending).toBe(0)
  })

  // The consumer reads on after the error, and the server does not close the connection.
  test("an error of the server ends the reply, also when the connection stays open", async () => {
    const clock = new ManualClock()
    const framed = connectFrameProto(new TextEncoder().encode('{"error":{"code":"canceled"}}'))
    framed[0] = 2
    async function* chunks() {
      yield connectFrameProto(MCP_STATE)
      yield framed
      throw new Error("read after the error of the server")
    }
    const events = await Array.fromAsync(translateCursorStream(chunks(), { modelId: "m", clock }))
    expect(events).toMatchObject([{ type: "stream_error", upstreamType: "canceled" }])
    expect(clock.pending).toBe(0)
  })

  test("the end of the stream and an abort leave no timer", async () => {
    const reason = new Error("user abort")
    for (const end of [undefined, reason]) {
      const clock = new ManualClock()
      async function* chunks() {
        yield connectFrameProto(MCP_STATE)
        await settle()
        expect(clock.pending).toBe(1)
        if (end) throw end
      }
      const all = Array.fromAsync(translateCursorStream(chunks(), { modelId: "m", clock }))
      if (end) await expect(all).rejects.toBe(reason)
      else expect(await all).toMatchObject([{ upstreamType: "cursor_empty_stream" }])
      expect(clock.pending).toBe(0)
    }
  })
})

/** Event forms with a call id of two segments. */
describe("real event forms", () => {
  const RAW_ID = "call_A\nfc_0123"
  const KV = encMsg(4, encVarintField(1, 1))
  const FIELD_27 = interaction(27, encString(1, "x"))

  test("a call id with two segments is the same id in each event", async () => {
    for (const end of [exec("A", "a", RAW_ID), completed("A", "a", RAW_ID), exec("A", "a")]) {
      const run = await play([
        [0, started("A", undefined, RAW_ID)],
        [1, end],
      ])
      expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
    }
  })

  test("a call with no arguments runs when its exec request comes", async () => {
    const run = await play([
      [0, started("A", undefined, RAW_ID)],
      [1, exec("A", undefined, RAW_ID)],
    ])
    expect((await run.result).blocks).toEqual([call("A", {})])
    expect(run.cancels()).toBe(0)
  })

  test("the state events before the call start no call and no deadline", async () => {
    const run = await play([
      [0, undecodable(2)],
      [1, MCP_STATE],
      [2, undecodable(3)],
      [5 * LIMIT, started("A", undefined, RAW_ID)],
      [5 * LIMIT + 1, exec("A", "a", RAW_ID)],
    ])
    expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
  })

  test("the state events, KV and field 27 change nothing while a call is open", async () => {
    const run = await play([
      [0, started("A", undefined, RAW_ID)],
      [1, undecodable(2)],
      [2, MCP_STATE],
      [3, undecodable(3)],
      [4, KV],
      [5, FIELD_27],
      [6, exec("A", "a", RAW_ID)],
    ])
    expect((await run.result).blocks).toEqual([call("A", { v: "a" })])
  })
})

describe("recorded replies", () => {
  const unary = liveUnary.requests[0]!.events as LiveEvent[]
  const bidi = liveBidi.requests[0]!.events as LiveEvent[]
  const read = (n: string, id: string) => ({
    type: "tool_use",
    id,
    name: "Read",
    input: { file_path: `/work/${n}.txt` },
  })
  async function* frames(events: LiveEvent[]) {
    for (const ev of events) yield liveFrame(ev)
  }
  async function assemble(events: AsyncIterable<CanonicalEvent>) {
    const gen = assembleStreamedResponse(events)
    let next = await gen.next()
    while (!next.done) next = await gen.next()
    return next.value
  }

  test("unary: the error of the server comes at once, with no call and no timer left", async () => {
    const clock = new ManualClock()
    const events: CanonicalEvent[] = []
    async function* source() {
      async function* wire() {
        yield* frames(unary)
        throw new Error("read after the error of the server")
      }
      for await (const ev of translateCursorStream(wire(), { modelId: "m", clock })) {
        events.push(ev)
        yield ev
      }
    }
    await expect(assemble(source())).rejects.toMatchObject({ streamErrorType: "canceled" })
    expect(events.some((ev) => ev.type.startsWith("tool_use"))).toBe(false)
    expect(clock.time).toBe(0)
    expect(clock.pending).toBe(0)
  })

  test("default sequence through the unary translator: the first request ends the step", async () => {
    const response = await assemble(translateCursorStream(frames(bidi), { modelId: "m" }))
    expect(response.stopReason).toBe("tool_use")
    expect(response.blocks).toEqual([read("a", "call_2")] as never)
  })

  test("each exec request comes far before the deadline", () => {
    const waits = bidi
      .filter((ev) => ev.event === "exec_request")
      .map((ev) => {
        const start = bidi.find((s) => s.event === "tool_call_started" && s.id === ev.id)
        return ev.t - start!.t
      })
    expect(waits).toEqual([0, 0])
    expect(Math.max(...waits)).toBeLessThan(LIMIT)
  })
})
