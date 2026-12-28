/**
 * Tool calls of one Cursor reply, from the wire frames through the translator
 * to the core assembler. Each call must run with its own arguments, and a call
 * whose arguments never came must not run.
 *
 * @module ma-llm-cursor-plugin/response-stream.overlap.test
 */

import { describe, expect, test } from "bun:test"

import {
  A,
  anonymous,
  assemble,
  B,
  call,
  completed,
  exec,
  frame,
  type Input,
  LAYOUTS,
  MISMATCH,
  mcpArgs,
  resultWaiting,
  run,
  started,
  TURN_ENDED,
  text,
  toolUpdate,
  translate,
} from "./__fixtures__/overlap-frames.ts"
import { connectFrameProto, parseConnectFrames } from "./connect/stream.ts"
import { concat, encMsg, encVarintField } from "./proto/wire.ts"
import { CursorBidiEnvelopeTranslator } from "./response-stream-bidi.ts"

describe("overlapping calls keep their own input", () => {
  for (const [layout, wire] of LAYOUTS) {
    for (const order of ["AB", "BA"]) {
      test(`${layout}, completion order ${order}`, async () => {
        const ends = order.split("").map((n) => completed(n, n.toLowerCase()))
        const response = await run(...wire(started("A"), started("B"), ...ends, TURN_ENDED))
        expect(response.stopReason).toBe("tool_use")
        expect(response.stopDetails).toBeNull()
        expect(response.blocks).toEqual([A, B])
      })
    }

    test(`${layout}, text between the calls`, async () => {
      const response = await run(
        ...wire(
          started("A"),
          text("one"),
          started("B"),
          text("two"),
          completed("B", "b"),
          completed("A", "a"),
        ),
      )
      expect(response.blocks).toEqual([
        A,
        { type: "text", text: "one" },
        B,
        { type: "text", text: "two" },
      ])
    })

    // The decoder reads no argument parts. Such updates must change no call.
    test(`${layout}, interleaved updates of other kinds change no call`, async () => {
      const parts = [7, 15].flatMap((f) => [toolUpdate(f, "A", "x"), toolUpdate(f, "B", "y")])
      const response = await run(
        ...wire(started("A"), started("B"), ...parts, completed("A", "a"), completed("B", "b")),
      )
      expect(response.blocks).toEqual([A, B])
    })

    test(`${layout}, a completion with a different id is a call of its own`, async () => {
      const response = await run(...wire(started("A"), completed("B", "b"), TURN_ENDED))
      expect(response.blocks).toEqual([B])
      expect(response.stopDetails?.type).toBe("stream_closed_without_terminal")
    })

    test(`${layout}, a second start and a second completion change nothing`, async () => {
      const response = await run(
        ...wire(
          started("A"),
          started("B"),
          started("A"),
          completed("A", "a"),
          completed("A", "a"),
          completed("B", "b"),
        ),
      )
      expect(response.blocks).toEqual([A, B])
    })

    test(`${layout}, a start with arguments and its completion are one call`, async () => {
      const response = await run(...wire(started("A", "a"), completed("A", "a"), TURN_ENDED))
      expect(response.blocks).toEqual([A])
    })
  }

  test("two calls with no id", async () => {
    const bare = (field: number, n: string, value?: string) => toolUpdate(field, n, value, "")
    const response = await run(
      frame(bare(2, "A"), bare(2, "B"), bare(3, "B", "b"), bare(3, "A", "a")),
    )
    const calls = response.blocks.map((b) => (b.type === "tool_use" ? [b.name, b.input] : b))
    expect(calls).toEqual([
      ["DemoA", { v: "a" }],
      ["DemoB", { v: "b" }],
    ])
  })
})

describe("a call runs only when its arguments came", () => {
  for (const [name, end] of [
    ["the stream is cut", []],
    ["the turn ends", [frame(TURN_ENDED)]],
  ] as const) {
    test(`only an open call, ${name}: nothing runs`, async () => {
      await expect(run(frame(started("A")), ...end)).rejects.toMatchObject({
        streamErrorType: "stream_closed_without_terminal",
      })
    })

    test(`one open and one closed call, ${name}: only the closed call runs`, async () => {
      const response = await run(frame(started("A"), started("B"), completed("B", "b")), ...end)
      expect(response.blocks).toEqual([B])
    })
  }

  test("a completion with no arguments runs with an empty input", async () => {
    const response = await run(frame(started("A")), frame(completed("A")))
    expect(response.blocks).toEqual([call("A", {})])
  })
})

describe("an exec request ends the step, because the server then waits", () => {
  for (const [name, frames] of [
    ["separate starts", [frame(started("A")), frame(started("B"))]],
    ["starts in one frame", [frame(started("A"), started("B"))]],
  ] as const) {
    test(`${name}: only the named call runs`, async () => {
      const first = await resultWaiting(...frames, exec("A", "a"))
      expect(first.stopReason).toBe("tool_use")
      expect(first.blocks).toEqual([A])
      const second = await resultWaiting(...frames, exec("B", "b"))
      expect(second.stopReason).toBe("tool_use")
      expect(second.blocks).toEqual([B])
    })
  }

  test("one start and its request, with and without arguments", async () => {
    expect((await resultWaiting(frame(started("A")), exec("A", "a"))).blocks).toEqual([A])
    expect((await resultWaiting(frame(started("A")), exec("A"))).blocks).toEqual([call("A", {})])
  })

  test("the rest of the frame of the request is not lost, but no other call starts", async () => {
    // ConversationStateStructure.token_details (5): used (1) and maximum (2).
    const usage = encMsg(3, encMsg(5, concat(encVarintField(1, 1234), encVarintField(2, 9999))))
    const rest = concat(usage, frame(text("late"), started("B", "b")))
    const events = await translate([concat(frame(started("A")), exec("A", "a"), rest)])
    expect(JSON.stringify(events.find((ev) => ev.type === "message_delta"))).toContain("1234")
    expect((await assemble(events)).blocks).toEqual([A, { type: "text", text: "late" }])
  })

  test("a request for a call that already has its arguments", async () => {
    const response = await resultWaiting(frame(started("A", "a"), started("B")), exec("A", "a"))
    expect(response.blocks).toEqual([A])
  })

  test("a request with no id, and one open call of that tool", async () => {
    const response = await resultWaiting(frame(started("A"), started("B")), exec("A", "a", ""))
    expect(response.blocks).toEqual([A])
  })

  test("a start with no id, and a request with an id", async () => {
    const response = await resultWaiting(frame(anonymous(2, "A")), exec("A", "a"))
    expect(response.blocks).toMatchObject([{ name: "DemoA", input: { v: "a" } }])
  })
})

describe("an event that matches no single open call fails at once", () => {
  const twoOfOneTool = frame(toolUpdate(2, "A", undefined, "x"), toolUpdate(2, "A", undefined, "y"))
  const cases: Array<[string, Uint8Array[]]> = [
    ["request, same id, other tool", [frame(started("A")), exec("B", "b", "call_A")]],
    ["request, same id, other provider", [frame(started("A")), exec("A", "a", "call_A", "other")]],
    ["request, other id", [frame(started("A")), exec("A", "a", "call_X")]],
    ["request, no id, two open calls of the tool", [twoOfOneTool, exec("A", "a", "")]],
    ["request, no id, other tool", [frame(started("A")), exec("B", "b", "")]],
    ["request, an id that looks like a key", [frame(anonymous(2, "A")), exec("B", "b", "no-id:A")]],
    ["interaction query", [frame(started("A")), encMsg(7, encVarintField(1, 1))]],
    ["completion, same id, other tool", [frame(started("A"), toolUpdate(3, "B", "b", "call_A"))]],
    ["completion, no id, two open calls", [twoOfOneTool, frame(anonymous(3, "A", "a"))]],
    ["start, same id, other tool", [frame(started("A"), toolUpdate(2, "B", "b", "call_A"))]],
    ["two starts with no id", [frame(anonymous(2, "A"), anonymous(2, "A", "a"))]],
    [
      "a closed call before the conflict",
      [frame(started("B", "b"), started("A")), exec("B", "z", "call_A")],
    ],
  ]
  for (const [name, payloads] of cases) {
    test(name, async () => {
      await expect(resultWaiting(...payloads)).rejects.toMatchObject(MISMATCH)
    })
  }
})

describe("a call is matched by its full wire id", () => {
  const start = (n: string, id: string, value?: string) => frame(toolUpdate(2, n, value, id))
  const end = (n: string, id: string, value?: string) => frame(toolUpdate(3, n, value, id))
  const LONG = "x".repeat(64)
  const pairs: Array<[string, string, string]> = [
    ["a replaced character", "call:2", "call_2"],
    ["a replaced character, other order", "call_2", "call:2"],
    ["two long ids", `${LONG}_1`, `${LONG}_2`],
    ["a long id and its first characters", LONG, `${LONG}_2`],
    ["the same first segment", "call_1\nfc_1", "call_1\nfc_2"],
    ["the same first segment after replacement", "call:1\nfc_1", "call_1\nfc_1"],
  ]
  for (const [name, first, second] of pairs) {
    const cases: Array<[string, Uint8Array[]]> = [
      // One tool, so that only the id can tell the two calls apart.
      ["exec request", [start("A", first), exec("A", "b", second)]],
      ["completion", [start("A", first), end("A", second, "b")]],
      ["start with arguments", [start("A", first), start("A", second, "b")]],
      ["empty start", [start("A", first), start("A", second)]],
      [
        "start after the first call closed",
        [frame(toolUpdate(2, "A", "a", first), toolUpdate(2, "A", "b", second))],
      ],
      ["completion after the first call closed", [end("A", first, "a"), end("A", second, "b")]],
      ["exec request after the first call closed", [end("A", first, "a"), exec("A", "b", second)]],
    ]
    for (const [event, payloads] of cases) {
      test(`${name}, ${event}: no call runs`, async () => {
        await expect(resultWaiting(...payloads)).rejects.toMatchObject(MISMATCH)
      })
    }
  }

  test("a shared second segment is not a match, and the calls stay apart", async () => {
    const response = await run(
      frame(
        toolUpdate(2, "A", undefined, "call_1\nfc_1"),
        toolUpdate(2, "A", undefined, "call_2\nfc_1"),
        toolUpdate(3, "A", "b", "call_2\nfc_1"),
        toolUpdate(3, "A", "a", "call_1\nfc_1"),
      ),
    )
    expect(response.blocks).toEqual([
      { type: "tool_use", id: "call_1", name: "DemoA", input: { v: "a" } },
      { type: "tool_use", id: "call_2", name: "DemoA", input: { v: "b" } },
    ])
  })

  const valid: Array<[string, string, string, string]> = [
    ["replaced character", "call:2", "call:2", "call_2"],
    ["long id", `${LONG}_1`, `${LONG}_1`, LONG],
    ["two segments", "call_1\nfc_1", "call_1\nfc_1", "call_1"],
    ["two segments, then one", "call_1\nfc_1", "call_1", "call_1"],
    ["one segment, then two", "call_1", "call_1\nfc_1", "call_1"],
  ]
  for (const [name, first, second, id] of valid) {
    const block = { type: "tool_use" as const, id, name: "DemoA", input: { v: "a" } }
    test(`${name}: one real call runs one time`, async () => {
      const byExec = await resultWaiting(start("A", first), exec("A", "a", second))
      expect(byExec.blocks).toEqual([block])
      const again = toolUpdate(3, "A", "a", first)
      const byCompletion = await run(
        frame(toolUpdate(2, "A", undefined, first), toolUpdate(3, "A", "a", second), again),
      )
      expect(byCompletion.blocks).toEqual([block])
      const byRepeat = await run(
        frame(toolUpdate(2, "A", undefined, first), toolUpdate(2, "A", "a", second), again),
      )
      expect(byRepeat.blocks).toEqual([block])
    })
  }

  test("a short id that became long does not match a different long id", async () => {
    const payloads = [
      start("A", "call_1"),
      start("A", "call_1\nfc_1"),
      exec("A", "b", "call_1\nfc_2"),
    ]
    await expect(resultWaiting(...payloads)).rejects.toMatchObject(MISMATCH)
  })

  test("a call with no id takes the id of its completion", async () => {
    const response = await run(
      frame(anonymous(2, "A"), toolUpdate(3, "A", "a", "x"), toolUpdate(3, "A", "a", "x")),
    )
    expect(response.blocks).toMatchObject([{ name: "DemoA", input: { v: "a" } }])
    expect(response.blocks).toHaveLength(1)
  })

  test("a start with no id field, as proto3 sends it", async () => {
    const bare = encMsg(2, encMsg(2, encMsg(15, encMsg(1, mcpArgs("A", undefined, "")))))
    const response = await resultWaiting(frame(bare), exec("A", "a", "call_A"))
    expect(response.blocks).toMatchObject([{ name: "DemoA", input: { v: "a" } }])
  })
})

describe("an event with no id can be for a closed call too", () => {
  const open = toolUpdate(2, "A", undefined, "q")
  const closed = toolUpdate(2, "A", "a", "p")
  const other = toolUpdate(2, "B", undefined, "r")
  const cases: Array<[string, Uint8Array[]]> = [
    ["exec request, closed then open", [frame(closed, open), exec("A", "a", "")]],
    ["exec request, open then closed", [frame(open), frame(closed), exec("A", "a", "")]],
    ["completion, closed then open", [frame(closed, open), frame(anonymous(3, "A", "a"))]],
    ["completion, open then closed", [frame(open), frame(closed, anonymous(3, "A", "a"))]],
    [
      "completion, two closed calls",
      [frame(other, closed, toolUpdate(2, "A", "b", "q")), frame(anonymous(3, "A", "a"))],
    ],
    ["start, one closed call", [frame(other, closed), frame(anonymous(2, "A"))]],
    [
      "completion with an id, a closed call with no id, other input",
      [frame(other, anonymous(2, "A", "a")), frame(toolUpdate(3, "A", "b", "p"))],
    ],
  ]
  for (const [name, payloads] of cases) {
    test(`${name}: no call runs`, async () => {
      await expect(resultWaiting(...payloads)).rejects.toMatchObject(MISMATCH)
    })
  }

  test("one closed call of the tool, and an open call of a different tool", async () => {
    const response = await resultWaiting(frame(other, closed), exec("A", "a", ""))
    expect(response.blocks).toEqual([{ ...A, id: "p" }])
  })
})

describe("a known id segment is never lost", () => {
  const start = (id: string) => frame(toolUpdate(2, "A", undefined, id))
  for (const padded of ["x\n\n\n", "x\r\n \r\n", `x\n${" ".repeat(9)}`, "x"]) {
    const name = JSON.stringify(padded)
    test(`${name} after x\\nf: the request for x\\ng does not match`, async () => {
      const starts = [start("x\nf"), start(padded)]
      await expect(resultWaiting(...starts, exec("A", "b", "x\ng"))).rejects.toMatchObject(MISMATCH)
      const completion = frame(toolUpdate(3, "A", "b", "x\ng"))
      await expect(resultWaiting(...starts, completion)).rejects.toMatchObject(MISMATCH)
    })

    test(`${name} before or after x\\nf: the request for x\\nf runs`, async () => {
      for (const starts of [
        [start("x\nf"), start(padded)],
        [start(padded), start("x\nf")],
      ]) {
        const response = await resultWaiting(...starts, exec("A", "a", "x\nf"))
        expect(response.blocks).toEqual([{ ...A, id: "x" }])
      }
    })
  }
})

describe("two events of one call must give the same input", () => {
  // B stays open, so that the reply goes on after the start of A.
  const starts = (value?: string | Input) => frame(started("B"), toolUpdate(2, "A", value))
  const events: Array<[string, (value?: string | Input) => Uint8Array]> = [
    ["exec request", (value) => exec("A", value)],
    ["completion", (value) => frame(toolUpdate(3, "A", value))],
    ["repeated start", (value) => frame(toolUpdate(2, "A", value))],
  ]
  for (const [name, event] of events) {
    test(`${name} with a different input: no call runs`, async () => {
      await expect(resultWaiting(starts("a"), event("b"))).rejects.toMatchObject(MISMATCH)
    })

    test(`${name} with one more argument: no call runs`, async () => {
      const more = event({ v: "a", limit: "1" })
      await expect(resultWaiting(starts("a"), more)).rejects.toMatchObject(MISMATCH)
    })

    test(`${name} with a different key order, or with no input, is not a conflict`, async () => {
      const input = { v: "a", o: { x: "1", y: "2" } }
      const reordered = { o: { y: "2", x: "1" }, v: "a" }
      for (const second of [reordered, undefined]) {
        const response = await run(starts(input), event(second))
        expect(response.blocks).toEqual([call("A", input)])
      }
    })
  }

  test("a completion with no input, then a request with one: no call runs", async () => {
    const payloads = [starts(), frame(toolUpdate(3, "A")), exec("A", "a")]
    await expect(resultWaiting(...payloads)).rejects.toMatchObject(MISMATCH)
  })

  test("a request with no start, then a different completion: no call runs", async () => {
    for (const end of [completed("A", "b"), toolUpdate(3, "B", "a", "call_A")]) {
      await expect(resultWaiting(exec("A", "a"), frame(end))).rejects.toMatchObject(MISMATCH)
    }
    await expect(resultWaiting(exec("A", "a"), exec("A", "b"))).rejects.toMatchObject(MISMATCH)
  })
})

describe("a repeated start can bring the arguments", () => {
  for (const [layout, wire] of LAYOUTS) {
    test(layout, async () => {
      const response = await run(...wire(started("A"), started("A", "a")))
      expect(response.blocks).toEqual([A])
      expect(response.stopDetails).toBeNull()
    })
  }

  test("a third start changes nothing", async () => {
    const response = await run(frame(started("A"), started("A", "a"), started("A", "a")))
    expect(response.blocks).toEqual([A])
  })
})

describe("the normal sequence does not change", () => {
  const usage = { inputTokens: 0, outputTokens: 0 }
  const toolEvents = (index: number, n: string, input: Record<string, unknown>) => [
    { type: "tool_use_start", index, id: `call_${n}`, name: `Demo${n}` },
    { type: "tool_use_input_delta", index, partialJson: JSON.stringify(input) },
    { type: "tool_use_stop", index, input },
  ]
  const message = (...events: object[]) => [
    { type: "message_start", messageId: "m", modelId: "m", initialUsage: usage },
    ...events,
    { type: "message_delta", stopReason: "tool_use", usage },
    { type: "message_stop" },
  ]

  test("two sequential calls", async () => {
    const events = await translate([
      frame(started("A"), completed("A", "a"), started("B"), completed("B", "b"), TURN_ENDED),
    ])
    expect(events).toMatchObject(
      message(...toolEvents(0, "A", { v: "a" }), ...toolEvents(1, "B", { v: "b" })),
    )
    expect((await assemble(events)).blocks).toEqual([A, B])
  })

  test("a start with arguments ends the step at once", async () => {
    const events = await translate([frame(started("A", "a")), frame(started("B", "b"))])
    expect(events).toMatchObject(message(...toolEvents(0, "A", { v: "a" })))
  })

  test("completions with no start", async () => {
    const events = await translate([
      frame(completed("A", "a")),
      frame(completed("B", "b")),
      frame(TURN_ENDED),
    ])
    expect(events).toMatchObject(
      message(...toolEvents(0, "A", { v: "a" }), ...toolEvents(1, "B", { v: "b" })),
    )
  })
})

describe("bidi path (default)", () => {
  test("only exec requests run, each with its own input", async () => {
    const translator = new CursorBidiEnvelopeTranslator({ modelId: "m" })
    const push = (payload: Uint8Array) =>
      translator.push(parseConnectFrames(connectFrameProto(payload))[0]!)
    expect(push(frame(started("A"), started("B"), completed("B", "z"))).events).toEqual([])
    const first = push(exec("A", "a"))
    expect(first.pauseForToolUse).toBe(true)
    expect(translator.getPendingExec()?.toolCallId).toBe("call_A")
    expect((await assemble(first.events)).blocks).toEqual([A])
    translator.clearAfterMcpReply()
    // A new request has a new exec number. The helper always writes 7.
    const second = push(encMsg(2, concat(encVarintField(1, 8), encMsg(11, mcpArgs("B", "b")))))
    expect(translator.getPendingExec()?.toolCallId).toBe("call_B")
    expect((await assemble(second.events)).blocks).toEqual([B])
  })
})
