/**
 * The id of a KV request and of an interaction query. The client writes it back,
 * so a reply to a damaged id could answer a different request. An absent id is
 * 0: protobuf does not send a default value.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import {
  errorOf,
  exec,
  FakeCursorServer,
  FakeHost,
  type Step,
  text,
  textOf,
  turnEnded,
} from "./__fixtures__/bidi-server.ts"
import { connectFrameProto } from "./connect/stream.ts"
import {
  cursorBidiSessionKeysForTests,
  resetCursorBidiSessionsForTests,
} from "./cursor-bidi-session.ts"
import {
  concat,
  encBytes,
  encMsg,
  encString,
  encVarintField,
  getFirstMsg,
  getFirstVarint,
} from "./proto/wire.ts"
import { translateCursorStream } from "./response-stream.ts"

const bytes = (...values: number[]) => new Uint8Array(values)
const blob = encBytes(1, bytes(1))

/** Each request: its field, its content, and the field of the reply. */
const REQUESTS = [
  ["KV set", 4, encMsg(3, concat(blob, encBytes(2, bytes(2)))), 3],
  ["KV get", 4, encMsg(2, blob), 3],
  ["interaction query", 7, encMsg(2, bytes()), 6],
] as const

const DAMAGED: Array<[string, (content: Uint8Array) => Uint8Array]> = [
  ["a cut id at the end", (content) => concat(content, bytes(0x08, 0x87))],
  ["an id that is a string", (content) => concat(encString(1, "7"), content)],
  ["an id that is a fixed number", (content) => concat(bytes(0x0d, 7, 0, 0, 0), content)],
  ["two ids", (content) => concat(encVarintField(1, 7), encVarintField(1, 8), content)],
  [
    "an id of more than 32 bits",
    (content) => concat(bytes(0x08, 0x87, 0x80, 0x80, 0x80, 0x10), content),
  ],
]
const VALID: Array<[string, (content: Uint8Array) => Uint8Array, number]> = [
  ["an explicit 0", (content) => concat(bytes(0x08, 0), content), 0],
  ["no id", (content) => content, 0],
  ["the id 7", (content) => concat(encVarintField(1, 7), content), 7],
  ["the id 7 after the content", (content) => concat(content, encVarintField(1, 7)), 7],
  [
    "the id 7 after unknown fields and a group",
    (content) =>
      concat(encString(99, "new"), bytes(0x8b, 6, 0x8c, 6), encVarintField(1, 7), content),
    7,
  ],
  ["the largest id", (content) => concat(encVarintField(1, 0xffffffff), content), 0xffffffff],
]

const env = { ...process.env }
beforeEach(() => {
  process.env.MA_CURSOR_BIDI_HEARTBEAT_MS = "0"
  process.env.MA_CURSOR_BIDI_CONTINUE_IDLE_MS = "300"
  process.env.MA_CURSOR_CARRY_DIR = ""
})
afterEach(() => {
  process.env = { ...env }
  resetCursorBidiSessionsForTests()
})

function start(...steps: Step[]) {
  const server = new FakeCursorServer([steps])
  const host = new FakeHost(server, "request-id", () => ({ text: "content" }))
  host.prompt("go")
  return { server, host }
}

for (const [kind, field, content, replyField] of REQUESTS) {
  const request = (body: Uint8Array) => connectFrameProto(encMsg(field, body))
  const valid7 = request(concat(encVarintField(1, 7), content))
  /** The id of each reply on the wire. */
  const replyIds = (server: FakeCursorServer) =>
    server.writes.map((payload) => {
      const reply = getFirstMsg(payload, replyField)
      return reply ? (getFirstVarint(reply, 1) ?? 0) : "not a reply"
    })

  describe(`bidi: the id of a ${kind}`, () => {
    for (const [what, body] of DAMAGED) {
      test(`${what}: the reply stops, and nothing goes on the wire`, async () => {
        const { server, host } = start({ frames: [request(body(content)), text("x"), turnEnded()] })
        expect(errorOf(await host.turn())).toMatchObject({
          retryable: false,
          upstreamType: "cursor_tool_call_mismatch",
          cause: { errorClass: "permanent" },
        })
        expect(server.writes).toEqual([])
        expect(cursorBidiSessionKeysForTests()).toEqual([])
      })
    }

    test("a request whose end is lost, with no id before it: no reply", async () => {
      // The length says 9 bytes more than the frame has.
      const frame = concat(encMsg(field, concat(content, new Uint8Array(9))))
      const cut = connectFrameProto(frame.subarray(0, frame.length - 9))
      const { server, host } = start({ frames: [cut, text("x"), turnEnded()] })
      expect(errorOf(await host.turn())?.upstreamType).toBe("cursor_tool_call_mismatch")
      expect(server.writes).toEqual([])
    })

    for (const [what, body, id] of VALID) {
      test(`${what}: one reply to ${id}`, async () => {
        const { server, host } = start({
          frames: [request(body(content)), text("done"), turnEnded()],
        })
        expect(textOf(await host.turn())).toBe("done")
        expect(replyIds(server)).toEqual([id])
      })
    }

    test("a valid 7, then a damaged request with a readable 7: one reply", async () => {
      const damaged = request(concat(content, bytes(0x08, 0x87)))
      const { server, host } = start({ frames: [valid7, damaged], oneChunk: true })
      expect(errorOf(await host.turn())?.upstreamType).toBe("cursor_tool_call_mismatch")
      expect(replyIds(server)).toEqual([7])
    })

    test("the damaged request first: no reply, and no later tool call runs", async () => {
      const damaged = request(concat(content, bytes(0x08, 0x87)))
      const call = exec(7, "a", "Read", { file_path: "/work/a.txt" })
      const { server, host } = start({ frames: [damaged, valid7, call], oneChunk: true })
      expect(errorOf(await host.turn())?.upstreamType).toBe("cursor_tool_call_mismatch")
      expect(server.writes).toEqual([])
      expect(host.toolRuns).toEqual([])
    })
  })
}

describe("bidi: a damaged frame has exactly one outcome", () => {
  const seven = encVarintField(1, 7)
  const call = concat(encString(3, "a"), encString(5, "Read"))
  const frames: Array<[string, Uint8Array]> = [
    ...REQUESTS.map(([kind, field, content]): [string, Uint8Array] => [
      kind,
      encMsg(field, concat(seven, content)),
    ]),
    ["mcp_state request", encMsg(2, concat(seven, encMsg(36, encString(1, "x"))))],
    ["request with no handler", encMsg(2, concat(seven, encMsg(17, bytes())))],
    ["tool call", encMsg(2, concat(seven, encMsg(11, call)))],
  ]

  /** Count what the client did for one frame before the server goes on. */
  async function outcome(payload: Uint8Array) {
    const next = [text("x"), turnEnded()]
    const { server, host } = start(
      { frames: [connectFrameProto(payload), ...next], oneChunk: true },
      { frames: next },
    )
    const error = errorOf(await host.turn())
    // A reply to an exec has two messages: the result, and the end of the exec.
    const isEnd = (sent: Uint8Array) => getFirstMsg(sent, 5) !== undefined
    const replies = server.writes.filter(
      (sent) => !isEnd(sent) || getFirstMsg(getFirstMsg(sent, 5)!, 2),
    )
    resetCursorBidiSessionsForTests()
    return { error: error?.upstreamType, replies: replies.length, ran: host.toolRuns.length }
  }

  for (const [kind, whole] of frames) {
    test(`a ${kind}, cut at each position: one reply or one stop, and no tool runs`, async () => {
      for (let length = 1; length < whole.length; length++) {
        const got = await outcome(whole.subarray(0, length))
        expect(got.replies + (got.error ? 1 : 0), `${length}: ${JSON.stringify(got)}`).toBe(1)
        expect(got.ran, `${length}`).toBe(0)
      }
    })

    test(`a ${kind} whose content is cut, with a correct length: one outcome, and no tool runs`, async () => {
      const field = whole[0]! >> 3
      const body = whole.subarray(2)
      // With no byte after the number there is no request in it, and no damage.
      for (let length = 3; length < body.length; length++) {
        const got = await outcome(encMsg(field, body.subarray(0, length)))
        expect(got.replies + (got.error ? 1 : 0), `${length}: ${JSON.stringify(got)}`).toBe(1)
        expect(got.ran, `${length}`).toBe(0)
      }
    })

    test(`a ${kind} with lost bytes after it: one reply or one stop, and no tool runs`, async () => {
      for (const tail of [bytes(0xff), bytes(0x9a), bytes(0x9a, 6), bytes(0x9a, 6, 5, 1)]) {
        const got = await outcome(concat(whole, tail))
        expect(got.replies + (got.error ? 1 : 0), JSON.stringify(got)).toBe(1)
        expect(got.ran).toBe(0)
      }
    })
  }

  for (const [kind, field, content] of REQUESTS) {
    test(`a ${kind} with a damaged id and a damaged envelope, or with a wrong type: a stop`, async () => {
      const badId = encMsg(field, concat(content, bytes(0x08, 0x87)))
      for (const payload of [concat(badId, bytes(0xff)), encVarintField(field, 7)]) {
        const got = await outcome(payload)
        expect(got).toEqual({ error: "cursor_tool_call_mismatch", replies: 0, ran: 0 })
      }
    })
  }
})

describe("a request and an exec field with a wrong type in one frame", () => {
  const seven = encVarintField(1, 7)
  const wrongExec = bytes(0x10, 0x01)
  const requests: Array<[string, Uint8Array]> = [
    ...REQUESTS.map(([kind, field, content]): [string, Uint8Array] => [
      kind,
      encMsg(field, concat(seven, content)),
    ]),
    ["mcp_state request", encMsg(2, concat(seven, encMsg(36, encString(1, "x"))))],
  ]
  for (const [kind, request] of requests) {
    for (const [where, payload] of [
      ["after", concat(request, wrongExec)],
      ["before", concat(wrongExec, request)],
    ] as const) {
      test(`bidi: the exec field ${where} a ${kind}: no write, one error, no wait`, async () => {
        const { server, host } = start({ frames: [connectFrameProto(payload)] })
        const events = await host.turn()
        expect(events.filter((ev) => ev.type === "stream_error")).toHaveLength(1)
        expect(errorOf(events)?.upstreamType).toBe("cursor_tool_call_mismatch")
        expect(server.writes).toEqual([])
        expect(host.toolRuns).toEqual([])
      })

      test(`unary: the exec field ${where} a ${kind}: one error, no tool, no wait`, async () => {
        // The connection stays open, so only the translator can end the reply.
        const body = new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(connectFrameProto(payload)),
        })
        const events: CanonicalEvent[] = []
        for await (const ev of translateCursorStream(body, { modelId: "m" })) events.push(ev)
        expect(events).toMatchObject([
          { type: "stream_error", retryable: false, upstreamType: "cursor_tool_call_mismatch" },
        ])
      })
    }

    for (const [what, payload] of [
      ["alone", request],
      ["with an unknown field after it", concat(request, encString(99, "new"))],
    ] as const) {
      test(`bidi, valid: a ${kind} ${what} gets one reply`, async () => {
        const next = [text("done"), turnEnded()]
        const { server, host } = start(
          { frames: [connectFrameProto(payload), ...next] },
          { frames: next },
        )
        expect(textOf(await host.turn())).toContain("done")
        const field = kind === "interaction query" ? 6 : kind.startsWith("KV") ? 3 : 2
        const replies = server.writes.flatMap((sent) => getFirstMsg(sent, field) ?? [])
        expect(replies.map((reply) => getFirstVarint(reply, 1))).toEqual([7])
      })
    }
  }
})
