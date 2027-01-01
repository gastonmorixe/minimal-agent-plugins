/**
 * The two compaction notices over ACP: a title and a description that say what
 * happened to the history.
 *
 * @module compaction-notices.test
 */

import { expect, test } from "bun:test"

import { toAcpNotice } from "./notices.ts"

const CUT = { kind: "context_cut_no_summary", severity: "warn" } as const

test("a cut with a session file: the real number and the file name", () => {
  const n = toAcpNotice({ ...CUT, keptMessages: 5, transcriptSaved: true, sessionId: "abc" })
  expect(n.title).toBe("Context full, older messages removed")
  expect(n.description).toContain("only the last 5 messages")
  expect(n.description).toContain("The full transcript is in the session file abc.jsonl.")
})

test("a cut with no session file: not saved, and no file name", () => {
  const n = toAcpNotice({ ...CUT, keptMessages: 1, transcriptSaved: false })
  expect(n.description).toContain("only the last message.")
  expect(n.description).toContain("the older messages are not saved")
  expect(n.description).not.toContain(".jsonl")
})

test("a failed automatic compaction: the reason, and the history did not change", () => {
  const n = toAcpNotice({
    kind: "compaction_failed",
    severity: "warn",
    category: "incomplete_summary",
    type: "max_tokens",
  })
  expect(n.title).toBe("Automatic compaction failed")
  expect(n.description).toContain("(max_tokens). The history did not change")
})
