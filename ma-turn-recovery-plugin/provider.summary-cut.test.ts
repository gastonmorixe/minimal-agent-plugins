/**
 * `compact.local_checkpoint` when the summary does not include all older
 * messages: the model reads what is missing, and where the transcript is.
 */

import { expect, test } from "bun:test"

import { createTurnRecoveryProvider } from "./provider.ts"

const KIND = "compact.local_checkpoint"
const { text } = createTurnRecoveryProvider()

test("messages and characters are missing, and there is a transcript", () => {
  const facts = { summary: "SUM", omittedMessages: 7, missingChars: 1234 }
  expect(text(KIND, { ...facts, transcriptPath: "/s/a.jsonl" })).toBe(
    "## Context checkpoint\n\n" +
      "The summary does not include 7 older messages and 1234 characters from the middle of another message. " +
      "They did not fit in the summary request. " +
      "The full transcript is in this file: /s/a.jsonl. Read it when you need a missing detail.\n\n" +
      "SUM",
  )
})

test("one message is missing, with a focus and no transcript: no path", () => {
  expect(text(KIND, { summary: "SUM", focus: "auth", omittedMessages: 1, missingChars: 0 })).toBe(
    "## Context checkpoint\n\nFocus (verbatim): auth\n\n" +
      "The summary does not include 1 older message. It did not fit in the summary request.\n\nSUM",
  )
})

test("only characters are missing", () => {
  expect(text(KIND, { summary: "SUM", omittedMessages: 0, missingChars: 5 })).toContain(
    "does not include 5 characters from the middle of a message. They did not fit",
  )
})

test("nothing is missing: the text is the same as with no facts", () => {
  const plain = text(KIND, { summary: "SUM" })
  expect(plain).toBe("## Context checkpoint\n\nSUM")
  expect(text(KIND, { summary: "SUM", omittedMessages: 0, missingChars: 0 })).toBe(plain)
})
