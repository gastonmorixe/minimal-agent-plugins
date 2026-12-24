/**
 * The host-mode warning about args that the plugin does not know. A user can
 * put a CLI flag with a secret after `--host-mode acp`, so the warning must
 * not show a value.
 *
 * @module host-mode.args.test
 */

import { describe, expect, it } from "bun:test"

import type { HostModeContext } from "@minimal-agent/core/host-kit/host-mode"

import handler from "./host-mode.ts"

describe("host-mode unknown args warning", () => {
  it("shows the flag names, never a value, and writes nothing to stdout", async () => {
    const warnings: string[] = []
    const out: string[] = []
    const noop = (): void => {}
    const ctx = {
      argv: ["--proxy-speedup-endpoint", "https://p.example", "--proxy-speedup-key", "sk-secret"],
      // Stdin is at EOF, so the handler ends after its startup steps.
      stdin: { async *[Symbol.asyncIterator]() {} },
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: noop },
      abort: new AbortController().signal,
      cwd: "/work",
      env: {},
      log: {
        debug: noop,
        info: noop,
        warn: (_source: string, message: string) => warnings.push(message),
        error: noop,
      },
      runtime: {},
    } as unknown as HostModeContext
    await handler(ctx)
    expect(warnings).toEqual([
      "ignored unknown args: --proxy-speedup-endpoint, --proxy-speedup-key, " +
        "2 other args (text not shown)",
    ])
    expect(out).toEqual([])
  })
})
