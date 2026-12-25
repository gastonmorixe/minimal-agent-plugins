/**
 * Tests of the input session of a `batch` (Wave 1C). The helper stops the input
 * of the agent when the user is active. The daemon and the clock are fakes: no
 * helper runs and no event is posted.
 *
 * @module lib/input-session.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { describe, expect, test } from "bun:test"

import { type HandlerDeps, runWithDeps } from "../handlers/computer.ts"

import {
  type DaemonResponse,
  HelperTimeoutError,
  type SocketFetch,
  type SocketFetchOptions,
} from "./client.ts"
import { isInputStop } from "./input-session.ts"
import { validateToolInput } from "./routes.ts"
import type { TUIContext, TUIResult } from "./types.ts"

type Body = Record<string, unknown>
type ToolResult = Extract<TUIResult, { kind: "tool_result" }>
interface Sent {
  route: string
  body: Body
  opts: SocketFetchOptions | undefined
  /** The caller signal was aborted when the request went out. */
  afterAbort: boolean
}

const ID = "session-1"
const ok = (body: Body = { ok: true }): DaemonResponse => ({ status: 200, body })
const opened = (humanSeen = false): DaemonResponse => ok({ ok: true, session: ID, humanSeen })

const FIND: Body = { action: "find", role: "AXButton" }
const CLICK: Body = { action: "mouse", op: "click", x: 1, y: 2 }
const APPS: Body = { action: "apps" }
const BAD_PRESS: Body = { action: "perform" }
const WAIT: Body = { action: "wait", for: "element", role: "AXSheet", timeoutMs: 500, pollMs: 100 }

const INPUT_STEPS: Body[] = [
  CLICK,
  { action: "type", text: "x" },
  { action: "key", key: "return" },
  { action: "keypress", key: "return" },
  { action: "activate", pid: 7 },
  { action: "setValue", el: "e1", value: "x" },
  { action: "perform", el: "e1", axAction: "AXPress" },
]

/** Each stop of the helper, as `InputStop.json` in HumanActivity.swift gives it. */
const STOPS: DaemonResponse[] = [
  { status: 409, body: { ok: false, code: "yielded_to_human", error: "the user is active" } },
  { status: 409, body: { ok: false, code: "secure_input", error: "secure input is on" } },
  { status: 409, body: { ok: false, code: "session_expired", error: "the session ended" } },
  {
    status: 403,
    body: {
      ok: false,
      code: "permission_denied_403",
      error: "Input Monitoring permission not granted",
      missing: "input_monitoring",
      hint: "call perms",
    },
  },
  {
    status: 503,
    body: { ok: false, code: "human_detector_unavailable", error: "cannot watch for user input" },
  },
  {
    status: 409,
    body: { ok: false, code: "client_gone", error: "the client disconnected" },
  },
]
const codeOf = (r: DaemonResponse | undefined): string =>
  String((r?.body as Body | undefined)?.code)

interface World {
  /** The answer to `begin`. Default: a session, and no human. */
  begin?: SocketFetch
  /** The answer to `end`. Default: ok. */
  end?: SocketFetch
  /** The answer to each other route. Default: ok. */
  step?: SocketFetch
  more?: Partial<HandlerDeps>
  abort?: AbortController
}

/** Run one tool call on a fake daemon and a fake clock. */
async function run(input: Body, w: World = {}): Promise<{ r: ToolResult; sent: Sent[] }> {
  const sent: Sent[] = []
  let t = 0
  const abort = w.abort ?? new AbortController()
  const r = await runWithDeps(
    {
      trigger: { type: "tool", name: "Computer", input },
      packageDir: "/pkg",
      cwd: "/work",
      abort: abort.signal,
    } as unknown as TUIContext,
    {
      extract: () => ({ ok: true, path: "/bin/helper" }),
      ensure: async () => ({ ok: true }),
      lease: false,
      env: { CUD_DIR: "/nonexistent-cud-dir" },
      now: () => t,
      sleep: async (ms) => {
        t += ms
      },
      socketFetch: async (route, body, opts) => {
        sent.push({ route, body: body ?? {}, opts, afterAbort: abort.signal.aborted })
        const answer = route !== "inputSession" ? w.step : body?.op === "begin" ? w.begin : w.end
        if (answer) return answer(route, body, opts)
        return route === "inputSession" && body?.op === "begin" ? opened() : ok()
      },
      ...w.more,
    },
  )
  if (r.kind !== "tool_result") throw new Error(`unexpected kind ${r.kind}`)
  return { r, sent }
}

const batch = (sequence: Body[], more: Body = {}): Body => ({ action: "batch", sequence, ...more })
const goOn = { stopOnError: false }
const json = (r: ToolResult): Body => JSON.parse(r.content) as Body
const last = (r: ToolResult): Body => json(r).last as Body
/** The requests in sequence. `inputSession` shows as its `op`. */
const names = (sent: Sent[]): string[] =>
  sent.map((s) => (s.route === "inputSession" ? String(s.body.op) : s.route))

/** `end` went out one time, with the id, a 1 s limit and no abort signal. */
function expectOneEnd(sent: Sent[]): void {
  const ends = sent.filter((s) => s.route === "inputSession" && s.body.op === "end")
  expect(ends).toHaveLength(1)
  expect(ends[0]?.body).toEqual({ op: "end", session: ID })
  expect(ends[0]?.opts).toEqual({ timeoutMs: 1000 })
}

describe("items 1 and 3: which batch opens a session", () => {
  for (const step of INPUT_STEPS) {
    test(`${String(step.action)} opens one session, and ends it`, async () => {
      const { r, sent } = await run(batch([step, step]))
      expect(r.is_error).toBe(false)
      const route = String(step.action)
      expect(names(sent)).toEqual(["begin", route, route, "end"])
      expect(sent[0]?.body).toEqual({ op: "begin" })
      expect(sent[0]?.opts?.signal).toBeInstanceOf(AbortSignal)
      expectOneEnd(sent)
    })
  }

  test("perms with prompt, and reads, open no session", async () => {
    const { sent } = await run(batch([{ action: "perms", prompt: true }, APPS, FIND]))
    expect(names(sent)).toEqual(["perms", "apps", "find"])
    expect(sent.some((s) => "inputSession" in s.body)).toBe(false)
  })

  test("a single input call and a single wait open no session", async () => {
    expect(names((await run(CLICK)).sent)).toEqual(["mouse"])
    const single = await run(WAIT, { step: async () => ok({ matches: [{ el: "e1" }], count: 1 }) })
    expect(names(single.sent)).toEqual(["find"])
  })

  test("begin goes just before the first input step that is valid", async () => {
    const { sent } = await run(batch([FIND, BAD_PRESS, APPS, CLICK], goOn))
    expect(names(sent)).toEqual(["find", "apps", "begin", "mouse", "end"])
  })

  test("a batch with only invalid input steps opens no session", async () => {
    const { sent } = await run(batch([BAD_PRESS, APPS], goOn))
    expect(names(sent)).toEqual(["apps"])
  })
})

describe("item 2: the model cannot send inputSession", () => {
  test("it is an error on an action, on a batch and on a step", async () => {
    for (const input of [
      { ...CLICK, inputSession: ID },
      { ...APPS, inputSession: null },
      batch([CLICK], { inputSession: ID }),
      batch([{ ...CLICK, inputSession: ID }]),
    ]) {
      const v = validateToolInput(input)
      expect(v.ok).toBe(false)
      if (!v.ok) expect(v.error).toContain("inputSession")
      expect((await run(input)).sent).toEqual([])
    }
    expect(validateToolInput({ action: "inputSession", op: "begin" }).ok).toBe(false)
  })
})

describe("item 4: the session id in each request", () => {
  test("reads and wait polls between the inputs have it, the others do not", async () => {
    let finds = 0
    const { r, sent } = await run(batch([APPS, CLICK, { action: "perms" }, WAIT, CLICK, WAIT]), {
      step: async (route) => {
        if (route !== "find") return ok()
        finds += 1
        return ok(finds === 1 ? { matches: [], count: 0 } : { matches: [{ el: "e1" }], count: 1 })
      },
    })
    expect(r.is_error).toBe(false)
    expect(names(sent)).toEqual([
      "apps",
      "begin",
      "mouse",
      "perms",
      "find",
      "find",
      "mouse",
      "end",
      "find",
    ])
    expect(sent.map((s) => s.body.inputSession)).toEqual([
      undefined,
      undefined,
      ID,
      ID,
      ID,
      ID,
      ID,
      undefined,
      undefined,
    ])
    expect(r.content).not.toContain(ID)
  })
})

describe("items 5 and 6: end goes out one time on each exit path", () => {
  const thrown =
    (route: string, error: () => unknown): SocketFetch =>
    async (got) => {
      if (got === route) throw error()
      return ok()
    }

  test("the usual end, and before the reads after the last input", async () => {
    const usual = await run(batch([CLICK]))
    expect(names(usual.sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(usual.sent)
    const reads = await run(batch([CLICK, APPS, APPS]))
    expect(names(reads.sent)).toEqual(["begin", "mouse", "end", "apps", "apps"])
    expectOneEnd(reads.sent)
  })

  test("a bad last input step, with and without a read after it", async () => {
    const stops = await run(batch([CLICK, BAD_PRESS]))
    expect(names(stops.sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(stops.sent)
    const continues = await run(batch([CLICK, BAD_PRESS, APPS], goOn))
    expect(names(continues.sent)).toEqual(["begin", "mouse", "end", "apps"])
    expectOneEnd(continues.sent)
  })

  test("a step error that stops the batch", async () => {
    const { sent } = await run(batch([CLICK, CLICK]), {
      step: async () => ({ status: 500, body: { error: "x" } }),
    })
    expect(names(sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(sent)
  })

  test("a request with no answer", async () => {
    const { r, sent } = await run(batch([CLICK, CLICK]), {
      step: thrown("mouse", () => new HelperTimeoutError("mouse", 30_000)),
    })
    expect(r.content).toContain("possibly ran")
    expect(names(sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(sent)
  })

  test("an abort in a step: end goes out after the abort, with no abort signal", async () => {
    const abort = new AbortController()
    const { r, sent } = await run(batch([CLICK, CLICK]), {
      abort,
      step: async () => {
        abort.abort(new Error("the user pressed Esc"))
        throw abort.signal.reason
      },
    })
    expect(r.displayHeader).toContain("canceled")
    expect(names(sent)).toEqual(["begin", "mouse", "end"])
    expect(sent.at(-1)?.afterAbort).toBe(true)
    expectOneEnd(sent)
  })

  test("an abort between two steps, and an abort in a wait", async () => {
    for (const next of [CLICK, WAIT]) {
      const abort = new AbortController()
      const { sent } = await run(batch([CLICK, next, CLICK]), {
        abort,
        step: async (route) => {
          if (route === (next === WAIT ? "find" : "mouse")) abort.abort()
          return ok({ matches: [], count: 0 })
        },
      })
      expect(names(sent)).toEqual(["begin", "mouse", ...(next === WAIT ? ["find"] : []), "end"])
      expect(sent.at(-1)?.afterAbort).toBe(true)
      expectOneEnd(sent)
    }
  })

  test("the call budget, also when no time is left for a request", async () => {
    let t = 0
    const { r, sent } = await run(batch([CLICK, CLICK]), {
      more: { now: () => t },
      step: async () => {
        t += 40_000
        return ok()
      },
    })
    expect(r.displayHeader).toContain("time limit")
    expect(names(sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(sent)
  })

  test("a capture timeout", async () => {
    const { r, sent } = await run(batch([CLICK, { action: "screenshot" }, CLICK]), {
      step: async (route) =>
        ok(route === "screenshot" ? { code: "capture_timeout", error: "x" } : { ok: true }),
    })
    expect(r.content).toContain("possibly ran")
    expect(names(sent)).toEqual(["begin", "mouse", "screenshot", "end"])
    expectOneEnd(sent)
  })

  test("a throw in the loop", async () => {
    let broken = false
    const { r, sent } = await run(batch([CLICK, CLICK]), {
      more: {
        now: () => {
          if (broken) throw new Error("clock failure")
          return 0
        },
      },
      step: async () => {
        broken = true
        return ok()
      },
    })
    expect(r.content).toContain("clock failure")
    expect(names(sent)).toEqual(["begin", "mouse", "end"])
    expectOneEnd(sent)
  })

  test("an error of end is ignored", async () => {
    for (const end of [
      thrown("inputSession", () => new HelperTimeoutError("inputSession", 1000)),
      async () => ({ status: 500, body: { error: "x" } }),
    ]) {
      const { r, sent } = await run(batch([CLICK, APPS]), { end })
      expect(r.is_error).toBe(false)
      expect(names(sent)).toEqual(["begin", "mouse", "end", "apps"])
    }
  })
})

describe("item 7: the user was active in the wait of begin", () => {
  const begin: SocketFetch = async () => opened(true)

  test("after a step that ran, the batch stops: its refs are old", async () => {
    const { r, sent } = await run(batch([FIND, CLICK, APPS], goOn), { begin })
    expect(names(sent)).toEqual(["find", "begin", "end"])
    expectOneEnd(sent)
    expect(r.is_error).toBe(true)
    expect(last(r).code).toBe("yielded_to_human")
    expect(r.content).not.toContain("possibly ran")
  })

  test("the error names the class of the input, or unknown for an older helper", async () => {
    for (const [userInput, text] of [
      ["pointer_move", "pointer move"],
      [undefined, "unknown"],
    ]) {
      const { r } = await run(batch([FIND, CLICK]), {
        begin: async () => ok({ ok: true, session: ID, humanSeen: true, userInput }),
      })
      expect(last(r).userInput).toBe(userInput ?? "unknown")
      expect(last(r).error).toContain(`Last input of the user: ${text}. No input was sent.`)
    }
  })

  test("with no step before it, the batch continues, also after a step that did not run", async () => {
    const first = await run(batch([CLICK]), { begin })
    expect(names(first.sent)).toEqual(["begin", "mouse", "end"])
    expect(first.r.is_error).toBe(false)
    const notRun = await run(batch([BAD_PRESS, CLICK], goOn), { begin })
    expect(names(notRun.sent)).toEqual(["begin", "mouse", "end"])
  })
})

describe("item 8: stops", () => {
  for (const stop of STOPS) {
    test(`${codeOf(stop)} stops the batch, also with stopOnError false`, async () => {
      const { r, sent } = await run(batch([CLICK, CLICK, APPS], goOn), { step: async () => stop })
      expect(names(sent)).toEqual(["begin", "mouse", "end"])
      expectOneEnd(sent)
      expect(r.is_error).toBe(true)
      expect(last(r)).toMatchObject(stop.body as Body)
      expect(json(r).completed).toBe(1)
    })

    test(`${codeOf(stop)} from begin fails its step, with no input and no end`, async () => {
      const { r, sent } = await run(batch([APPS, CLICK, APPS], goOn), { begin: async () => stop })
      expect(names(sent)).toEqual(["apps", "begin"])
      expect(r.is_error).toBe(true)
      expect(last(r)).toMatchObject(stop.body as Body)
      expect((json(r).results as Body[])[1]).toMatchObject({ index: 1, action: "mouse", ok: false })
    })
  }

  test("the class and the held key stay in a call, a batch and a wait", async () => {
    const stop: DaemonResponse = {
      status: 409,
      body: {
        ok: false,
        code: "yielded_to_human",
        error: "input stopped because the Shift key counts as held",
        userInput: "held",
        held: ["shift"],
      },
    }
    const step: SocketFetch = async () => stop
    expect(json((await run(CLICK, { step })).r)).toMatchObject(stop.body as Body)
    expect(last((await run(batch([CLICK]), { step })).r)).toMatchObject(stop.body as Body)
    expect(last((await run(batch([CLICK]), { begin: step })).r)).toMatchObject(stop.body as Body)
    const wait = await run(batch([CLICK, WAIT]), {
      step: async (route) => (route === "find" ? stop : ok()),
    })
    expect(last(wait.r)).toMatchObject(stop.body as Body)
  })

  test("the name of a held key stays in a single call and in the step of a batch", async () => {
    const error = "input stopped because the Shift key counts as held"
    const stop: DaemonResponse = {
      status: 409,
      body: { ok: false, code: "yielded_to_human", error, held: ["shift"], completed: 0 },
    }
    const single = await run(CLICK, { step: async () => stop })
    expect(single.r.is_error).toBe(true)
    expect(json(single.r)).toMatchObject({ code: "yielded_to_human", error, held: ["shift"] })

    for (const world of [{ begin: async () => stop }, { step: async () => stop }]) {
      const { r } = await run(batch([CLICK, CLICK], goOn), world)
      expect(json(r).results).toEqual([
        expect.objectContaining({ ok: false, error, held: ["shift"] }),
      ])
      expect(last(r).held).toEqual(["shift"])
    }
    const other = await run(batch([CLICK]), { step: async () => STOPS[0] as DaemonResponse })
    expect((json(other.r).results as Body[])[0]).not.toHaveProperty("held")
  })

  test("the warning of a click stays in full in its step of a batch", async () => {
    const warning =
      "AXPress gave cannotComplete; the app possibly did the click. Read the screen before you click again"
    const click = ok({ ok: true, via: "ax", warning })
    // The last result is so long that the content is cut.
    const long = ok({ ok: true, apps: ["x".repeat(40_000)] })
    const { r } = await run(batch([CLICK, APPS]), {
      step: async (route) => (route === "mouse" ? click : long),
    })
    expect(r.is_error).toBe(false)
    expect(r.content).toContain(`"warning": "${warning}"`)

    // With only a warning, the error has the text already.
    const blocked: DaemonResponse = { status: 200, body: { ok: false, warning } }
    const failed = await run(batch([CLICK, APPS]), { step: async () => blocked })
    const step = (json(failed.r).results as Body[])[0]
    expect(step).toMatchObject({ ok: false, error: warning })
    expect(step).not.toHaveProperty("warning")
  })

  test("a begin with no answer is not a mutating request", async () => {
    const { r, sent } = await run(batch([CLICK]), {
      begin: async (route) => {
        throw new HelperTimeoutError(route, 30_000)
      },
    })
    expect(names(sent)).toEqual(["begin"])
    expect(r.infraError).toBe("helper_timeout")
    expect(r.content).not.toContain("possibly ran")
  })

  test("a different begin error is a usual step error", async () => {
    let begins = 0
    const begin: SocketFetch = async () => {
      begins += 1
      return begins === 1 ? { status: 429, body: { error: "rate limit" } } : opened()
    }
    const { r, sent } = await run(batch([CLICK, APPS, CLICK], goOn), { begin })
    expect(names(sent)).toEqual(["begin", "apps", "begin", "mouse", "end"])
    expect((json(r).results as Body[]).map((s) => s.ok)).toEqual([false, true, true])
    expectOneEnd(sent)
  })

  test("a begin answer with no session id sends no input", async () => {
    for (const body of [{ ok: true }, { ok: true, session: "" }, { ok: true, session: 5 }]) {
      const { r, sent } = await run(batch([CLICK]), { begin: async () => ok(body) })
      expect(names(sent)).toEqual(["begin"])
      expect(r.is_error).toBe(true)
    }
  })

  test("text_too_long_for_time is a usual step error", async () => {
    const { sent } = await run(batch([{ action: "type", text: "x" }, CLICK], goOn), {
      step: async (route) =>
        route === "type"
          ? { status: 400, body: { code: "text_too_long_for_time", error: "x", completed: 0 } }
          : ok(),
    })
    expect(names(sent)).toEqual(["begin", "type", "mouse", "end"])
  })
})

describe("item 9: a wait in a batch", () => {
  for (const stop of STOPS) {
    test(`${codeOf(stop)} stops the wait and the batch at once`, async () => {
      for (const cond of [
        WAIT,
        { action: "wait", for: "title", windowId: 4 },
        { action: "wait", for: "focused" },
      ]) {
        const { r, sent } = await run(batch([CLICK, cond, CLICK], goOn), {
          step: async (route) => (route === "mouse" ? ok() : stop),
        })
        expect(sent).toHaveLength(4)
        expect(names(sent).at(-1)).toBe("end")
        expectOneEnd(sent)
        const { ok: _ok, ...facts } = stop.body as Body
        expect(last(r)).toMatchObject({ ...facts, ok: false, polls: 1 })
      }
    })
  }

  test("a stop is not proof that the target is gone", async () => {
    const gone = { action: "wait", for: "gone", role: "AXSheet", pid: 7 }
    const { r } = await run(batch([CLICK, gone, CLICK]), {
      step: async (route) =>
        route === "mouse"
          ? ok()
          : { status: 409, body: { code: "yielded_to_human", error: "app not found" } },
    })
    expect(r.is_error).toBe(true)
    expect(last(r).code).toBe("yielded_to_human")
  })

  test("a 409 with a different code stays transient", async () => {
    let finds = 0
    const { r } = await run(batch([CLICK, WAIT, CLICK]), {
      step: async (route) => {
        if (route !== "find") return ok()
        finds += 1
        return finds === 1
          ? { status: 409, body: { error: "x", code: "stale_element" } }
          : ok({ matches: [{ el: "e1" }], count: 1 })
      },
    })
    expect(finds).toBe(2)
    expect(r.is_error).toBe(false)
  })
})

describe("isInputStop: no_window_server", () => {
  test("a Mac with no window server cannot get the next input either", () => {
    expect(isInputStop({ ok: false, code: "no_window_server", error: "x" })).toBe(true)
  })
})

describe("T7: isInputStop recognizes client_gone", () => {
  test("client_gone is a stop code", () => {
    expect(isInputStop({ code: "client_gone" })).toBe(true)
    expect(isInputStop({ code: "other" })).toBe(false)
  })
})

describe("S1: a begin answer with no clear humanSeen", () => {
  test("is not proof of a quiet user after a step that ran", async () => {
    for (const humanSeen of [undefined, null, "false", 0]) {
      const begin: SocketFetch = async () => ok({ ok: true, session: ID, humanSeen })
      const late = await run(batch([FIND, CLICK]), { begin })
      expect(names(late.sent)).toEqual(["find", "begin", "end"])
      expect(last(late.r).code).toBe("yielded_to_human")
      expect(names((await run(batch([CLICK]), { begin })).sent)).toEqual(["begin", "mouse", "end"])
    }
  })
})
