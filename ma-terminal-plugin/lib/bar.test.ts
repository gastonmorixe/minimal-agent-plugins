import { describe, expect, test } from "bun:test"

import {
  BAR_REPEAT_MS,
  type BarMode,
  type BarProbe,
  barMode,
  barRepeats,
  isWindowsTerminal,
} from "./bar.ts"

const probe = (more: Partial<BarProbe> = {}): BarProbe => ({
  settled: true,
  name: null,
  status: null,
  ...more,
})

describe("bar table, signal auto (SPEC 7.1)", () => {
  const ROWS: [string, BarProbe, boolean, BarMode][] = [
    ["not settled", probe({ settled: false }), true, "off"],
    ["not settled, known name", probe({ settled: false, name: "ghostty 1.3.0" }), false, "off"],
    ["tmux", probe({ name: "tmux 3.8b" }), false, "alternate"],
    ["tmux with a status reply", probe({ name: "tmux 3.9", status: "?" }), false, "alternate"],
    ["status reply, no name", probe({ status: "?" }), true, "off"],
    ["status reply, known name", probe({ name: "iTerm2 3.7.11", status: "?" }), false, "off"],
    ["an empty status reply", probe({ name: "kitty(0.50.0)", status: "" }), false, "off"],
    ["ghostty", probe({ name: "ghostty 1.3.0" }), false, "plain"],
    ["iTerm2", probe({ name: "iTerm2 3.7.4" }), false, "plain"],
    ["kitty", probe({ name: "kitty(0.49.0)" }), false, "plain"],
    ["xterm.js", probe({ name: "xterm.js(6.0.0)" }), false, "plain"],
    ["no name, Windows Terminal", probe(), true, "plain"],
    ["an empty name, Windows Terminal", probe({ name: "" }), true, "plain"],
    ["no name, other", probe(), false, "off"],
    ["WezTerm", probe({ name: "WezTerm 20260101" }), false, "off"],
    ["a name that is not known wins over WT_SESSION", probe({ name: "foot" }), true, "off"],
    ["xterm is not xterm.js", probe({ name: "XTerm(390)" }), false, "off"],
  ]
  test.each(ROWS)("%s", (_name, input, windows, expected) => {
    expect(barMode("auto", input, windows)).toBe(expected)
  })
})

describe("bar with the other signals", () => {
  const PROBES = [
    probe({ settled: false }),
    probe({ name: "ghostty 1.3.0" }),
    probe({ status: "?" }),
    probe({ name: "WezTerm" }),
  ]
  test("status: never", () => {
    for (const input of [...PROBES, probe({ name: "tmux 3.9" })]) {
      expect(barMode("status", input, true)).toBe("off")
    }
  })

  test("progress: always, with no wait for the probe", () => {
    for (const input of PROBES) expect(barMode("progress", input, false)).toBe("plain")
    expect(barMode("progress", probe({ name: "tmux 3.9" }), false)).toBe("alternate")
  })
})

test("isWindowsTerminal", () => {
  const WT_SESSION = "b2c5"
  expect(isWindowsTerminal({ WT_SESSION })).toBe(true)
  expect(isWindowsTerminal({})).toBe(false)
  expect(isWindowsTerminal({ WT_SESSION: "" })).toBe(false)
  expect(isWindowsTerminal({ WT_SESSION, TMUX: "/tmp/tmux" })).toBe(false)
  expect(isWindowsTerminal({ WT_SESSION, SSH_CONNECTION: "1.2.3.4" })).toBe(false)
})

test("the bar repeats each 5 s while working or blocked", () => {
  const states = ["idle", "working", "blocked", "done", "error"] as const
  expect(states.filter(barRepeats)).toEqual(["working", "blocked"])
  expect(BAR_REPEAT_MS).toBe(5_000)
})
