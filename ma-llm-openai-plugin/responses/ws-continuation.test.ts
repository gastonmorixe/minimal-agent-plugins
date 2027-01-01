import { describe, expect, it } from "bun:test"

import type {
  OpenAIResponsesRequestBody as Body,
  OpenAIResponsesInputItem as Item,
} from "./request-body.ts"
import {
  type ContinuationRecord,
  createRecord,
  fingerprintBody,
  planDelta,
  projectOutput,
} from "./ws-continuation.ts"

const user = (text: string): Item => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text }],
})
const said = (...texts: string[]): Item => ({
  type: "message",
  role: "assistant",
  content: texts.map((text) => ({ type: "output_text", text })),
})
const call = (id: string, args: string, name = "Read"): Item => ({
  type: "function_call",
  call_id: id,
  name,
  arguments: args,
})
const result = (id: string, output = "ok"): Item => ({
  type: "function_call_output",
  call_id: id,
  output,
})
const image = (source: { image_url: string } | { file_id: string }): Item => ({
  type: "message",
  role: "user",
  content: [{ type: "input_image", ...source, detail: "auto" }],
})

const TOOLS: Body["tools"] = [
  { type: "function", name: "Read", parameters: { type: "object" }, strict: true },
  { type: "function", name: "Loose", parameters: { type: "object" } },
]
const bodyOf = (input: Item[], more: Partial<Body> = {}): Body => ({
  model: "gpt-6-luna",
  instructions: "Be short.",
  input,
  tools: TOOLS,
  store: false,
  stream: true,
  reasoning: { effort: "low" },
  ...more,
})

function recordOf(body: Body, output: unknown[]): ContinuationRecord {
  const record = createRecord(fingerprintBody(body)!, "c1", "resp_1", output)
  if (!record) throw new Error("no record")
  return record
}
const reasoning = { type: "reasoning", id: "rs_1", summary: [] }
const OLD = [user("one")]
/** Plan a turn after `OLD` and `output`, with `history` as the rebuilt output. */
const after = (output: unknown[], history: Item[], more: Partial<Body> = {}) =>
  planDelta(recordOf(bodyOf(OLD), output), bodyOf([...OLD, ...history], more))

describe("planDelta: equal histories", () => {
  it("sends only the new items after text", () => {
    expect(after([said("hi")], [said("hi"), user("two")])).toEqual({
      kind: "delta",
      previousResponseId: "resp_1",
      input: [user("two")],
    })
  })

  it("accepts text, calls and text, and many calls", () => {
    const output = [said("a"), call("1", "{}"), said("b"), call("2", '{"x":1}'), call("3", "{}")]
    const news = [result("1"), result("2"), result("3"), user("more")]
    expect(after(output, [...output, ...news])).toMatchObject({ kind: "delta", input: news })
  })

  it("ignores reasoning, whitespace, key order and message borders", () => {
    const output = [reasoning, said("a"), said("b"), call("1", '{ "b": 1.0,\n "a": [1, 2] }')]
    const history = [said("a", "b"), call("1", '{"a":[1,2],"b":1}'), result("1")]
    expect(after(output, history).kind).toBe("delta")
  })

  it("joins text that core stored in more than one part", () => {
    expect(after([said("ab")], [said("a", "b"), user("x")]).kind).toBe("delta")
  })

  it("ignores a citation marker and a blank part of the server", () => {
    const marked = "Sky is blue \uE200cite\uE202turn0search0\uE201."
    expect(after([said(" \n", marked)], [said("Sky is blue."), user("x")]).kind).toBe("delta")
  })

  it("ignores a null key of a strict tool, at each depth", () => {
    const output = [call("1", '{"a":null,"b":{"c":null,"d":2}}')]
    expect(after(output, [call("1", '{"b":{"d":2}}'), result("1")]).kind).toBe("delta")
  })

  it("reads empty arguments as an empty object", () => {
    expect(after([call("1", "")], [call("1", "{}"), result("1")]).kind).toBe("delta")
  })

  it("does not compare max_output_tokens", () => {
    const plan = after([said("a")], [said("a"), user("b")], { max_output_tokens: 7 })
    expect(plan.kind).toBe("delta")
  })
})

describe("planDelta: different arguments give full", () => {
  const cases: Array<[string, string, string, string?]> = [
    ["a value", '{"a":1}', '{"a":2}'],
    ["a type", '{"a":1}', '{"a":"1"}'],
    ["whitespace in a string", '{"a":"x y"}', '{"a":"x  y"}'],
    ["a key", '{"a":1}', '{"b":1}'],
    ["a missing key", '{"a":1,"b":2}', '{"a":1}'],
    ["a null key of a tool that is not strict", '{"a":null}', "{}", "Loose"],
    ["a null in an array", '{"a":[1,null]}', '{"a":[1]}'],
    ["the sequence of an array", '{"a":[1,2]}', '{"a":[2,1]}'],
    ["a __proto__ key", '{"__proto__":{"a":1}}', "{}"],
  ]
  for (const [what, server, history, name] of cases) {
    it(what, () => {
      const plan = after([call("1", server, name)], [call("1", history, name), result("1")])
      expect(plan).toEqual({ kind: "full", reason: "assistant output differs" })
    })
  }

  it("a call id or a name", () => {
    const output = [call("1", "{}")]
    expect(after(output, [call("2", "{}"), result("2")]).kind).toBe("full")
    expect(after(output, [call("1", "{}", "Loose"), result("1")]).kind).toBe("full")
  })

  it("makes no record for JSON that the parser cannot hold exactly", () => {
    const print = fingerprintBody(bodyOf(OLD))!
    for (const args of [
      '{"a":12345678901234567890}',
      '{"a":0.12345678901234567}',
      '{"a":1e999}',
      '{"a":1,"a":2}',
      '{"a":1',
      "[1]",
      '"text"',
      "null",
    ]) {
      expect(createRecord(print, "c", "r", [call("1", args)])).toBeUndefined()
    }
    // Digits and colons in a string are not numbers or keys.
    const text = JSON.stringify({ a: '12345678901234567890 "b": 1' })
    expect(createRecord(print, "c", "r", [call("1", text)])).toBeDefined()
  })
})

describe("planDelta: a changed history gives full", () => {
  const old = [user("1"), said("2"), user("3")]
  const reply = said("4")
  const record = recordOf(bodyOf(old), [reply])
  const plan = (input: Item[], more?: Partial<Body>) => planDelta(record, bodyOf(input, more))

  it("has a delta as the start point", () => {
    expect(plan([...old, reply, user("5")]).kind).toBe("delta")
  })

  const inputs: Record<string, Item[]> = {
    changed: [user("x"), old[1]!, old[2]!, reply, user("5")],
    removed: [old[1]!, old[2]!, reply, user("5")],
    added: [user("0"), ...old, reply, user("5")],
    moved: [old[2]!, old[1]!, old[0]!, reply, user("5")],
    "a compaction": [user("summary"), user("5")],
    "a rollback": [old[0]!],
    "a rollback of the reply": [...old, user("5")],
    "a user text merged into an old message": [
      old[0]!,
      old[1]!,
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "3" },
          { type: "input_text", text: "5" },
        ],
      },
    ],
    "no new item": [...old, reply],
    "a second assistant message": [...old, reply, user("5"), said("6"), user("7")],
    "a changed reply": [...old, said("4!"), user("5")],
    "a citation glyph that only our history has": [
      ...old,
      said("4 \uE200cite\uE202turn0search0\uE201"),
      user("5"),
    ],
  }
  for (const [name, input] of Object.entries(inputs)) {
    it(name, () => expect(plan(input).kind).toBe("full"))
  }

  it("a changed property, also a property that this code does not know", () => {
    const next = [...old, reply, user("5")]
    const changes: Array<Partial<Body>> = [
      { model: "gpt-6-astra" },
      { instructions: "Be long." },
      { reasoning: { effort: "high" } },
      { tools: TOOLS!.slice(0, 1) },
      { tools: [] },
      { tool_choice: "none" },
      { prompt_cache_key: "k" },
      { service_tier: "priority" },
      { future_field: 1 } as Partial<Body>,
    ]
    for (const change of changes) {
      expect(plan(next, change)).toEqual({ kind: "full", reason: "properties changed" })
    }
  })

  it("no record, and an input that is a string", () => {
    expect(planDelta(undefined, bodyOf(old)).kind).toBe("full")
    expect(planDelta(record, { ...bodyOf(old), input: "text" }).kind).toBe("full")
  })

  it("a cut batch of calls and a missing tool output", () => {
    const output = [call("1", "{}"), call("2", "{}")]
    expect(after(output, [call("1", "{}"), result("1")]).kind).toBe("full")
    expect(after(output, [...output, result("1")])).toEqual({
      kind: "full",
      reason: "missing tool output",
    })
    expect(after(output, [...output, user("stop")]).kind).toBe("full")
  })
})

describe("planDelta: file ids", () => {
  it("sends in full one time after each change of the source, then deltas again", () => {
    const inline = image({ image_url: "data:image/png;base64,AAAA" })
    const byId = image({ file_id: "file-1" })
    let record: ContinuationRecord | undefined
    const tail: Item[] = []
    const kinds: string[] = []
    for (const [n, picture] of [inline, inline, byId, byId, byId, inline, inline].entries()) {
      tail.push(user(`turn ${n}`))
      const body = bodyOf([picture, ...tail])
      kinds.push(planDelta(record, body).kind)
      record = recordOf(body, [said(`reply ${n}`)])
      tail.push(said(`reply ${n}`))
    }
    expect(kinds).toEqual(["full", "delta", "full", "delta", "delta", "full", "delta"])
  })
})

describe("createRecord", () => {
  const print = fingerprintBody(bodyOf(OLD))!
  it("makes no record for output that we cannot compare", () => {
    const bad: unknown[] = [
      { type: "message", role: "assistant", content: [{ type: "refusal", refusal: "no" }] },
      { type: "web_search_call", id: "ws_1" },
      { ...said("a"), status: "incomplete" },
      { ...call("1", "{}"), status: "in_progress" },
      { type: "message", role: "user", content: [] },
      { type: "message", role: "assistant" },
      { type: "function_call", name: "Read", arguments: "{}" },
      null,
    ]
    for (const item of bad) expect(createRecord(print, "c", "r", [item])).toBeUndefined()
    expect(createRecord(print, "", "r", [])).toBeUndefined()
    expect(createRecord(print, "c", "", [])).toBeUndefined()
  })

  it("makes no record, and does not throw, for arguments with extreme depth", () => {
    const depth = 200_000
    const args = `{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`
    expect(createRecord(print, "c", "r", [call("1", args)])).toBeUndefined()
  })

  it("does not keep the bytes of the input", () => {
    const body = bodyOf([image({ image_url: `data:image/png;base64,${"A".repeat(1_000_000)}` })])
    expect(JSON.stringify(recordOf(body, [said("x")])).length).toBeLessThan(500)
  })
})

describe("property: a delta rebuilds the full input", () => {
  /** A small generator with a seed, so that a failure can run again. */
  function random(seed: number): (max: number) => number {
    let state = seed
    return (max) => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
      return Math.floor((state / 2 ** 32) * max)
    }
  }

  /** Independent of the module: visible content as one plain string for each block. */
  function visible(items: readonly Item[]): string[] {
    const out: string[] = []
    for (const item of items) {
      if (item.type === "function_call") {
        const args = JSON.parse(item.arguments) as { v?: unknown; w?: unknown }
        out.push(`call ${item.call_id} ${item.name} v=${args.v ?? "-"} w=${args.w ?? "-"}`)
      } else if (item.type === "function_call_output") {
        out.push(`result ${item.call_id} ${item.output}`)
      } else if (item.role === "assistant") {
        const text = item.content.map((part) => ("text" in part ? part.text : "")).join("")
        if (out.at(-1)?.startsWith("said ")) out[out.length - 1] += text
        else out.push(`said ${text}`)
      } else out.push(JSON.stringify(item))
    }
    return out
  }

  it("holds for random histories with random edits", () => {
    let deltas = 0
    let fulls = 0
    for (let seed = 1; seed <= 4000; seed++) {
      const pick = random(seed)
      const word = () => ["a", "b", "c d", "é", "1"][pick(5)]!
      let id = 0
      const history: Item[] = []
      for (let n = pick(4); n >= 0; n--) history.push(user(word()), said(word()))
      history.push(user(word()))
      const sent = structuredClone(history)
      const body = bodyOf(sent)

      // The reply of the server, and the same reply in our format.
      const server: unknown[] = []
      const ours: Item[] = []
      const results: Item[] = []
      for (let n = pick(4); n >= 0; n--) {
        if (pick(3) === 0) server.push(reasoning)
        if (pick(2) === 0) {
          const text = word()
          server.push(said(text))
          ours.push(said(text))
        } else {
          const callId = `call_${id++}`
          const v = pick(3)
          server.push(call(callId, `{ "w": null, "v": ${v} }`))
          ours.push(call(callId, `{"v":${v}}`))
          results.push(result(callId, word()))
        }
      }
      const record = recordOf(body, server)
      const next = [...history, ...ours, ...results, user(word())]

      for (let edits = pick(3); edits > 0; edits--) {
        const at = pick(next.length)
        const other = pick(next.length)
        switch (pick(6)) {
          case 0:
            next.splice(at, 1)
            break
          case 1:
            next.splice(at, 0, [user(word()), said(word()), call("call_0", '{"v":1}')][pick(3)]!)
            break
          case 2:
            ;[next[at], next[other]] = [next[other]!, next[at]!]
            break
          case 3:
            next[at] = [user(word()), said(word()), result("call_0", word())][pick(3)]!
            break
          case 4:
            next.length = at
            break
          case 5: {
            const item = next[at]!
            if (item.type === "function_call") {
              next[at] = {
                ...item,
                arguments: `{"v":${pick(3)},"w":${pick(2) ? "null" : pick(2)}}`,
              }
            }
          }
        }
        if (next.length === 0) next.push(user("new"))
      }

      const plan = planDelta(record, bodyOf(next))
      if (plan.kind === "full") {
        fulls++
        continue
      }
      deltas++
      const held = (server as Item[]).filter((item) => (item.type as string) !== "reasoning")
      // The server context: the input that we sent, its own output, and the delta.
      expect(visible([...sent, ...held, ...plan.input])).toEqual(visible(next))
      expect(plan.input.length).toBeGreaterThan(0)
    }
    expect(deltas).toBeGreaterThan(1000)
    expect(fulls).toBeGreaterThan(1000)
  })
})

it("projectOutput does not strip the history text", () => {
  const text = "x \uE200cite\uE202turn0search0\uE201"
  expect(projectOutput([said(text)], new Set(), "history")).toEqual([{ kind: "text", text }])
  expect(projectOutput([said(text)], new Set(), "server")).toEqual([{ kind: "text", text: "x" }])
})
