import { expect, test } from "bun:test"

import { flowOn, onCommand, onKey } from "./flow.ts"

// WP-P4 replaces this file with the cases of the real flow.
test("wave 0 stub: the flow is off and does nothing", async () => {
  const emitted: string[] = []
  const emit = (channel: string) => emitted.push(channel)
  const payload = { key: "EscapeEscape", buffer: "draft", result: {} }
  expect(flowOn({ host: { sessionsWrite: { rewind: () => {} } } })).toBe(false)
  onKey({ emit, payload })
  expect(payload.result).toEqual({})
  expect(await onCommand({ emit, argv: "" }, "undo")).toEqual({ kind: "none" })
  expect(emitted).toEqual([])
})
