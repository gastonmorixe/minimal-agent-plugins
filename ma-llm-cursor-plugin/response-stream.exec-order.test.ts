/**
 * An exec request that comes before the other events of its call, or after its
 * completion. The input of the request must not get lost, and the reply goes on.
 *
 * @module ma-llm-cursor-plugin/response-stream.exec-order.test
 */

import { describe, expect, test } from "bun:test"

import {
  A,
  B,
  call,
  completed,
  errorTrailer,
  exec,
  frame,
  type Input,
  MISMATCH,
  resultWaiting,
  runWire,
  started,
  TURN_ENDED,
  text,
  toolUpdate,
} from "./__fixtures__/overlap-frames.ts"
import { concat } from "./proto/wire.ts"

// 0.1.2 gave the same blocks for each of these replies, but not for the two with an empty
// start: it ran B with an empty input when its exec request came in a later frame.
describe("an exec request after a completion with no start does not end the step", () => {
  const done = [frame(completed("A", "a")), exec("A", "a")]
  const more = { type: "text" as const, text: "more" }
  const cases: Array<[string, Uint8Array[], unknown[]]> = [
    ["text", [frame(text("more"))], [A, more]],
    ["a second completion", [frame(completed("B", "b"))], [A, B]],
    ["a second completion and its request", [frame(completed("B", "b")), exec("B", "b")], [A, B]],
    ["a second start with arguments", [frame(started("B", "b"))], [A, B]],
    ["a second empty start and its request", [frame(started("B")), exec("B", "b")], [A, B]],
    [
      "a second empty start, its request and its completion",
      [frame(started("B")), exec("B", "b"), frame(completed("B", "b"))],
      [A, B],
    ],
  ]
  for (const [name, rest, blocks] of cases) {
    for (const [layout, payloads] of [
      ["separate frames", [...done, ...rest, frame(TURN_ENDED)]],
      ["one frame", [concat(...done, ...rest, frame(TURN_ENDED))]],
    ] as const) {
      test(`${name}, ${layout}`, async () => {
        const response = await runWire([...payloads])
        expect(response.stopReason).toBe("tool_use")
        expect(response.stopDetails).toBeNull()
        expect(response.blocks).toEqual(blocks as never)
      })
    }
  }

  test("the end of the stream with no trailer: A runs one time", async () => {
    const response = await runWire(done)
    expect(response.stopReason).toBe("tool_use")
    expect(response.blocks).toEqual([A])
  })

  for (const code of ["unavailable", "canceled", "resource_exhausted"]) {
    test(`the error ${code} of the server reaches the host, and no call runs`, async () => {
      for (const payloads of [done, [concat(...done)], [...done, frame(text("more"))]]) {
        await expect(runWire(payloads, errorTrailer(code))).rejects.toMatchObject({
          streamErrorType: code,
        })
      }
    })
  }
})

describe("an empty event does not replace the input of an exec request", () => {
  const full = { v: "a" }
  /** An id, or "" for none. */
  const ends = (id: string, input?: Input) => frame(toolUpdate(3, "A", input, id))
  const asks = (id: string, input?: Input) => exec("A", input, id)
  const ids: Array<[string, string, string]> = [
    ["the same id", "call_A", "call_A"],
    ["a short id on the completion", "call_A\nfc_1", "call_A"],
    ["a short id on the request", "call_A", "call_A\nfc_1"],
    ["no id on the completion", "call_A", ""],
    ["no id on the request", "", "call_A"],
  ]
  for (const [name, asked, ended] of ids) {
    test(`request, then empty completion, ${name}: the input of the request runs`, async () => {
      const response = await runWire([asks(asked, full), ends(ended), frame(TURN_ENDED)])
      expect(response.blocks).toEqual([A])
    })

    test(`request, empty start, empty completion, ${name}: no empty input runs`, async () => {
      const start = frame(toolUpdate(2, "A", undefined, asked || ended))
      const response = await runWire([asks(asked, full), start, ends(ended), frame(TURN_ENDED)])
      expect(response.blocks).toEqual([A])
    })

    test(`empty completion, then request, ${name}: no call runs`, async () => {
      const reply = runWire([ends(ended), asks(asked, full), frame(TURN_ENDED)])
      await expect(reply).rejects.toMatchObject(MISMATCH)
    })

    test(`request, then a completion with a different input, ${name}: no call runs`, async () => {
      const reply = runWire([asks(asked, full), ends(ended, { v: "b" }), frame(TURN_ENDED)])
      await expect(reply).rejects.toMatchObject(MISMATCH)
    })

    test(`empty request, then empty completion, ${name}: the call runs`, async () => {
      const response = await runWire([asks(asked), ends(ended), frame(TURN_ENDED)])
      expect(response.blocks).toEqual([call("A", {})])
    })
  }

  test("an empty start after the request ends the step with the input of the request", async () => {
    const response = await resultWaiting(asks("call_A", full), frame(started("A")))
    expect(response.blocks).toEqual([A])
  })

  test("a completion that can be for two requests: no call runs", async () => {
    const two: Array<[string, string, string]> = [
      ["x\nf", "x\ng", "x"],
      ["x", "y", ""],
      ["", "", "x"],
      ["", "", ""],
    ]
    for (const [first, second, ended] of two) {
      const payloads = [asks(first, full), asks(second, { v: "b" }), ends(ended), frame(TURN_ENDED)]
      await expect(runWire(payloads)).rejects.toMatchObject(MISMATCH)
    }
  })

  test("two requests and two empty completions, in the two orders", async () => {
    const one = { type: "tool_use" as const, id: "x", name: "DemoA", input: { v: "a" } }
    const two = { ...one, id: "y", input: { v: "b" } }
    const asked = [asks("x", full), asks("y", { v: "b" })]
    const response = await runWire([...asked, ends("x"), ends("y"), frame(TURN_ENDED)])
    expect(response.blocks).toEqual([one, two])
    const reverse = await runWire([...asked, ends("y"), ends("x"), frame(TURN_ENDED)])
    expect(reverse.blocks).toEqual([two, one])
  })

  test("a request with no id belongs to one call only", async () => {
    const other = frame(toolUpdate(3, "A", { v: "b" }, "y"))
    const response = await runWire([asks("", full), ends("x"), other, frame(TURN_ENDED)])
    expect(response.blocks.map((b) => (b.type === "tool_use" ? [b.id, b.input] : b))).toEqual([
      ["x", { v: "a" }],
      ["y", { v: "b" }],
    ])
  })
})

describe("an input goes only from a request to its own call", () => {
  const full = { v: "a" }
  /** Events of one tool. The id is "" for none. */
  const starts = (id: string, input?: Input) => frame(toolUpdate(2, "A", input, id))
  const ends = (id: string, input?: Input) => frame(toolUpdate(3, "A", input, id))
  const asks = (id: string, input?: Input) => exec("A", input, id)

  const rejected: Array<[string, Uint8Array[]]> = [
    ["request x, start y, completion with no id", [asks("x", full), starts("y"), ends("")]],
    [
      "request x, start y, completion with no id and the input of x",
      [asks("x", full), starts("y"), ends("", full)],
    ],
    [
      "request x-f, start x-g, completion with no id",
      [asks("x\nf", full), starts("x\ng"), ends("")],
    ],
    [
      "request x-f, start x-g, completion with the short id",
      [asks("x\nf", full), starts("x\ng"), ends("x")],
    ],
    [
      "request x-f, start x-g, start with the short id",
      [asks("x\nf", full), starts("x\ng"), starts("x")],
    ],
    [
      "request with no id, two starts, completion of one",
      [asks("", full), starts("x"), starts("y"), ends("x")],
    ],
    [
      "request with no id, start x, completion y with no start",
      [asks("", full), starts("x"), ends("y")],
    ],
    ["request with no id, empty request x, completion x", [asks("", full), asks("x"), ends("x")]],
    ["request with no id, empty request x, start x", [asks("", full), asks("x"), starts("x")]],
    ["request with no id, start x, empty request x", [asks("", full), starts("x"), asks("x")]],
    ["request x, start with no id, empty request", [asks("x", full), starts(""), asks("")]],
    [
      "request x, start y, the request again with no id",
      [asks("x", full), starts("y"), asks("", full)],
    ],
    ["request x, start y, empty request with no id", [asks("x", full), starts("y"), asks("")]],
    [
      "request x-f, start x-g, the request again with the short id",
      [asks("x\nf", full), starts("x\ng"), asks("x", full)],
    ],
  ]
  for (const [name, payloads] of rejected) {
    test(`${name}: no call runs`, async () => {
      for (const wire of [
        [...payloads, frame(TURN_ENDED)],
        [concat(...payloads, frame(TURN_ENDED))],
      ]) {
        await expect(runWire(wire)).rejects.toMatchObject(MISMATCH)
      }
    })
  }

  const valid: Array<[string, Uint8Array[], Array<[string, Input]>]> = [
    ["full ids", [asks("x\nf", full), starts("x\nf"), ends("x\nf")], [["x", full]]],
    ["short request, full start", [asks("x", full), starts("x\nf"), ends("x")], [["x", full]]],
    ["full request, short start", [asks("x\nf", full), starts("x"), ends("x\nf")], [["x", full]]],
    ["completion with no id", [asks("x\nf", full), starts("x"), ends("")], [["x", full]]],
    ["request with no id", [asks("", full), starts("x"), ends("x")], [["x", full]]],
    ["request and completion with no id", [asks("", full), starts("x"), ends("")], [["x", full]]],
    ["no start", [asks("x\nf", full), ends("x")], [["x", full]]],
    [
      "request x, then y with its own empty completion",
      [asks("x", full), starts("y"), ends("y"), ends("x")],
      [["y", {}]],
    ],
    [
      "request x, then y with its own request",
      [asks("x", full), starts("y"), asks("y", { v: "b" })],
      [["y", { v: "b" }]],
    ],
    [
      "request x and its completion, then y with no start and no arguments",
      [asks("x", full), ends("x"), ends("y")],
      [
        ["x", full],
        ["y", {}],
      ],
    ],
    [
      "request with no id, two starts, and completions with arguments",
      [asks("", full), starts("x"), starts("y"), ends("x", full), ends("y", { v: "b" })],
      [
        ["x", full],
        ["y", { v: "b" }],
      ],
    ],
  ]
  for (const [name, payloads, blocks] of valid) {
    test(`${name}: each call has its own input`, async () => {
      const response = await runWire([...payloads, frame(TURN_ENDED)])
      expect(response.stopDetails).toBeNull()
      expect(response.blocks.map((b) => (b.type === "tool_use" ? [b.id, b.input] : b))).toEqual(
        blocks,
      )
    })
  }

  test("a call with no id and a request with an id: the call gets the input", async () => {
    const response = await runWire([asks("x", full), starts(""), ends(""), frame(TURN_ENDED)])
    expect(response.blocks).toMatchObject([{ name: "DemoA", input: full }])
  })
})
