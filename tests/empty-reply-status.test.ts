/**
 * The `detail` of a retry status after an empty reply: the ACP notice shows it,
 * and the sub-agents reader of the JSON lines ignores it.
 *
 * @module tests/empty-reply-status.test
 */

import { expect, it } from "bun:test"

import { waitNoticeFor } from "../ma-acp-plugin/wait-notice.ts"
import { applyStreamLine, createStreamState } from "../ma-sub-agents-plugin/lib/stream.ts"

const WAIT = {
  phase: "retrying",
  attempt: 3,
  nextDelayMs: 20_000,
  cause: "stream_closed_without_terminal",
} as const
const EMPTY = { ...WAIT, detail: "empty_reply" } as const

it("ACP: the notice says that the server sent an empty reply", () => {
  const text = (cause: string) =>
    `[wait] The request had an error (${cause}). The session tries again in 20 s (try 3). To continue now, change the provider or the model.`
  expect(waitNoticeFor(EMPTY)?.description).toBe(text("the server sent an empty reply"))
  expect(waitNoticeFor(WAIT)?.description).toBe(text("stream_closed_without_terminal"))
})

it("sub-agents: the wait of the worker is the same with and with no detail", () => {
  const wait = (status: object) => {
    const state = createStreamState()
    applyStreamLine(state, { type: "status", ts: 1000, ...status } as never)
    return state.wait
  }
  expect(wait(EMPTY)).toMatchObject({ phase: "retrying", until: 21_000 })
  expect(wait(EMPTY)).toEqual(wait(WAIT) as never)
})
