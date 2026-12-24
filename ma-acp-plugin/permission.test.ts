/**
 * In-process tests for `permission.ts`: the ACP approval gate. Every
 * failure of the `session/request_permission` round trip denies that one
 * tool call (a hook halt with a reason). It never throws.
 *
 * @module permission.test
 */

import { afterEach, describe, expect, it } from "bun:test"

import {
  activeGate,
  createPermissionGate,
  DEFAULT_APPROVAL_DEADLINE_MS,
  hookRegistered,
  type PermissionRequest,
  parseHostModeArgs,
  setActiveGate,
  unknownArgsText,
} from "./permission.ts"
import toolWillInvoke from "./permission-hook.ts"

const bash = { tool: "Bash", toolUseId: "tu_1", input: { command: "ls" }, cwd: "/w" }
const read = { tool: "Read", toolUseId: "tu_2", input: { file_path: "/w/a" }, cwd: "/w" }

interface Sent {
  readonly method: string
  readonly params: Record<string, unknown>
}

/** A fake `channel.request` that answers each call with the next item of `answers`. */
function fakeRequest(answers: ReadonlyArray<(signal: AbortSignal) => Promise<unknown>>) {
  const sent: Sent[] = []
  let i = 0
  const request: PermissionRequest = (method, params, signal) => {
    sent.push({ method, params: params as Record<string, unknown> })
    const next = answers[i++]
    if (!next) return Promise.reject(new Error("no scripted answer"))
    return next(signal)
  }
  return { request, sent }
}

const selected = (optionId: unknown) => () =>
  Promise.resolve({ outcome: { outcome: "selected", optionId } })

function gateWith(
  answers: ReadonlyArray<(signal: AbortSignal) => Promise<unknown>>,
  deadlineMs?: number,
  beforeRequest?: (payload: { toolUseId: string }) => Promise<void>,
) {
  const fake = fakeRequest(answers)
  const gate = createPermissionGate({
    request: fake.request,
    sessionId: () => "s1",
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    ...(beforeRequest === undefined ? {} : { beforeRequest }),
  })
  return { gate, sent: fake.sent }
}

function expectDeny(result: unknown, text: RegExp): void {
  expect(result).toMatchObject({ halt: true })
  expect((result as { reason: string }).reason).toMatch(text)
}

afterEach(() => setActiveGate(undefined))

describe("parseHostModeArgs", () => {
  it("is off by default", () => {
    expect(parseHostModeArgs([]).approval).toBe(false)
  })
  it("turns approval on with --approval", () => {
    expect(parseHostModeArgs(["--approval"]).approval).toBe(true)
  })
  it("reports unknown args and ignores them", () => {
    const r = parseHostModeArgs(["--nope", "--approval"])
    expect(r.approval).toBe(true)
    expect(r.unknown).toEqual(["--nope"])
  })
  it("names the unknown flags and counts the other args, with no value", () => {
    const text = (argv: string[]) => unknownArgsText(parseHostModeArgs(argv).unknown)
    expect(text(["--api-key", "sk-1", "--proxy-speedup-key=sk-2", "-sk-3", "--approval"])).toBe(
      "--api-key, --proxy-speedup-key, 2 other args (text not shown)",
    )
    expect(text(["--nope"])).toBe("--nope")
    expect(text(["sk-1"])).toBe("1 other arg (text not shown)")
    // `--` and a token that is not a plain flag name are counted, not shown.
    expect(text(["--", "--sk/1+2"])).toBe("2 other args (text not shown)")
  })
  it("keeps the 10 minute deadline by default", () => {
    expect(parseHostModeArgs(["--approval"]).approvalTimeoutMs).toBe(DEFAULT_APPROVAL_DEADLINE_MS)
    expect(DEFAULT_APPROVAL_DEADLINE_MS).toBe(10 * 60 * 1000)
  })
  it("reads --approval-timeout-ms <n> and --approval-timeout-ms=<n>", () => {
    expect(
      parseHostModeArgs(["--approval", "--approval-timeout-ms", "200"]).approvalTimeoutMs,
    ).toBe(200)
    expect(parseHostModeArgs(["--approval-timeout-ms=1500", "--approval"]).approvalTimeoutMs).toBe(
      1500,
    )
  })
  for (const bad of [["0"], ["-5"], ["1.5"], ["abc"], ["2e3"], [""], []]) {
    it(`rejects --approval-timeout-ms ${JSON.stringify(bad)}`, () => {
      expect(() => parseHostModeArgs(["--approval", "--approval-timeout-ms", ...bad])).toThrow(
        "--approval-timeout-ms must be a positive integer",
      )
    })
  }
  it("rejects a value above the timer limit", () => {
    expect(() => parseHostModeArgs(["--approval-timeout-ms", "9999999999"])).toThrow(
      "--approval-timeout-ms must be a positive integer",
    )
  })
})

describe("permission gate request", () => {
  it("sends session/request_permission with the tool call and four options", async () => {
    const { gate, sent } = gateWith([selected("allow_once")])
    expect(await gate.check(bash)).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.method).toBe("session/request_permission")
    const params = sent[0]?.params as {
      sessionId: string
      toolCall: Record<string, unknown>
      options: { optionId: string; kind: string; name: string }[]
    }
    expect(params.sessionId).toBe("s1")
    expect(params.toolCall).toMatchObject({
      toolCallId: "tu_1",
      kind: "execute",
      status: "pending",
      rawInput: { command: "ls" },
    })
    expect(params.options.map((o) => [o.optionId, o.kind])).toEqual([
      ["allow_once", "allow_once"],
      ["allow_always", "allow_always"],
      ["reject_once", "reject_once"],
      ["reject_always", "reject_always"],
    ])
    for (const o of params.options) expect(o.name.length).toBeGreaterThan(0)
  })
})

describe("permission gate answers", () => {
  it("allow_once allows this call only", async () => {
    const { gate, sent } = gateWith([selected("allow_once"), selected("reject_once")])
    expect(await gate.check(bash)).toBeUndefined()
    expectDeny(await gate.check(bash), /rejected/)
    expect(sent).toHaveLength(2)
  })

  it("allow_always remembers the tool kind for this gate only", async () => {
    const { gate, sent } = gateWith([selected("allow_always"), selected("reject_once")])
    expect(await gate.check(bash)).toBeUndefined()
    expect(await gate.check({ ...bash, toolUseId: "tu_3" })).toBeUndefined()
    expect(sent).toHaveLength(1)
    // Another kind (read) still asks.
    expectDeny(await gate.check(read), /rejected/)
    expect(sent).toHaveLength(2)
    // A new gate (a new session) remembers nothing.
    const fresh = gateWith([selected("reject_once")])
    expectDeny(await fresh.gate.check(bash), /rejected/)
  })

  it("kind other: allow_always applies to that tool name only", async () => {
    const mcpA = { tool: "mcp__a__x", toolUseId: "tu_4", input: {}, cwd: "/w" }
    const mcpB = { tool: "mcp__b__y", toolUseId: "tu_5", input: {}, cwd: "/w" }
    const { gate, sent } = gateWith([selected("allow_always"), selected("reject_once")])
    expect(await gate.check(mcpA)).toBeUndefined()
    const options = (sent[0]?.params.options ?? []) as Array<{ optionId: string; name: string }>
    expect(options.find((o) => o.optionId === "allow_always")?.name).toContain("mcp__a__x")
    expect(await gate.check({ ...mcpA, toolUseId: "tu_6" })).toBeUndefined()
    expect(sent).toHaveLength(1)
    // Another tool of kind other still asks.
    expectDeny(await gate.check(mcpB), /rejected mcp__b__y/)
    expect(sent).toHaveLength(2)
  })

  it("kind other: reject_always applies to that tool name only", async () => {
    const mcpA = { tool: "mcp__a__x", toolUseId: "tu_4", input: {}, cwd: "/w" }
    const mcpB = { tool: "mcp__b__y", toolUseId: "tu_5", input: {}, cwd: "/w" }
    const { gate, sent } = gateWith([selected("reject_always"), selected("allow_once")])
    expectDeny(await gate.check(mcpA), /rejected mcp__a__x/)
    expectDeny(await gate.check(mcpA), /rejected the tool mcp__a__x/)
    expect(await gate.check(mcpB)).toBeUndefined()
    expect(sent).toHaveLength(2)
  })

  it("reject_once denies with a clear reason", async () => {
    const { gate } = gateWith([selected("reject_once")])
    expectDeny(await gate.check(bash), /rejected Bash/)
  })

  it("reject_always denies this kind from then on, without asking", async () => {
    const { gate, sent } = gateWith([selected("reject_always")])
    expectDeny(await gate.check(bash), /rejected/)
    expectDeny(await gate.check(bash), /rejected/)
    expect(sent).toHaveLength(1)
  })

  it("outcome cancelled denies", async () => {
    const { gate } = gateWith([() => Promise.resolve({ outcome: { outcome: "cancelled" } })])
    expectDeny(await gate.check(bash), /cancelled/)
  })

  it("an unknown option id denies", async () => {
    const { gate } = gateWith([selected("allow_everything")])
    expectDeny(await gate.check(bash), /unknown option/)
  })

  it("a malformed answer denies", async () => {
    for (const raw of [
      null,
      7,
      {},
      { outcome: "selected" },
      { outcome: { outcome: "selected" } },
    ]) {
      const { gate } = gateWith([() => Promise.resolve(raw)])
      expectDeny(await gate.check(bash), /malformed|unknown option/)
    }
  })
})

describe("permission gate failures", () => {
  it("a rejected request (JSON-RPC error, closed stdin) denies", async () => {
    const { gate } = gateWith([() => Promise.reject(new Error("channel closed"))])
    expectDeny(await gate.check(bash), /channel closed/)
  })

  it("a throwing request function denies", async () => {
    const gate = createPermissionGate({
      request: () => {
        throw new Error("sync boom")
      },
      sessionId: () => "s1",
    })
    expectDeny(await gate.check(bash), /sync boom/)
  })

  it("no session id denies", async () => {
    const gate = createPermissionGate({
      request: selected("allow_once"),
      sessionId: () => undefined,
    })
    expectDeny(await gate.check(bash), /no ACP session/)
  })

  it("the own deadline denies and aborts the request", async () => {
    let aborted = false
    const { gate } = gateWith(
      [
        (signal) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => {
              aborted = true
              reject(signal.reason)
            })
          }),
      ],
      20,
    )
    expectDeny(await gate.check(bash), /no answer within 20 ms/)
    expect(aborted).toBe(true)
  })

  it("cancelPending denies a waiting request (session/cancel)", async () => {
    const { gate } = gateWith([
      (signal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ])
    const pending = gate.check(bash)
    gate.cancelPending()
    expectDeny(await pending, /session cancelled/)
  })

  it("after cancelPending, denies later calls without a request until startTurn", async () => {
    const { gate, sent } = gateWith([selected("allow_always"), selected("allow_once")])
    expect(await gate.check(bash)).toBeUndefined()
    gate.cancelPending()
    // Also a remembered allow does not run after a cancel.
    expectDeny(await gate.check(bash), /cancelled the turn/)
    expectDeny(await gate.check(read), /cancelled the turn/)
    expect(sent).toHaveLength(1)
    gate.startTurn()
    expect(await gate.check(bash)).toBeUndefined()
    expect(await gate.check(read)).toBeUndefined()
    expect(sent).toHaveLength(2)
  })

  it("a cancel while beforeRequest runs denies without a request", async () => {
    let release = (): void => {}
    const { gate, sent } = gateWith(
      [selected("allow_once")],
      undefined,
      () =>
        new Promise<void>((r) => {
          release = r
        }),
    )
    const pending = gate.check(bash)
    await Bun.sleep(1)
    gate.cancelPending()
    release()
    expectDeny(await pending, /cancelled the turn/)
    expect(sent).toHaveLength(0)
  })
})

describe("permission gate beforeRequest", () => {
  it("runs before the request, with the payload", async () => {
    const order: string[] = []
    const fake = fakeRequest([
      () => {
        order.push("request")
        return Promise.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } })
      },
    ])
    const gate = createPermissionGate({
      request: fake.request,
      sessionId: () => "s1",
      beforeRequest: async (payload) => {
        await Bun.sleep(5)
        order.push(`before ${payload.toolUseId}`)
      },
    })
    expect(await gate.check(bash)).toBeUndefined()
    expect(order).toEqual(["before tu_1", "request"])
  })

  it("a failing beforeRequest still asks", async () => {
    const { gate, sent } = gateWith([selected("allow_once")], undefined, () =>
      Promise.reject(new Error("boom")),
    )
    expect(await gate.check(bash)).toBeUndefined()
    expect(sent).toHaveLength(1)
  })
})

describe("permission hook module", () => {
  it("marks the hook as registered when it loads", () => {
    // This file imports permission-hook.ts at the top.
    expect(hookRegistered()).toBe(true)
  })

  it("passes through when no gate is active (approval off)", async () => {
    expect(activeGate()).toBeUndefined()
    expect(await toolWillInvoke(bash)).toBeUndefined()
  })

  it("asks the active gate", async () => {
    const { gate } = gateWith([selected("reject_once")])
    setActiveGate(gate)
    expectDeny(await toolWillInvoke(bash), /rejected/)
  })

  it("a malformed payload denies", async () => {
    const { gate } = gateWith([selected("allow_once")])
    setActiveGate(gate)
    expectDeny(await toolWillInvoke(null), /malformed/)
  })
})
