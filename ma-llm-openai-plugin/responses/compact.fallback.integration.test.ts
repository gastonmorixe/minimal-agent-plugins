/**
 * What an OpenAI model gets after a compaction. The real discovery, adapter,
 * checkpoint texts, `AgentCore` and session store run against a fake network
 * client. Turn 1 holds a fact, and the next request must not lose it with no
 * sign.
 *
 * The product runs with the remote compaction off. The tests with "switch on"
 * register the full adapter, as `bootstrapOpenAI` does when
 * `REMOTE_COMPACT_ENABLED` is true.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test"

import {
  defaultAuthStore,
  resetDefaultAuthStoreForTests,
} from "@minimal-agent/core/host/auth-store"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerProvider,
} from "@minimal-agent/core/host/model-registry"
import {
  NetworkClient,
  type NetworkRequest,
  NetworkResponse,
} from "@minimal-agent/core/host/network"
import { bootProviderDiscovery } from "@minimal-agent/core/host/provider-discovery-boot"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import { loadSession } from "@minimal-agent/core/host/session-restore"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"

import { OLD_REMOTE_CHECKPOINTS } from "../__fixtures__/old-remote-checkpoints.ts"
import { openaiAdapter } from "../adapter.ts"

const PLUGINS = resolve(import.meta.dir, "../..")
const MODEL = "gpt-6-astra"
const FACT = "MARKER-FACT-ZEBRA-4417"
const QUESTION = "NEXT-QUESTION: what is the fact?"
const SUMMARY = "SUMMARY-TEXT-OF-THE-MODEL"
const NOT_COMPLETE = "OpenAI Responses Compact API: the answer is not complete"

const AUTH = {
  "api-key": { type: "api-key", token: "sk-fake" },
  oauth: {
    type: "provider",
    auth: {
      kind: "oauth",
      token: "fake-access",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: { "ChatGPT-Account-ID": "acct-fake" },
    },
  },
} as const

const message = (text: string) => ({
  type: "message",
  id: "msg_1",
  role: "assistant",
  content: [{ type: "output_text", text }],
})

/** A Responses stream with one text. `cut`: the output limit ended it. */
function reply(text: string, cut: boolean): string {
  const part = { item_id: "msg_1", output_index: 0, content_index: 0 }
  const end = cut
    ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }
    : { status: "completed" }
  const usage = { input_tokens: 10, output_tokens: 3 }
  return [
    { type: "response.created", response: { id: "r", model: MODEL } },
    { type: "response.content_part.added", ...part, part: { type: "output_text", text: "" } },
    { type: "response.output_text.delta", ...part, delta: text },
    { type: "response.output_text.done", ...part, text },
    {
      type: cut ? "response.incomplete" : "response.completed",
      response: { id: "r", model: MODEL, ...end, output: [message(text)], usage },
    },
  ]
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("")
}

/** The fake server: what it got, and what it answers. */
const server = {
  hits: [] as Array<{ path: string; body: string }>,
  overflows: 0,
  cutSummary: false,
  compact: {} as unknown,
}

const networkClient = new NetworkClient({
  primary: {
    id: "fake",
    request: async (req: NetworkRequest) => {
      const body = req.capture?.requestBody ?? (typeof req.body === "string" ? req.body : "")
      const path = new URL(req.url).pathname
      server.hits.push({ path, body })
      const answer = (status: number, type: string, text: string) =>
        new NetworkResponse({
          status,
          headers: { "content-type": type },
          transport: { id: "fake" },
          body: new Blob([text]).stream(),
        })
      const json = (status: number, value: unknown) =>
        answer(status, "application/json", JSON.stringify(value))
      if (path.endsWith("/responses/compact")) return json(200, server.compact)
      if (!path.endsWith("/responses")) return json(404, {})
      if (server.overflows > 0) {
        server.overflows -= 1
        const code = "context_length_exceeded"
        const text = "Your input exceeds the context window of this model."
        return json(400, { error: { message: text, type: "invalid_request_error", code } })
      }
      // Only the summary request has the summary prompt.
      const isSummary = !body.includes("NEXT-QUESTION") && server.hits.length > 5
      const text = isSummary ? SUMMARY : `answer ${server.hits.length}`
      return answer(200, "text/event-stream", reply(text, isSummary && server.cutSummary))
    },
  },
})

const prevAuthFile = process.env.MINIMAL_AGENT_AUTH_FILE
let workDir = ""
let loader: Awaited<ReturnType<typeof PluginLoader.load>>

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), "ma-openai-compact-"))
  process.env.MINIMAL_AGENT_AUTH_FILE = join(workDir, "auth.jsonc")
  const roots = join(workDir, "plugins")
  mkdirSync(roots)
  for (const id of ["ma-llm-openai-plugin", "ma-sideband-plugin", "ma-turn-recovery-plugin"]) {
    symlinkSync(join(PLUGINS, id), join(roots, id))
  }
  loader = await PluginLoader.load({ roots: { embedded: [roots] }, logger: () => {} })
})

beforeEach(async () => {
  Object.assign(server, { hits: [], overflows: 0, cutSummary: false, compact: {} })
  resetDefaultAuthStoreForTests()
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  await bootProviderDiscovery({ roots: [join(workDir, "plugins")] })
})

afterAll(() => {
  loader?.hooks().dispose()
  clearProviderPlugins()
  clearModelRegistry()
  clearProviderRegistry()
  if (prevAuthFile === undefined) delete process.env.MINIMAL_AGENT_AUTH_FILE
  else process.env.MINIMAL_AGENT_AUTH_FILE = prevAuthFile
  resetDefaultAuthStoreForTests()
  if (workDir) rmSync(workDir, { recursive: true, force: true })
})

type Core = Awaited<ReturnType<typeof buildTestCore>>

async function turn(core: Core, text: string): Promise<string> {
  const gen = core.run(text)
  for (;;) {
    const step = await gen.next()
    if (step.done) return step.value.outcome
  }
}

/** Store one fake credential: the requests read it, not the session value. */
function login(auth: keyof typeof AUTH): void {
  rmSync(join(workDir, "auth.jsonc"), { force: true })
  resetDefaultAuthStoreForTests()
  if (auth === "api-key") {
    defaultAuthStore().set("openai-api-key", "OpenAI API Key", {
      tokenType: "api-key",
      apiKey: "sk-fake",
    })
    return
  }
  defaultAuthStore().set("openai-chatgpt-oauth", "OpenAI ChatGPT (OAuth)", {
    tokenType: "oauth",
    accessToken: "fake-access",
    refreshToken: "fake-refresh",
    idToken: "fake-id",
    expiresAt: Date.now() + 3_600_000,
    accountId: "acct-fake",
  })
}

/** A core after 5 turns. The first one holds the fact. */
async function session(auth: keyof typeof AUTH = "oauth") {
  login(auth)
  const notices: string[] = []
  const core = await buildTestCore({
    auth: AUTH[auth],
    model: MODEL,
    providerId: "openai",
    loader,
    networkClient,
    eventSink: { emit: (e) => void (e.type === "notice" && notices.push(e.notice.kind)) },
  })
  await turn(core, `Remember this fact: ${FACT}`)
  for (let i = 2; i <= 5; i++) await turn(core, `filler question ${i}`)
  expect(server.hits.at(-1)?.body).toContain(FACT)
  server.hits = server.hits.slice(0, 0)
  // The fake server tells a summary from the first turns by this number.
  server.hits.push(...Array.from({ length: 5 }, () => ({ path: "", body: "" })))
  const sent = () => server.hits.slice(5)
  return { core, notices, sent }
}

const isRemote = (hit: { path: string }) => hit.path.endsWith("/responses/compact")

describe("the product: remote compaction is off", () => {
  for (const auth of ["api-key", "oauth"] as const) {
    for (const opts of [{ reason: "manual" }, { reason: "manual", mode: "remote" }] as const) {
      it(`${auth}, ${JSON.stringify(opts)}: the model summarizes the fact, and the next request has the summary`, async () => {
        const { core, notices, sent } = await session(auth)
        const stats = await core.compact(opts)
        expect(await turn(core, QUESTION)).toBe("completed")
        expect(sent().some(isRemote)).toBe(false)
        expect(sent()).toHaveLength(2)
        expect(sent()[0]?.body).toContain(FACT)
        expect(sent()[1]?.body).toContain(SUMMARY)
        expect(sent()[1]?.body).toContain(QUESTION)
        expect(stats).toMatchObject({ kind: "local", summaryText: SUMMARY })
        expect(notices).toEqual([])
      })
    }

    it(`${auth}, the context is full: the new question stays in the next request, with one notice`, async () => {
      const { core, notices, sent } = await session(auth)
      server.overflows = 1
      expect(await turn(core, QUESTION)).toBe("completed")
      expect(sent().at(-1)?.body).toContain(QUESTION)
      expect(sent().at(-1)?.body).toContain("filler question 5")
      expect(sent().some(isRemote)).toBe(false)
      expect(sent()).toHaveLength(2)
      expect(notices).toEqual(["context_cut_no_summary"])
    })
  }

  it("the summary fails: one request, the history stays, and no later turn sends it again", async () => {
    const { core, sent } = await session()
    server.cutSummary = true
    await expect(core.compact({ reason: "manual" })).rejects.toMatchObject({
      category: "incomplete_summary",
      upstreamType: "max_tokens",
    })
    expect(sent()).toHaveLength(1)
    for (let i = 0; i < 3; i++) expect(await turn(core, `${QUESTION} ${i}`)).toBe("completed")
    expect(sent()).toHaveLength(4)
    for (const hit of sent()) expect(hit.body).toContain(FACT)
  })

  for (const [kind, text] of OLD_REMOTE_CHECKPOINTS) {
    it(`an old session with a ${kind} checkpoint opens and continues with the same input`, async () => {
      const sid = `old-${kind}`
      const ts = "2026-12-31T23:01:10.000Z"
      const content = [{ type: "text", text }]
      const rows = [
        { kind: "meta", formatVersion: 1, sid, createdAt: ts, model: MODEL, cwd: workDir },
        { kind: "user", ts, content: [{ type: "text", text: FACT }], id: "u1" },
        { kind: "assistant", ts, content: [{ type: "text", text: "a1" }], stopReason: "end_turn" },
        {
          kind: "compact",
          ts,
          reason: "manual",
          compactKind: "remote",
          messagesBefore: 2,
          messagesAfter: 1,
          replacementMessages: [{ role: "user", content }],
        },
      ]
      const file = rows.map((r) => JSON.stringify(r)).join("\n")
      writeFileSync(join(workDir, `${sid}.jsonl`), `${file}\n`)
      const { messages } = loadSession(sid, workDir, { sideband: loader.sideband() })
      const { core, sent } = await session()
      core.replaceMessages(messages)
      expect(await turn(core, QUESTION)).toBe("completed")
      const { input } = JSON.parse(sent()[0]?.body ?? "{}") as { input: Array<{ role: string }> }
      expect(input.filter((i) => i.role !== "developer")).toEqual([
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text },
            { type: "input_text", text: QUESTION },
          ],
        } as never,
      ])
    })
  }
})

describe("switch on: an answer that is not complete never replaces the history", () => {
  const incomplete = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }
  const code = { code: "server_error", message: "private text" }
  const notCode = { code: "private text", reason: "private text" }
  const item = { type: "compaction", encrypted_content: "ENC" }
  const failed = { code: "request_failed" }
  const empty = { code: "empty_summary" }
  const CASES = [
    ["incomplete, cut text", { ...incomplete, output: [message("CUT-SUMM")] }, failed],
    ["incomplete, no output", { ...incomplete, output: [] }, failed],
    ["incomplete, an item", { ...incomplete, output: [item] }, failed],
    ["in progress, text", { status: "in_progress", output: [message("CUT-SUMM")] }, failed],
    ["failed, no output", { status: "failed", error: code, output: [] }, failed],
    ["an error and no status", { error: code, output: [message("CUT-SUMM")] }, failed],
    [
      "no status, incomplete details",
      { incomplete_details: { reason: "max_output_tokens" }, output: [message("CUT-SUMM")] },
      { ...failed, detail: `${NOT_COMPLETE}, max_output_tokens` },
    ],
    [
      "an error code that is a text",
      { status: "failed", error: notCode, output: [] },
      { ...failed, detail: `${NOT_COMPLETE}, failed` },
    ],
    [
      "a reason that is a text",
      { status: "incomplete", incomplete_details: notCode, output: [] },
      { ...failed, detail: `${NOT_COMPLETE}, incomplete` },
    ],
    [
      "a status that is a text",
      { status: "private text", output: [] },
      { ...failed, detail: NOT_COMPLETE },
    ],
    ["completed, only reasoning", { status: "completed", output: [{ type: "reasoning" }] }, empty],
  ] as const

  for (const [name, body, remoteError] of CASES) {
    it(`${name}, manual: the model writes the summary`, async () => {
      registerProvider(openaiAdapter)
      server.compact = body
      const { core, sent } = await session()
      const stats = await core.compact({ reason: "manual" })
      expect(stats).toMatchObject({ kind: "local", summaryText: SUMMARY, remoteError })
      expect(JSON.stringify(stats)).not.toContain("private text")
      expect(sent().map(isRemote)).toEqual([true, false])
      expect(sent()[1]?.body).toContain(FACT)
      expect(JSON.stringify(core.messages)).not.toContain("CUT-SUMM")
    })

    it(`${name}, the context is full: the new question stays, with one notice`, async () => {
      registerProvider(openaiAdapter)
      server.compact = body
      const { core, notices, sent } = await session()
      server.overflows = 1
      expect(await turn(core, QUESTION)).toBe("completed")
      expect(sent().map(isRemote)).toEqual([false, true, false])
      expect(sent()[2]?.body).toContain(QUESTION)
      expect(notices).toEqual(["context_cut_no_summary"])
    })
  }

  for (const status of [
    { status: "completed", error: null },
    { status: null, incomplete_details: null },
    {},
  ]) {
    it(`a complete answer with ${JSON.stringify(status)} is used`, async () => {
      registerProvider(openaiAdapter)
      server.compact = { ...status, output: [message("REMOTE-TEXT"), item] }
      const { core, sent } = await session()
      const stats = await core.compact({ reason: "manual" })
      expect(stats.kind).toBe("remote")
      expect(sent().map(isRemote)).toEqual([true])
      expect(JSON.stringify(core.messages)).toContain("REMOTE-TEXT")
    })
  }
})
