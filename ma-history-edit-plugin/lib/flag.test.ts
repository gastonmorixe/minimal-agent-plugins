import { expect, test } from "bun:test"

import { REWIND_UX_DEFAULT, rewindUxOn, rewindUxWish } from "./flag.ts"

const ON = { MINIMAL_AGENT_REWIND_UX: "1" }

test("the env variable sets the wish, else the default does", () => {
  expect(rewindUxWish(ON)).toBe(true)
  expect(rewindUxWish({ MINIMAL_AGENT_REWIND_UX: "0" })).toBe(false)
  expect(rewindUxWish({})).toBe(REWIND_UX_DEFAULT)
  expect(rewindUxWish({ MINIMAL_AGENT_REWIND_UX: "yes" })).toBe(REWIND_UX_DEFAULT)
})

test("the new flow needs the wish, the panel fact and the rewind call", () => {
  expect(rewindUxOn({ panel: 1, hasRewind: true }, ON)).toBe(true)
  expect(rewindUxOn({ panel: 1, hasRewind: true }, { MINIMAL_AGENT_REWIND_UX: "0" })).toBe(false)
  expect(rewindUxOn({ hasRewind: true }, ON)).toBe(false)
  expect(rewindUxOn({ panel: 2, hasRewind: true }, ON)).toBe(false)
  expect(rewindUxOn({ panel: 1, hasRewind: false }, ON)).toBe(false)
})
