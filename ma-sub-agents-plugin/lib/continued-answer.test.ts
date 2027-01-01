/**
 * The final text of a worker whose answer came in more than one piece: the
 * output limit or a cut stream ended a reply, and core continued it. With a
 * `result` line, the CLI gives the full text. A worker that died before that
 * line has only the event lines, and the pieces must join there too.
 *
 * @module sub-agents/lib/continued-answer.test
 */

import { describe, expect, it } from "bun:test"

import { parseStream, streamFinalText } from "./stream.ts"

const start = (turn: number) => ({ type: "turn_started", turn })
const text = (turn: number, value: string) => ({
  type: "item_completed",
  itemType: "text",
  id: `${turn}:0`,
  text: value,
})
const notice = (kind: string, more: object = {}) => ({
  type: "notice",
  notice: { kind, severity: "warn", attempt: 1, cap: 5, ...more },
})
const done = (turn: number, stopReason: string) => ({
  type: "turn_completed",
  turn,
  stopReason,
  usage: { inputTokens: 5, outputTokens: 3 },
})

const finalText = (lines: readonly object[]) =>
  streamFinalText(parseStream(`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`))

const PIECES = [
  start(1),
  text(1, "BEFORE-TOOL"),
  done(1, "tool_use"),
  start(2),
  text(2, "ONE "),
  notice("max_tokens_continuing"),
  start(3),
  text(3, "TWO "),
  notice("stream_interrupted_continuing"),
  start(4),
  text(4, "THREE"),
]

describe("the final text of a continued answer", () => {
  it("with a result line: the text of that line", () => {
    const result = { type: "result", text: "ONE TWO THREE", outcome: "completed" }
    expect(finalText([...PIECES, done(4, "end_turn"), result])).toBe("ONE TWO THREE")
  })

  it("with no result line (the worker died): all pieces, no text from before the tool", () => {
    expect(finalText(PIECES)).toBe("ONE TWO THREE")
  })

  it("a tool round after the pieces: the next reply is a new one", () => {
    const more = [done(4, "tool_use"), start(5), text(5, "FINAL")]
    expect(finalText([...PIECES, ...more])).toBe("FINAL")
  })

  for (const kind of ["max_tokens_continuing", "stream_interrupted_continuing"]) {
    const before = [start(1), text(1, "ONE "), notice("max_tokens_continuing"), start(2)]

    it(`${kind} inside a tool call: no text from before the call`, () => {
      const call = notice(kind, { droppedToolCall: true })
      const lines = [...before, text(2, "LET ME READ."), call, start(3), text(3, "PART ONE ")]
      expect(finalText(lines)).toBe("PART ONE")
      const more = [notice("max_tokens_continuing"), start(4), text(4, "PART TWO")]
      expect(finalText([...lines, ...more])).toBe("PART ONE PART TWO")
    })

    it(`${kind} from an older core, with no field: the pieces join`, () => {
      const lines = [...before, text(2, "TWO "), notice(kind), start(3), text(3, "THREE")]
      expect(finalText(lines)).toBe("ONE TWO THREE")
    })
  }

  it("control: a refused tool call is a new reply, not a next piece", () => {
    const lines = [
      start(1),
      text(1, "first"),
      done(1, "end_turn"),
      notice("tool_calls_not_run_continuing"),
      start(2),
      text(2, "second"),
    ]
    expect(finalText(lines)).toBe("second")
  })
})
