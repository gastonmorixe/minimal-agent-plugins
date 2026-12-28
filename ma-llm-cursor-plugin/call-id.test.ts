import { describe, expect, test } from "bun:test"

import { moreSpecificCallId, sameCallId } from "./call-id.ts"

describe("sameCallId", () => {
  const cases: Array<[string, string, boolean]> = [
    ["call_1", "call_1", true],
    ["call_1\nfc_1", "call_1\nfc_1", true],
    ["call_1\nfc_1", "call_1", true],
    ["call_1\r\nfc_1", "call_1\nfc_1", true],
    ["call_1\nfc_1", "call_1\nfc_2", false],
    ["call_1\nfc_1", "call_2\nfc_1", false],
    ["call_1\nfc_1", "fc_1", false],
    ["call:1", "call_1", false],
    [`${"x".repeat(64)}1`, `${"x".repeat(64)}2`, false],
    ["", "", false],
    ["\n", "call_1", false],
  ]
  for (const [a, b, same] of cases) {
    test(`${JSON.stringify(a)} and ${JSON.stringify(b)}: ${same}`, () => {
      expect(sameCallId(a, b)).toBe(same)
      expect(sameCallId(b, a)).toBe(same)
    })
  }
})

describe("moreSpecificCallId", () => {
  const cases: Array<[string, string, string]> = [
    ["x", "x\nf", "x\nf"],
    ["x\nf", "x", "x\nf"],
    ["x\nf", "x\n\n\n\n", "x\nf"],
    ["x\n\n\n\n", "x\nf", "x\nf"],
    ["x\nf", "x\r\n \r\nf", "x\nf"],
  ]
  for (const [known, next, id] of cases) {
    test(`${JSON.stringify(known)}, then ${JSON.stringify(next)}`, () => {
      expect(moreSpecificCallId(known, next)).toBe(id)
    })
  }
})
