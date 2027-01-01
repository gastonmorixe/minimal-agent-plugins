/**
 * The notice `summary_input_cut` over ACP: the count, and where the messages are.
 *
 * @module summary-cut-notice.test
 */

import { expect, test } from "bun:test"

import { toAcpNotice } from "./notices.ts"

const CUT = { kind: "summary_input_cut", severity: "warn" } as const

test("the count, the characters and the session file", () => {
  const n = toAcpNotice({
    ...CUT,
    omittedMessages: 7,
    missingChars: 1234,
    transcriptSaved: true,
    sessionId: "abc",
  })
  expect(n).toEqual({
    severity: "warning",
    title: "Summary without some older messages",
    description:
      "[context] The history was too long for one summary. The model no longer sees 7 older messages and 1234 characters from the middle of another message. The full transcript is in the session file abc.jsonl.",
  })
})

test("one message and no session file", () => {
  const n = toAcpNotice({ ...CUT, omittedMessages: 1, missingChars: 0, transcriptSaved: false })
  expect(n.description).toContain("no longer sees 1 older message. This session has no session")
})
