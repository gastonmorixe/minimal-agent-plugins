import { expect, test } from "bun:test"

import { FAKE_BLOCK } from "../__fixtures__/fake-rex.ts"

import { cleanTitle, isDefaultLabel } from "./label.ts"

test.each([
  ["Fix login retry", "Fix login retry"],
  ["  a \t\r\n  b  ", "a b"],
  ["a\u001b]2;x\u0007b", "a ]2;x b"],
  ["a\0b\u009cc\u2028d", "a b c d"],
  ["\u202eabc\u2066\u200b\ufeff", "abc"],
  ["$(id) `id` --help", "$(id) `id` --help"],
  ["日本 “quotes” 🎉", "日本 “quotes” 🎉"],
  ["\u0000\u200b \u202e", ""],
])("cleanTitle(%j)", (raw, expected) => {
  expect(cleanTitle(raw)).toBe(expected)
})

test("cleanTitle cuts to 80 code points and keeps full characters", () => {
  expect(cleanTitle("x".repeat(500))).toBe("x".repeat(80))
  expect(cleanTitle("🎉".repeat(100))).toBe("🎉".repeat(80))
  expect(cleanTitle(`${"x".repeat(79)} y`)).toBe("x".repeat(79))
  expect(cleanTitle("a\ud800").isWellFormed()).toBe(true)
})

test.each<[string, string, boolean]>([
  ["shell", "com.superlogical.terminal.shell", true],
  ["shell", "shell", true],
  ["Shell", "com.superlogical.terminal.shell", false],
  ["Block deadbeef", "com.superlogical.terminal.shell", true],
  ["Block 12345678", "com.superlogical.terminal.shell", false],
  ["Block", "com.superlogical.terminal.shell", false],
  ["", "", false],
  ["", "com.superlogical.", false],
])("isDefaultLabel(%j, %j) is %p", (label, flavor, expected) => {
  expect(isDefaultLabel(label, flavor, FAKE_BLOCK)).toBe(expected)
})
