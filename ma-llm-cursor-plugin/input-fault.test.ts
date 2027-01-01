/**
 * Tool input that cannot be decoded must not run a tool, not as `{}` and not
 * with a part missing. Each case goes through the real decoder, the translator
 * and the core assembler, on the unary path and on the bidi path.
 *
 * @module ma-llm-cursor-plugin/input-fault.test
 */

import { describe, expect, test } from "bun:test"

import {
  bytes,
  entries,
  entry,
  exec,
  mcpArgs,
  runBidi,
  update,
  value,
  wrongLength,
} from "./__fixtures__/input-frames.ts"
import { useNoCarryFiles } from "./__fixtures__/no-carry-files.ts"
import {
  call,
  frame,
  MISMATCH,
  runWire,
  started,
  TURN_ENDED,
} from "./__fixtures__/overlap-frames.ts"
import { extractServerTextEvents } from "./proto/agent-run.ts"
import { decodeAgentServerMcpState } from "./proto/exec-mcp-state.ts"
import { decodeAgentServerExec, findUnsupportedExec } from "./proto/exec-server-decode.ts"
import { decodeInteractionQuery } from "./proto/interaction-query.ts"
import { decodeKvServerMessage } from "./proto/kv.ts"
import { concat, encKey, encMsg, encString, encVarint, encVarintField } from "./proto/wire.ts"

useNoCarryFiles()

const END = frame(TURN_ENDED)
/** A valid request of each native kind that MA runs. */
const NATIVE_EXECS = [2, 3, 4, 5, 7, 8, 9, 14, 20].map((no): [number, Uint8Array] => [
  no,
  encMsg(2, concat(encVarintField(1, 7), encMsg(no, encString(1, "x")))),
])
const NONE = new Uint8Array()
const NESTED = { path: "a", opts: { deep: [1, "two", { x: true }], none: null }, n: -2.5 }

/** A value with this number of levels. */
const deep = (levels: number) => {
  let body = value("x")
  for (let i = 1; i < levels; i++) body = encMsg(6, encMsg(1, body))
  return body
}

/** The unary replies that can give a call its arguments. */
const unary = (args: Uint8Array): Array<[string, Uint8Array[]]> => [
  ["completion", [frame(update(3, args)), END]],
  ["start and completion", [frame(started("A")), frame(update(3, args)), END]],
  // A start with no arguments is only a start.
  ...(args.length > 0
    ? [["start with arguments", [frame(update(2, args)), END]] as [string, Uint8Array[]]]
    : []),
  ["start and exec request", [frame(started("A")), exec(args)]],
  ["exec request and completion", [exec(args), frame(update(3, args)), END]],
]

describe("valid input runs with each argument", () => {
  const unknownField = concat(
    encString(99, "new"),
    encVarintField(98, 5),
    bytes(0x9d, 6, 1, 2, 3, 4),
  )
  // -1 as an int64 has 10 bytes. The group (field 97) has a field in it.
  const tenBytes = concat(encKey(96, 0), encVarintField(1, -1).subarray(1))
  const group = concat(bytes(0x8b, 6), encString(1, "in"), bytes(0x8c, 6))
  const newer = concat(unknownField, tenBytes, group)
  const cases: Array<[string, Uint8Array, Record<string, unknown>]> = [
    ["no arguments", NONE, {}],
    ["an empty object and an empty list", entries({ o: {}, l: [] }), { o: {}, l: [] }],
    ["nested objects and lists", entries(NESTED), NESTED],
    ["a real null", entries({ v: null }), { v: null }],
    [
      "an empty string, zero and false",
      entries({ s: "", n: 0, b: false }),
      { s: "", n: 0, b: false },
    ],
    ["an empty key", entries({ "": "x" }), { "": "x" }],
    ["a string that starts with a byte order mark", entries({ v: "\uFEFFa" }), { v: "\uFEFFa" }],
    ["a repeated key: the last one counts", concat(entries({ v: 1 }), entries({ v: 2 })), { v: 2 }],
    [
      "an unknown field between two entries",
      concat(entries({ a: 1 }), newer, entries({ b: 2 })),
      { a: 1, b: 2 },
    ],
    [
      "an unknown field in an entry",
      encMsg(2, concat(newer, encString(1, "v"), newer, encMsg(2, value(1)))),
      { v: 1 },
    ],
    ["an unknown field in a value", entry("v", concat(newer, value("x"), newer)), { v: "x" }],
    [
      "an unknown field in an object and in a list",
      concat(
        entry("o", encMsg(5, concat(newer, entry("k", value(1), 1)))),
        entry("l", encMsg(6, concat(newer, encMsg(1, value(1))))),
      ),
      { o: { k: 1 }, l: [1] },
    ],
  ]
  for (const [name, args, input] of cases) {
    test(name, async () => {
      for (const [way, payloads] of unary(args)) {
        const { blocks } = await runWire(payloads)
        expect(blocks, way).toEqual([call("A", input)])
      }
      const bidi = await runBidi(exec(args))
      expect(bidi.ran).toEqual([call("A", input)])
      expect(bidi.replies).toEqual([])
    })
  }

  test("the key __proto__ is an argument as the others", async () => {
    const args = concat(entry("__proto__", value({ v: "x" })), entries({ a: 1 }))
    const { blocks } = await runWire([frame(update(3, args)), END])
    const bidi = await runBidi(exec(args))
    for (const [block] of [blocks, bidi.ran]) {
      const input = (block as { input: Record<string, unknown> }).input
      expect(Object.keys(input)).toEqual(["__proto__", "a"])
      expect(input.v).toBeUndefined()
    }
  })
})

/** No call runs: the unary reply ends with an error, and the bidi exec gets an error result. */
async function expectNoRun(args: Uint8Array) {
  for (const [way, payloads] of unary(args)) {
    await expect(runWire(payloads), way).rejects.toMatchObject(MISMATCH)
  }
  const bidi = await runBidi(exec(args))
  expect(bidi).toEqual({
    ran: [],
    started: false,
    failure: undefined,
    idle: false,
    replies: [{ id: 7, isError: true }],
  })
}

describe("damaged input runs no call", () => {
  const text = encString(3, "hello")
  const good = entries({ ok: "1" })
  const cases: Array<[string, Uint8Array]> = [
    ["an entry with an invalid wire type", encMsg(2, bytes(0xff, 0xff))],
    ["an entry with no bytes", encMsg(2, NONE)],
    ["an entry with no key", encMsg(2, encMsg(2, value("x")))],
    ["an entry with no value", encMsg(2, encString(1, "v"))],
    ["a key that is not a string", encMsg(2, concat(encVarintField(1, 1), encMsg(2, value("x"))))],
    [
      "a value field that is not a message",
      encMsg(2, concat(encString(1, "v"), encVarintField(2, 1))),
    ],
    ["an entry that is not a message", encVarintField(2, 1)],
    ["a value with no bytes", entry("v", NONE)],
    ["a value with only an unknown kind", entry("v", encString(9, "new"))],
    ["a value with two kinds", entry("v", concat(value("x"), value(1)))],
    ["a string that is not UTF-8", entry("v", concat(bytes(0x1a, 2, 0xff, 0xfe)))],
    ["a key that is not UTF-8", encMsg(2, concat(bytes(0x0a, 1, 0xff), encMsg(2, value("x"))))],
    ["a number with 4 bytes", entry("v", bytes(0x15, 0, 0, 0, 0))],
    ["a number that JSON does not have", entry("v", value(Number.NaN))],
    ["a bool that is not a varint", entry("v", encString(4, "x"))],
    ["a null that is not a varint", entry("v", encString(1, "x"))],
    [
      "a list item with no kind",
      entry("v", encMsg(6, concat(encMsg(1, value(1)), encMsg(1, NONE)))),
    ],
    ["a list item that is not a message", entry("v", encMsg(6, encVarintField(1, 1)))],
    ["a bad entry in an object", entry("v", encMsg(5, encMsg(1, encString(1, "k"))))],
    ["field number 0", entry("v", concat(value("x"), bytes(0x02, 0)))],
    ["too many levels", entry("v", deep(501))],
    ["a varint that does not end", entry("v", concat(bytes(0x20), new Uint8Array(11).fill(0xff)))],
    ["an end of a group with no start", entry("v", concat(value("x"), bytes(0x8c, 6)))],
    ["a group with no end", entry("v", concat(value("x"), bytes(0x8b, 6)))],
    [
      "a bad entry between two valid entries",
      concat(good, encMsg(2, bytes(0xff)), entries({ z: 1 })),
    ],
    ["a bad value between two valid values", concat(good, entry("v", NONE), entries({ z: 1 }))],
    ...[-1, 1].flatMap(
      (delta): Array<[string, Uint8Array]> => [
        [
          `a string length that is wrong by ${delta}`,
          entry("v", wrongLength(3, bytes(...text.subarray(2)), delta)),
        ],
        [
          `a value length that is wrong by ${delta}`,
          encMsg(2, concat(encString(1, "v"), wrongLength(2, text, delta))),
        ],
        [
          `a key length that is wrong by ${delta}`,
          encMsg(2, concat(wrongLength(1, bytes(0x76), delta), encMsg(2, text))),
        ],
      ],
    ),
  ]
  for (const [name, args] of cases) test(name, () => expectNoRun(args))

  test("an entry that is cut at each position", async () => {
    const full = concat(encString(1, "opts"), encMsg(2, value(NESTED)))
    for (let end = 0; end < full.length; end++) await expectNoRun(encMsg(2, full.subarray(0, end)))
  }, 30_000)

  test("a wrong length of an entry, and of each message around it", async () => {
    for (const delta of [-1, 1]) {
      const args = mcpArgs(wrongLength(2, concat(encString(1, "v"), encMsg(2, text)), delta))
      const wraps: Array<(inner: Uint8Array) => Uint8Array> = [
        (inner) => encMsg(1, inner),
        (inner) => encMsg(15, inner),
        (inner) => concat(encString(1, "call_A"), encMsg(2, inner)),
        (inner) => encMsg(3, inner),
        (inner) => encMsg(1, inner),
      ]
      expect(
        extractServerTextEvents(wraps.reduce((b, wrap) => wrap(b), args))[0]?.fault,
      ).toBeString()
      const whole = mcpArgs(entries({ v: "hello" }))
      const lies = [1, 15, 2, 3, 1]
      for (const [level, field] of lies.entries()) {
        const payload = wraps.reduce((body, wrap, i) => {
          if (i !== level) return wrap(body)
          const lie = wrongLength(field, body, delta)
          return field === 2 ? concat(encString(1, "call_A"), lie) : lie
        }, whole)
        await expect(runWire([payload, END]), `level ${level}`).rejects.toMatchObject(MISMATCH)
      }
    }
  })

  test("a reply frame that is cut at each position", async () => {
    const args = entries({ v: "a", w: NESTED })
    const done = frame(update(3, args))
    const asked = exec(args)
    for (let end = 1; end < done.length; end++) {
      await expect(runWire([done.subarray(0, end), END]), `${end}`).rejects.toMatchObject(MISMATCH)
    }
    for (let end = 1; end < asked.length; end++) {
      const cut = asked.subarray(0, end)
      await expect(runWire([frame(started("A")), cut]), `${end}`).rejects.toMatchObject(MISMATCH)
      const got = decodeAgentServerExec(cut)
      expect(got?.fault, `${end}`).toBeDefined()
      expect([got?.input, got?.toolName, got?.maToolName]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
    }
  })

  test("a call, an update or a request that is not a message: no call of the unary reply runs", async () => {
    const valid = frame(update(3, entries({ v: "b" }), "B"))
    const damaged = [frame(encVarintField(3, 1)), encVarintField(1, 1), encVarintField(2, 1)]
    for (const payload of damaged) {
      await expect(runWire([valid, payload, END])).rejects.toMatchObject(MISMATCH)
    }
  })

  test("a damaged request after a valid one in the same frame", async () => {
    const both = concat(exec(entries({ v: "b" }), "B"), exec(encMsg(2, bytes(0xff))))
    await expect(runWire([both, END])).rejects.toMatchObject(MISMATCH)
  })

  test("a damaged call next to a valid call: no call of the unary reply runs", async () => {
    const bad = encMsg(2, bytes(0xff))
    const valid = update(3, entries({ v: "b" }), "B")
    for (const payloads of [
      [frame(update(3, bad)), frame(valid), END],
      [frame(valid), frame(update(3, bad)), END],
      [frame(valid, update(3, bad), TURN_ENDED)],
      [frame(update(3, bad), valid, TURN_ENDED)],
      [frame(valid), exec(bad), END],
    ]) {
      await expect(runWire(payloads)).rejects.toMatchObject(MISMATCH)
    }
  })
})

describe("what the exec request says about a fault", () => {
  const bad = encMsg(2, bytes(0xff))
  const ids = concat(encString(3, "call_A"), encString(5, "DemoA"))

  test("the exec number and the call id stay, and the names and the input do not", () => {
    const got = decodeAgentServerExec(
      encMsg(2, concat(encVarintField(1, 7), encString(15, "e"), encMsg(11, concat(bad, ids)))),
    )
    expect(got).toMatchObject({ id: 7, execId: "e", toolCallId: "call_A" })
    expect(got?.fault?.noReply).toBeUndefined()
    expect([got?.input, got?.toolName, got?.maToolName]).toEqual([undefined, undefined, undefined])
  })

  test("a damaged exec number or call id permits no reply", () => {
    const number = encVarintField(1, 7)
    const args = encMsg(11, ids)
    for (const [name, body] of [
      ["the number is a string", concat(encString(1, "7"), args)],
      ["there are two numbers", concat(number, encVarintField(1, 8), args)],
      ["the number does not end", concat(args, bytes(0x08, 0x87))],
      [
        "the number is too large",
        concat(bytes(0x08, 255, 255, 255, 255, 255, 255, 255, 255, 127), args),
      ],
      ["the exec id is not UTF-8", concat(number, bytes(0x7a, 1, 0xff), args)],
      [
        "the call id is not UTF-8",
        concat(number, encMsg(11, concat(bytes(0x1a, 1, 0xff), encString(5, "DemoA")))),
      ],
      [
        "the call id is a number",
        concat(number, encMsg(11, concat(encVarintField(3, 1), encString(5, "DemoA")))),
      ],
      [
        "the bytes end before the call id",
        concat(number, encMsg(11, concat(entries({ v: 1 }), bytes(0x1a)))),
      ],
      [
        "bytes before the call id cannot be read",
        concat(number, encMsg(11, concat(bytes(0x02, 0), ids))),
      ],
      ["the bytes end before the arguments", concat(number, bytes(0x5a))],
    ] as const) {
      expect(decodeAgentServerExec(encMsg(2, body))?.fault?.noReply, name).toBe(true)
    }
  })

  test("a native exec with a cut argument has a fault, and a valid one does not", () => {
    const shell = (args: Uint8Array) => encMsg(2, concat(encVarintField(1, 7), encMsg(2, args)))
    const id = encString(4, "call_S")
    expect(decodeAgentServerExec(shell(concat(encString(1, "ls /tmp/x"), id)))).toMatchObject({
      input: { command: "ls /tmp/x" },
      maToolName: "Bash",
    })
    const cut = decodeAgentServerExec(
      shell(concat(id, wrongLength(1, encString(1, "ls").subarray(2), 5))),
    )
    expect(cut).toMatchObject({ id: 7, toolCallId: "call_S", nativeExecFieldNo: 2 })
    expect(cut?.fault).toBeDefined()
    expect([cut?.input, cut?.toolName, cut?.maToolName]).toEqual([undefined, undefined, undefined])
  })
})

describe("damage outside tool input changes nothing", () => {
  test("cut text, and an unknown update, are read as before", async () => {
    const cutText = encMsg(1, wrongLength(1, encString(1, "hello"), 4))
    const { blocks } = await runWire([cutText, frame(encString(77, "new")), END])
    expect(blocks).toEqual([{ type: "text", text: "hello" }])
  })

  test("a damaged built-in call of the server is not for the host", async () => {
    const native = encMsg(
      3,
      concat(encString(1, "n"), encMsg(2, wrongLength(1, encString(1, "x"), 3))),
    )
    const { blocks } = await runWire([frame(native), frame(update(3, entries({ v: "a" }))), END])
    expect(blocks).toEqual([call("A", { v: "a" })])
  })
})

describe("gap 1: a message field that comes two times", () => {
  const GOOD = mcpArgs(entries({ ok: "1" }))
  const OTHER = mcpArgs(entries({ z: "2" }))
  const BAD = mcpArgs(encMsg(2, bytes(0xff)))
  const pairs = [
    ["valid, then damaged", GOOD, BAD],
    ["damaged, then valid", BAD, GOOD],
    ["valid and valid", GOOD, OTHER],
  ] as const
  const id = encString(1, "call_A")
  const call = (args: Uint8Array) => encMsg(2, encMsg(15, encMsg(1, args)))
  const levels: Array<[string, (a: Uint8Array, b: Uint8Array) => Uint8Array]> = [
    ["the arguments", (a, b) => encMsg(2, encMsg(15, concat(encMsg(1, a), encMsg(1, b))))],
    [
      "the MCP call",
      (a, b) => encMsg(2, concat(encMsg(15, encMsg(1, a)), encMsg(15, encMsg(1, b)))),
    ],
    ["the tool call", (a, b) => concat(call(a), call(b))],
  ]
  for (const [pair, a, b] of pairs) {
    for (const [level, build] of levels) {
      test(`${level}, ${pair}`, async () => {
        for (const field of [2, 3]) {
          const payload = frame(encMsg(field, concat(id, build(a, b))))
          await expect(runWire([payload, END])).rejects.toMatchObject(MISMATCH)
        }
      })
    }

    test(`the arguments of an exec request, ${pair}`, async () => {
      const both = encMsg(2, concat(encVarintField(1, 7), encMsg(11, a), encMsg(11, b)))
      await expect(runWire([frame(started("A")), both])).rejects.toMatchObject(MISMATCH)
      const bidi = await runBidi(both)
      expect(bidi).toMatchObject({ ran: [], started: false, replies: [{ id: 7, isError: true }] })
    })

    test(`the exec request in one payload, ${pair}`, () => {
      const [first, second] = [a, b].map((x) =>
        encMsg(2, concat(encVarintField(1, 7), encMsg(11, x))),
      )
      expect(decodeAgentServerExec(concat(first!, second!))?.fault?.noReply).toBe(true)
    })
  }

  test("an MCP call and a built-in call, in the two orders", async () => {
    const [mcp, native] = [encMsg(15, encMsg(1, GOOD)), encMsg(1, encString(1, "x"))]
    for (const both of [concat(mcp, native), concat(native, mcp)]) {
      const payload = frame(encMsg(3, concat(id, encMsg(2, both))))
      await expect(runWire([payload, END])).rejects.toMatchObject(MISMATCH)
    }
  })

  test("two kinds of arguments, or two different call ids, in one exec request", () => {
    const number = encVarintField(1, 7)
    const shell = encMsg(2, concat(encString(1, "ls"), encString(4, "call_S")))
    for (const [args, noReply] of [
      [concat(encMsg(11, GOOD), shell), true],
      [concat(shell, encMsg(11, GOOD)), true],
      [concat(shell, shell), undefined],
      [concat(encMsg(11, GOOD), encMsg(11, mcpArgs(NONE, "B"))), true],
    ] as const) {
      const got = decodeAgentServerExec(encMsg(2, concat(number, args)))
      expect(got?.fault).toBeDefined()
      expect([got?.fault?.noReply, got?.input, got?.maToolName]).toEqual([
        noReply,
        undefined,
        undefined,
      ])
    }
  })

  test("a string field that comes two times in the arguments", async () => {
    for (const again of [encString(4, "minimal-agent"), encString(5, "DemoB")]) {
      await expectNoRun(concat(again, entries({ v: 1 })))
    }
    const twoIds = exec(concat(encString(3, "call_B"), entries({ v: 1 })))
    expect(decodeAgentServerExec(twoIds)?.fault?.noReply).toBe(true)
    const shell = concat(encString(1, "ls"), encString(1, "ls"), encString(4, "call_S"))
    expect(decodeAgentServerExec(encMsg(2, encMsg(2, shell)))?.fault).toBeDefined()
  })
})

describe("gap 2: a group on a known field is a wrong type", () => {
  /** A group: the start tag, the fields in it and the end tag. */
  const group = (no: number, inner: Uint8Array = NONE) =>
    concat(encVarint((no << 3) | 3), inner, encVarint((no << 3) | 4))
  const good = entries({ ok: "1" })
  const cases: Array<[string, Uint8Array]> = [
    ["an argument", concat(good, bytes(0x13, 0x14))],
    ["an argument with fields in it", concat(good, group(2, encString(1, "k")))],
    ["the provider", concat(good, group(4))],
    ["the tool name", concat(good, group(5))],
    ["a list item", entry("v", encMsg(6, bytes(0x0b, 0x0c)))],
    ["an entry of an object", entry("v", encMsg(5, group(1)))],
    ["a key", encMsg(2, concat(group(1), encMsg(2, value("x"))))],
    ["a second value", encMsg(2, concat(encString(1, "v"), encMsg(2, value("x")), group(2)))],
    ["a kind of a value", entry("v", concat(value("x"), group(4)))],
    ["the only kind of a value", entry("v", group(5))],
  ]
  for (const [name, args] of cases) test(name, () => expectNoRun(args))

  test("the call, its arguments and the ids", async () => {
    const id = encString(1, "call_A")
    const args = encMsg(1, mcpArgs(good))
    for (const body of [
      concat(id, group(1), encMsg(2, encMsg(15, args))),
      concat(id, encMsg(2, encMsg(15, args)), group(2)),
      concat(id, encMsg(2, concat(encMsg(15, args), group(15)))),
      concat(id, encMsg(2, encMsg(15, concat(args, group(1))))),
    ]) {
      await expect(runWire([frame(encMsg(3, body)), END])).rejects.toMatchObject(MISMATCH)
    }
    const request = concat(encVarintField(1, 7), encMsg(11, mcpArgs(good)))
    for (const no of [1, 11, 15]) {
      expect(
        decodeAgentServerExec(encMsg(2, concat(request, group(no))))?.fault,
        `${no}`,
      ).toBeDefined()
    }
    expect(decodeAgentServerExec(encMsg(2, concat(request, group(97))))?.fault).toBeUndefined()
  })
})

describe("gap 3: null and bool have only their own numbers", () => {
  for (const [name, body] of [
    ["null 1", bytes(0x08, 1)],
    ["null 128", bytes(0x08, 0x80, 1)],
    ["bool 2", bytes(0x20, 2)],
  ] as const) {
    test(name, () => expectNoRun(entry("v", body)))
  }
})

describe("gap 5: a damaged exec request with a valid number gets a reply", () => {
  const NATIVE = [2, 3, 4, 5, 7, 8, 9, 14, 20]
  const OTHER = [10, 16, 17, 18, 21, 22, 23, 27, 36, 45, 56]

  test("the exec body 08 07 10 01", () => {
    const got = decodeAgentServerExec(encMsg(2, bytes(0x08, 7, 0x10, 1)))
    expect(got).toMatchObject({ id: 7, nativeExecFieldNo: 2 })
    expect(got?.fault).toBeDefined()
    expect(got?.fault?.noReply).toBeUndefined()
  })

  for (const no of NATIVE) {
    test(`native kind ${no}: a wrong type and a string that is not UTF-8`, () => {
      for (const args of [encVarintField(no, 1), encMsg(no, bytes(0x0a, 1, 0xff))]) {
        const got = decodeAgentServerExec(encMsg(2, concat(encVarintField(1, 7), args)))
        if (args.length > 3 && (no === 4 || no === 9)) continue // MA reads no field of these.
        expect(got).toMatchObject({ id: 7, nativeExecFieldNo: no })
        expect(got?.fault).toBeDefined()
        expect(got?.fault?.noReply).toBeUndefined()
      }
    })
  }

  test("MCP arguments with a wrong type", async () => {
    const run = await runBidi(encMsg(2, concat(encVarintField(1, 7), encVarintField(11, 1))))
    expect(run).toMatchObject({ ran: [], idle: false, replies: [{ id: 7, isError: true }] })
  })

  test("a kind that MA does not run, with a wrong type or cut", async () => {
    for (const no of OTHER) {
      const payload = encMsg(2, concat(encVarintField(1, 7), encVarintField(no, 1)))
      expect(findUnsupportedExec(payload)?.fieldNo, `${no}`).toBe(no)
      const run = await runBidi(payload)
      expect(run, `${no}`).toMatchObject({ idle: false, replies: [{ id: 7, isError: true }] })
    }
    const badNumber = encMsg(2, concat(encString(1, "7"), wrongLength(10, bytes(8, 1), 3)))
    expect(decodeAgentServerExec(badNumber)?.fault?.noReply).toBe(true)
  })
})

describe("gap 6: a cut id permits no reply", () => {
  const number = encVarintField(1, 7)
  const command = encString(1, "ls")
  /** The id field of each native kind that has one. */
  const NATIVE_IDS = [
    [2, 4],
    [7, 2],
    [8, 3],
    [14, 4],
  ] as const
  for (const [no, idField] of NATIVE_IDS) {
    test(`native kind ${no}: the call id is cut at each position`, () => {
      const args = concat(command, encString(idField, "call_S"))
      for (let end = command.length + 1; end < args.length; end++) {
        const inner = args.subarray(0, end)
        for (const body of [
          concat(number, encMsg(no, inner)),
          concat(number, encMsg(no, args)).subarray(0, number.length + 2 + end),
        ]) {
          expect(decodeAgentServerExec(encMsg(2, body))?.fault?.noReply, `${end}`).toBe(true)
        }
      }
    })
  }

  test("the session id and the MCP call id are cut at each position", () => {
    const args = mcpArgs(entries({ v: "a" }))
    const session = concat(number, encMsg(11, args), encString(15, "session"))
    const start = number.length + 2 + args.length
    for (let end = start + 1; end < session.length; end++) {
      expect(
        decodeAgentServerExec(encMsg(2, session.subarray(0, end)))?.fault?.noReply,
        `${end}`,
      ).toBe(true)
    }
    const id = concat(encString(5, "DemoA"), encString(3, "call_A"))
    for (let end = 8; end < id.length; end++) {
      const body = concat(number, encMsg(11, id.subarray(0, end)))
      expect(decodeAgentServerExec(encMsg(2, body))?.fault?.noReply, `${end}`).toBe(true)
    }
  })
})

describe("damage in the envelope after a valid message", () => {
  const TAILS: Array<[string, Uint8Array]> = [
    ["0xff", bytes(0xff)],
    ["a cut tag", bytes(0x9a)],
    ["field number 0", bytes(0x02, 0)],
    ["an invalid wire type", bytes(0x1f)],
    ...[1, 3, 4, 99].flatMap(
      (no): Array<[string, Uint8Array]> => [
        [`field ${no} with no length`, encKey(no, 2)],
        [`field ${no} with a cut length`, concat(encKey(no, 2), bytes(0x85))],
        [`field ${no} that is cut`, concat(encKey(no, 2), bytes(5, 1))],
      ],
    ),
    ["a cut varint field", concat(encKey(99, 0), bytes(0x85))],
    ["a cut fixed field", concat(encKey(99, 5), bytes(1, 2))],
    ["a group with no end", bytes(0x9b, 6)],
  ]
  const NEWER = concat(encString(99, "new"), encVarintField(98, 5), bytes(0x9b, 6, 0x9c, 6))
  const args = entries({ v: "a" })
  const valid = exec(args)
  const unclear = [
    ["a second request that is cut", bytes(0x12, 5, 8)],
    ["a second request with a cut length", bytes(0x12, 0x85)],
  ] as const

  for (const [name, tail] of TAILS) {
    test(`an MCP request, then ${name}`, async () => {
      const payload = concat(valid, tail)
      await expect(runWire([frame(started("A")), payload])).rejects.toMatchObject(MISMATCH)
      const got = decodeAgentServerExec(payload)
      expect(got).toMatchObject({ id: 7, toolCallId: "call_A" })
      expect([got?.input, got?.maToolName, got?.fault?.noReply]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
      expect(await runBidi(payload)).toEqual({
        ran: [],
        started: false,
        failure: undefined,
        idle: false,
        replies: [{ id: 7, isError: true }],
      })
    })

    test(`each native request, then ${name}`, () => {
      for (const [no, native] of NATIVE_EXECS) {
        expect(decodeAgentServerExec(native)?.fault, `${no}`).toBeUndefined()
        const got = decodeAgentServerExec(concat(native, tail))
        expect(got, `${no}`).toMatchObject({ id: 7, nativeExecFieldNo: no })
        expect(got?.fault, `${no}`).toBeDefined()
        expect([got?.input, got?.maToolName, got?.fault?.noReply]).toEqual([
          undefined,
          undefined,
          undefined,
        ])
      }
    })

    test(`a tool call of an update, then ${name}: in the update and after it`, async () => {
      const done = update(3, args)
      for (const payload of [concat(frame(done), tail), encMsg(1, concat(done, tail))]) {
        await expect(runWire([payload, END])).rejects.toMatchObject(MISMATCH)
      }
    })
  }

  for (const [name, tail] of unclear) {
    test(`${name}: no reply is permitted`, async () => {
      for (const first of [valid, ...NATIVE_EXECS.map(([, native]) => native)]) {
        expect(decodeAgentServerExec(concat(first, tail))?.fault?.noReply).toBe(true)
      }
      const payload = concat(valid, tail)
      await expect(runWire([frame(started("A")), payload])).rejects.toMatchObject(MISMATCH)
    })
  }

  test("a request with no number, and one that MA does not run: no reply is permitted", () => {
    const noNumber = encMsg(2, encMsg(11, mcpArgs(args)))
    const state = encMsg(2, concat(encVarintField(1, 7), encMsg(36, encString(1, "x"))))
    for (const payload of [noNumber, state]) {
      expect(decodeAgentServerExec(payload)?.fault).toBeUndefined()
      expect(decodeAgentServerExec(concat(payload, bytes(0xff)))?.fault?.noReply).toBe(true)
    }
  })

  test("a KV, a query or a state request does not hide lost bytes that can be a request", () => {
    const kv = encMsg(4, concat(encVarintField(1, 3), encMsg(2, encString(1, "blob"))))
    const query = encMsg(7, concat(encVarintField(1, 3), encMsg(2, NONE)))
    const state = encMsg(2, concat(encVarintField(1, 7), encMsg(36, encString(1, "x"))))
    const readers = [
      [kv, decodeKvServerMessage],
      [query, decodeInteractionQuery],
      [state, decodeAgentServerMcpState],
    ] as const
    for (const [message, read] of readers) {
      expect(read(message)).toBeDefined()
      expect(read(concat(message, NEWER))).toEqual(read(message) as never)
      for (const tail of [bytes(0xff), bytes(0x12, 5, 8)]) {
        const payload = concat(message, tail)
        expect(read(payload)).toBeUndefined()
        expect(decodeAgentServerExec(payload)?.fault?.noReply).toBe(true)
      }
    }
  })

  test("an unknown well-formed field after the request is valid", async () => {
    const payload = concat(valid, NEWER)
    const { blocks } = await runWire([frame(started("A")), payload])
    expect(blocks).toEqual([call("A", { v: "a" })])
    expect((await runBidi(payload)).ran).toEqual([call("A", { v: "a" })])
    for (const [no, native] of NATIVE_EXECS) {
      const got = decodeAgentServerExec(concat(native, NEWER))
      expect(got, `${no}`).toMatchObject({ id: 7, nativeExecFieldNo: no })
      expect(got?.fault).toBeUndefined()
      expect(got?.maToolName).toBeString()
    }
  })
})
