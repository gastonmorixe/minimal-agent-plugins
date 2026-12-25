/**
 * The owner of a delta turn, and the abort of a reply that is silent.
 *
 * A turn owns the state of its session. The store can remove a state while its
 * turn is open (LRU), and then a newer turn makes a new one. A late end of the
 * old turn must not change it. `clearDeltaSessions` stands for the removal.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import type { NetworkRequestInput, NetworkResponse } from "@minimal-agent/core/plugin-api/net/types"

import { bootstrapGenericEndpoint, genericEndpointAdapter } from "./adapter.ts"
import {
  clearDeltaSessions,
  DELTA_SURFACE_ID,
  type DeltaEnvelope,
  getDeltaSession,
  openAIChatDeltaCodec,
  translateDeltaStream,
} from "./delta-codec.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"

type Message = CanonicalRequest["messages"][number]

const SID = "s"
const MODEL: ModelEntry = {
  id: "delta-model",
  providerId: "generic-endpoint",
  surfaceId: DELTA_SURFACE_ID,
  displayName: "delta-model",
  capabilities: openAIChatDeltaCodec.defaultCapabilities,
  pricing: openAIChatDeltaCodec.defaultPricing,
  vendorIds: { firstParty: "delta-model" },
}
const message = (role: "user" | "assistant", text: string): Message => ({
  role,
  content: [{ type: "text", text }],
})
const Q1 = [message("user", "a")]
const Q2 = [...Q1, message("assistant", "r"), message("user", "b")]

const line = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`
const text = (content: string, finish: string | null = null): string =>
  line({ id: "c", model: "m", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })
const DONE = "data: [DONE]\n\n"
const end = (hash: string, len: number): string =>
  `${text("r", "stop")}${DONE}${line({ type: "delta.done", turn_id: "t", prefix_hash: hash, prefix_len: len })}`

function respond(
  body: string | ReadableStream<Uint8Array>,
  opts: { status?: number; encoding?: string } = {},
): NetworkResponse {
  const headers = {
    "x-delta-proxy": "1",
    ...(opts.encoding ? { "content-encoding": opts.encoding } : {}),
  }
  const res = new Response(body, { status: opts.status ?? 200, headers })
  return Object.assign(res, { transport: { id: "test" } }) as unknown as NetworkResponse
}
const conflict = (status: number, code: string) =>
  respond(JSON.stringify({ error: { code } }), { status })

/** A body that the test controls. It does not react to an abort. */
function openBody() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const state = { canceled: false }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel() {
      state.canceled = true
    },
  })
  const send = (part: string): void => controller.enqueue(new TextEncoder().encode(part))
  return { body, state, send, close: () => controller.close() }
}

let sent: DeltaEnvelope[] = []
/** Set by a test that must end the grace itself. */
let grace: AbortController | undefined

/** Start a turn. `ended` gives its text and its error. `seen` resolves at its first event. */
function start(
  messages: Message[],
  replies: ReadonlyArray<NetworkResponse | Promise<NetworkResponse>>,
  signal?: AbortSignal,
) {
  let index = 0
  const requested = Promise.withResolvers<void>()
  const events = genericEndpointAdapter.run({ modelId: "delta-model", messages, signal }, MODEL, {
    auth: { kind: "custom", headers: {} },
    sessionId: SID,
    networkClient: {
      request: async (input: NetworkRequestInput) => {
        sent.push(JSON.parse(String(input.body)) as DeltaEnvelope)
        requested.resolve()
        const reply = replies[index++]
        if (!reply) throw new Error("no more replies")
        return reply
      },
    },
  })
  const run = async () => {
    let out = ""
    try {
      for await (const event of events) if (event.type === "text_delta") out += event.text
      return { text: out, error: undefined }
    } catch (error) {
      return { text: out, error: error as Error }
    }
  }
  return { ended: run(), requested: requested.promise }
}

const session = () => getDeltaSession(SID)

/** A newer turn that has the state of the session, with its reply open. */
async function newerTurn() {
  clearDeltaSessions()
  const open = openBody()
  const turn = start(Q1, [respond(open.body)])
  await turn.requested
  const owner = session()?.inFlightOwner
  expect(owner).toBeDefined()
  // Something that a reset or a clear of the old turn would remove.
  session()?.sentMedia.set("sha", "image/png")
  const untouched = () => {
    expect(session()).toMatchObject({
      inFlight: true,
      inFlightOwner: owner,
      dirty: false,
      serverPrefixHash: "",
    })
    expect(session()?.noDeltaDone).toBeUndefined()
    expect(session()?.sentMedia.size).toBe(1)
  }
  const finish = async () => {
    open.send(end("h-new", 2))
    open.close()
    expect(await turn.ended).toEqual({ text: "r", error: undefined })
    expect(session()).toMatchObject({ inFlight: false, serverPrefixHash: "h-new" })
  }
  return { untouched, finish }
}

const ENV: Record<string, string> = {
  MINIMAL_AGENT_ENDPOINT: "http://localhost:1",
  MINIMAL_AGENT_FORMAT: DELTA_SURFACE_ID,
}
const savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    savedEnv[key] = process.env[key]
    process.env[key] = value
  }
  clearDeltaSessions()
  sent = []
  grace = undefined
  const codec: typeof openAIChatDeltaCodec = {
    ...openAIChatDeltaCodec,
    translateStream: (input) =>
      translateDeltaStream(input, {
        timeout: (ms) => grace?.signal ?? AbortSignal.timeout(ms),
      }),
  }
  const registry = makeTestRegistry()
  bootstrapGenericEndpoint({
    models: registry.models,
    providers: registry.providers,
    surfaceCodecs: { register() {}, find: () => codec, list: () => [codec] },
  })
})

afterEach(() => {
  for (const key of Object.keys(ENV)) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  clearDeltaSessions()
})

describe("a late end of an old turn does not change a newer turn", () => {
  for (const [how, tail] of [
    ["commits", end("h-old", 2)],
    ["ends with a turn that the proxy did not store", end("", 0)],
    ["is cut", text("par")],
  ] as const) {
    it(`the old reply ${how}`, async () => {
      const old = openBody()
      const first = start(Q1, [respond(old.body)])
      await first.requested
      const newer = await newerTurn()
      old.send(tail)
      old.close()
      await first.ended
      newer.untouched()
      await newer.finish()
    })
  }

  it("the grace of the old reply expires", async () => {
    grace = new AbortController()
    const old = openBody()
    const first = start(Q1, [respond(old.body)])
    await first.requested
    const newer = await newerTurn()
    old.send(`${text("r", "stop")}${DONE}`)
    await Bun.sleep(1)
    grace.abort()
    expect(await first.ended).toEqual({ text: "r", error: undefined })
    newer.untouched()
  })

  it("the old request fails before its headers", async () => {
    const old = Promise.withResolvers<NetworkResponse>()
    const first = start(Q1, [old.promise])
    await first.requested
    const newer = await newerTurn()
    old.reject(new Error("socket closed"))
    expect((await first.ended).error?.message).toBe("socket closed")
    newer.untouched()
    await newer.finish()
  })

  for (const [status, code] of [
    [409, "session_unknown"],
    [409, "turn_in_flight"],
    [422, "media_missing"],
  ] as const) {
    it(`the old request gets a ${status} ${code} and sends again`, async () => {
      const old = Promise.withResolvers<NetworkResponse>()
      const first = start(Q1, [old.promise, respond(end("h-old", 2))])
      await first.requested
      const newer = await newerTurn()
      old.resolve(conflict(status, code))
      expect(await first.ended).toEqual({ text: "r", error: undefined })
      expect(sent).toHaveLength(3)
      newer.untouched()
      await newer.finish()
    })
  }
})

for (const when of ["before", "after"] as const) {
  it(`a fork with no delta.done that ends ${when} the main turn does not set noDeltaDone`, async () => {
    const main = openBody()
    const first = start(Q1, [respond(main.body)])
    await first.requested
    grace = new AbortController()
    const fork = openBody()
    const side = start(Q1, [respond(fork.body)])
    await side.requested
    expect(sent[1]?.session_id).toStartWith(`${SID}:fork:`)
    fork.send(`${text("side", "stop")}${DONE}`)
    await Bun.sleep(1)

    const endMain = async () => {
      main.send(end("h1", 2))
      main.close()
      await first.ended
    }
    // After its end, the main turn is not the owner any more.
    if (when === "after") await endMain()
    grace.abort()
    expect(await side.ended).toEqual({ text: "side", error: undefined })
    expect(session()?.noDeltaDone).toBe(when === "after" ? false : undefined)
    if (when === "before") await endMain()
    expect(session()).toMatchObject({ dirty: false, noDeltaDone: false, serverPrefixHash: "h1" })
  })
}

describe("an abort of a silent reply whose body does not react to it", () => {
  const userStop = () => new DOMException("stop", "AbortError")
  for (const encoding of [undefined, "gzip"]) {
    for (const first of ["", "\x1f", text("par")]) {
      if (encoding && first.startsWith("data")) continue
      const name = `${encoding ?? "no encoding"}, ${first.length} bytes before it`
      it(`ends the turn and frees the session (${name})`, async () => {
        await start(Q1, [respond(end("h1", 2))]).ended
        const open = openBody()
        const abort = new AbortController()
        const turn = start(Q2, [respond(open.body, encoding ? { encoding } : {})], abort.signal)
        await turn.requested
        if (first) open.send(first)
        await Bun.sleep(1)
        expect(session()?.inFlight).toBe(true)

        abort.abort(userStop())
        const ended = await Promise.race([turn.ended, Bun.sleep(500).then(() => "held" as const)])
        expect(ended).toMatchObject({ error: { name: "AbortError" } })
        expect(open.state.canceled).toBe(true)
        expect(session()?.inFlight).toBe(false)

        // The next turn is a delta, not a fork.
        await start(Q2, [respond(end("h2", 4))]).ended
        expect(sent.at(-1)).toMatchObject({ session_id: SID, prefix_len: 2, prefix_hash: "h1" })
      })
    }
  }

  it("a user abort after the reply does not wait for the grace", async () => {
    grace = new AbortController()
    const open = openBody()
    const abort = new AbortController()
    const turn = start(Q1, [respond(open.body)], abort.signal)
    await turn.requested
    open.send(`${text("r", "stop")}${DONE}`)
    await Bun.sleep(1)
    abort.abort(userStop())
    const ended = await Promise.race([turn.ended, Bun.sleep(500).then(() => "held" as const)])
    expect(ended).toMatchObject({ text: "r", error: { name: "AbortError" } })
    expect(open.state.canceled).toBe(true)
  })

  it("the close of the watchdog after the reply still waits for delta.done", async () => {
    const open = openBody()
    const abort = new AbortController()
    const turn = start(Q1, [respond(open.body)], abort.signal)
    await turn.requested
    open.send(`${text("r", "stop")}${DONE}`)
    await Bun.sleep(1)
    abort.abort(Object.assign(new Error("close"), { kind: "post_stop_close" }))
    await Bun.sleep(1)
    open.send(line({ type: "delta.done", turn_id: "t", prefix_hash: "h1", prefix_len: 2 }))
    expect(await turn.ended).toEqual({ text: "r", error: undefined })
    expect(session()).toMatchObject({ inFlight: false, dirty: false, serverPrefixHash: "h1" })
  })
})
