/**
 * The end of a turn with the real core: each place in core that ends a turn
 * gives its payload to a hook, and the plugin shows the status of SPEC 5.3.
 *
 * `lib/end-state.test.ts` has the payloads that the present core cannot give,
 * for example those of an older core.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { SyntheticTextProvider } from "@minimal-agent/core/plugin-api/types/synthetic-text"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"

import { WRAP_UP_REASON } from "../node_modules/@minimal-agent/core/src/sdk/wrap-up.ts"

import { Bench, flush } from "./__fixtures__/bench.ts"

/** The model of the run: it gives one reply for each request. */
type TransportFn = NonNullable<Parameters<typeof buildTestCore>[0]["sendFn"]>
type StreamedResponse =
  ReturnType<TransportFn> extends AsyncGenerator<unknown, infer Reply, unknown> ? Reply : never

const DONE = "done: Finished"
const READY = "idle: Ready"
const PROVIDER = "error: Stopped by the provider"
const CUT = "error: Stopped before the reply was complete"
const STOPPED = "error: Stopped with an error"
const UNCLEAR = "error: Ended, check the result"

interface Row {
  name: string
  /** Reply `n`, from 1. `stop` aborts the turn. */
  send: (n: number, stop: (reason?: unknown) => void) => StreamedResponse
  /** What a `tool.didBatch` hook does after the first tool round. */
  batch?: "halt" | "endRun"
  channel: "turn.didEnd" | "turn.aborted"
  /** Proof that the run took the path of this row. An absent field is `undefined`. */
  end: Record<string, unknown>
  /** The status of SPEC 5.3. */
  status: string
}

const say = (
  stopReason: string | null,
  stopDetails: StreamedResponse["stopDetails"] = null,
): StreamedResponse => ({
  blocks: [{ type: "text", text: "part" }],
  text: "part",
  stopReason,
  stopDetails,
})

/** A call of a tool that does not exist, so each round fails. */
const call: StreamedResponse = {
  blocks: [{ type: "tool_use", name: "NoSuchTool", id: "c", input: {} }],
  text: "",
  stopReason: "tool_use",
}

const abortError = (): Error => Object.assign(new Error("aborted"), { name: "AbortError" })
const raise = (error: Error): never => {
  throw error
}

/** A run that ends with this reply and the outcome `completed`. */
const completed = (
  name: string,
  reply: string | null,
  stopReason: unknown,
  status: string,
): Row => ({
  name: `completed: ${name}`,
  send: () => say(reply),
  channel: "turn.didEnd",
  end: { ok: true, outcome: "completed", stopReason },
  status,
})

/** A run whose last reply is not complete. */
const truncated = (truncatedReason: string, reply: StreamedResponse, stopReason?: string): Row => ({
  name: `truncated: ${truncatedReason}`,
  send: () => reply,
  channel: "turn.didEnd",
  end: { ok: true, outcome: "truncated", truncatedReason, stopReason },
  status: CUT,
})

const ROWS: Row[] = [
  completed("a normal end", "end_turn", "end_turn", DONE),
  completed("a stop sequence", "stop_sequence", "stop_sequence", DONE),
  {
    name: "completed: a tool ends the run",
    send: () => call,
    batch: "endRun",
    channel: "turn.didEnd",
    end: { ok: true, outcome: "completed", stopReason: "tool_use" },
    status: DONE,
  },
  // Known limit: the payload is the same as for a tool that ends the run.
  completed("tool_use with no tool call", "tool_use", "tool_use", DONE),
  completed("a refusal", "refusal", "refusal", PROVIDER),
  completed("a content filter", "content_filter", "content_filter", PROVIDER),
  completed("a reason that the adapter does not know", "error", "error", UNCLEAR),
  completed("no reason from the server", null, null, UNCLEAR),
  truncated("max_tokens", say("max_tokens")),
  truncated(
    "interrupted_text",
    say("end_turn", { type: "stream_closed_without_terminal", message: "cut" }),
  ),
  truncated("context_window_exceeded", say("context_window_exceeded"), "context_window_exceeded"),
  truncated("pause_turn", say("pause_turn"), "pause_turn"),
  truncated("response_incomplete", say("error", { type: "response_incomplete" }), "error"),
  {
    name: "failed: the same tool error again and again",
    send: () => call,
    channel: "turn.didEnd",
    end: { ok: false, outcome: "failed", error: "repeated_tool_error" },
    status: STOPPED,
  },
  {
    name: "failed: a tool.didBatch halt",
    send: () => call,
    batch: "halt",
    channel: "turn.didEnd",
    end: { ok: false, outcome: "failed", error: "stop here" },
    status: STOPPED,
  },
  {
    name: "waiting: a permanent error",
    send: () => raise(Object.assign(new Error("bad request"), { errorClass: "permanent" })),
    channel: "turn.didEnd",
    end: { ok: false, aborted: undefined, outcome: "waiting" },
    status: STOPPED,
  },
  {
    name: "failed: a throw, on turn.aborted",
    send: () => raise(new TypeError("boom")),
    channel: "turn.aborted",
    end: { ok: false, aborted: undefined, outcome: "failed" },
    status: STOPPED,
  },
  {
    name: "aborted: a user stop",
    send: (_n, stop) => {
      stop()
      throw abortError()
    },
    channel: "turn.aborted",
    end: { ok: false, aborted: true, outcome: "aborted" },
    status: READY,
  },
  {
    name: "truncated: the wrap-up of SIGTERM",
    send: (n, stop) => {
      if (n > 1) return say("end_turn")
      stop(WRAP_UP_REASON)
      throw abortError()
    },
    channel: "turn.aborted",
    end: { ok: false, aborted: true, outcome: "truncated", error: "wrap_up" },
    status: READY,
  },
]

/** With these texts, core asks again after a cut reply, as in the CLI. */
const TEXTS: SyntheticTextProvider = {
  kinds: ["continue.max_tokens", "continue.stream_interrupted", "assistant.placeholder"],
  text: () => "go on",
}

const ENV_KEYS = ["MINIMAL_AGENT_CONFIG", "MINIMAL_AGENT_HOME"]
const before = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
let root: string
let loader: PluginLoader

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "terminal-outcome-"))
  process.env.MINIMAL_AGENT_HOME = root
  process.env.MINIMAL_AGENT_CONFIG = join(root, "config.jsonc")
  const none = join(root, "none")
  loader = await PluginLoader.load({
    roots: { embedded: [none], user: [none], project: [none] },
    logger: () => {},
  })
})

afterAll(() => {
  loader.bus().dispose()
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

interface End {
  channel: string
  payload: Record<string, unknown>
}

/** Run one turn of the real core. Gives each turn end that a hook got. */
async function endsOf(row: Row): Promise<End[]> {
  const ends: End[] = []
  const hooks = loader.hooks()
  const offs = ["turn.didEnd", "turn.aborted"].map((channel) =>
    hooks.on(
      channel,
      (payload: unknown) => {
        ends.push({ channel, payload: payload as Record<string, unknown> })
      },
      { caller: "plugin" },
    ),
  )
  if (row.batch !== undefined) {
    const answer = (payload: unknown) =>
      row.batch === "halt"
        ? { halt: true, reason: "stop here" }
        : { payload: { ...(payload as object), endRun: true } }
    offs.push(hooks.on("tool.didBatch", answer, { caller: "plugin" }))
  }
  const abort = new AbortController()
  let requests = 0
  const sendFn: TransportFn = async function* () {
    requests += 1
    // A wrong row must not loop for ever.
    if (requests > 20) throw new TypeError("too many requests")
    yield ""
    return row.send(requests, (reason) => abort.abort(reason))
  }
  try {
    const core = await buildTestCore({
      auth: { type: "api-key", token: "test" },
      loader,
      sendFn,
      retry: { clock: { now: () => 0, sleep: async () => {} }, random: () => 0 },
      syntheticTextProviders: [TEXTS],
    })
    const run = core.run("go", { signal: abort.signal })
    try {
      while (!(await run.next()).done) {
        // Read all of the output.
      }
    } catch {
      // A throw or an abort. The hook has the facts.
    }
    await flush()
    return ends
  } finally {
    for (const off of offs) off()
  }
}

/** The last status after this turn end. */
async function statusAfter({ channel, payload }: End): Promise<string | undefined> {
  const bench = new Bench()
  try {
    bench.attach({ status: "?" })
    await bench.start()
    await bench.finish(payload, channel)
    bench.clock.advance(2_000)
    return bench.status
  } finally {
    bench.close()
  }
}

describe("a turn end of the real core", () => {
  test.each(ROWS.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const ends = await endsOf(row)
    expect(ends).toHaveLength(1)
    const [end] = ends as [End]
    const fields = Object.keys(row.end).map((key) => [key, end.payload[key]])
    expect({ channel: end.channel, ...Object.fromEntries(fields) }).toEqual({
      channel: row.channel,
      ...row.end,
    })
    expect(await statusAfter(end)).toBe(row.status)
  })
})
