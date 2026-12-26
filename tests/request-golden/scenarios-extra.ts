/**
 * Extra scenarios for the request golden harness: media, resume, kill-resume,
 * stream salvage and compaction. Split from scenarios.ts to keep files small.
 */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  NetworkClient,
  NetworkResponse,
  type NetworkTransport,
} from "@minimal-agent/core/host/network"
import { loadSession } from "@minimal-agent/core/host/session-restore"
import { FileTrackingStore } from "@minimal-agent/core/host-kit/file-tracking-store"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import {
  registerTestProvider,
  sseBodyFromEvents,
} from "@minimal-agent/core/testing/provider-fixture"

import { pluginSideband } from "../support/sideband.ts"

import type { CoreExtra, Scenario, ScenarioCtx } from "./harness.ts"

const bash = (command: string) => ({ name: "Bash", input: { command } })
const SID = "golden-sid"
const FIXTURES = join(import.meta.dir, "fixtures")

/** Fixed 24 byte PNG header (16x16), enough for the media probe. */
function pngBytes(): Uint8Array {
  const b = new Uint8Array(24)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  b.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8)
  b[19] = 16
  b[23] = 16
  return b
}

const openStore = (dir: string, cwd: string) =>
  SessionStore.open({
    sid: SID,
    dir,
    model: "test-model",
    cwd,
    systemHash: "h",
    toolsHash: "h",
    agentVersion: "test",
    now: () => new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
  })

const sessionDir = (root: string) => join(root, "sessions")

/** Core with a session store in the scenario root. */
const storeDeps = ({ root, cwd }: { root: string; cwd: string }): CoreExtra => ({
  store: openStore(sessionDir(root), cwd),
})

/** Load the saved transcript and make a new core that starts from it. */
async function resumeCore(ctx: ScenarioCtx): Promise<ScenarioCtx["core"]> {
  const loaded = loadSession(SID, sessionDir(ctx.root), { sideband: await pluginSideband() })
  const next = await ctx.newCore({
    store: SessionStore.open({
      sid: SID,
      dir: sessionDir(ctx.root),
      model: "test-model",
      cwd: ctx.cwd,
      systemHash: "h",
      toolsHash: "h",
      agentVersion: "test",
      existsOk: true,
    }),
  })
  next.replaceMessages(loaded.messages)
  next.noteSessionResumed()
  return next
}

const summaryEvents = (text: string) => [
  {
    type: "message_start",
    messageId: "msg_golden_summary",
    modelId: "golden-compact-model",
    initialUsage: { inputTokens: 1, outputTokens: 0 },
  },
  { type: "text_start", index: 0 },
  { type: "text_delta", index: 0, text },
  { type: "text_stop", index: 0 },
  { type: "message_delta", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
  { type: "message_stop" },
]

function compactDeps(): CoreExtra {
  registerTestProvider({
    id: "golden-compact-prov",
    models: [{ id: "golden-compact-model" }],
  })
  const transport: NetworkTransport = {
    id: "fake",
    request: async () =>
      new NetworkResponse({
        status: 200,
        headers: { "content-type": "text/event-stream" },
        transport: { id: "fake", protocol: "h2" },
        body: sseBodyFromEvents(summaryEvents("GOLDEN-SUMMARY-TEXT") as never),
      }),
  }
  return {
    model: "golden-compact-model",
    providerId: "golden-compact-prov",
    networkClient: new NetworkClient({ primary: transport }),
  }
}

/**
 * Run a local compaction and record the summary request. The summary request
 * goes through the provider adapter, not the scripted send, so the harness
 * does not see it. Re-register the compact test provider with a wrapped run()
 * that records the canonical request (signal dropped), then restore a plain
 * provider so later scenarios see the normal one.
 */
async function compactRecordingSummary(
  ctx: ScenarioCtx,
  opts: { mode: "local"; keepTail: number; focus: string; reason: "manual" },
): Promise<void> {
  const reg = () =>
    registerTestProvider({ id: "golden-compact-prov", models: [{ id: "golden-compact-model" }] })
  const { adapter } = reg()
  const inner = adapter.run.bind(adapter)
  adapter.run = (req, model, runCtx) => {
    const { signal: _signal, ...rest } = req
    ctx.record(rest as Record<string, unknown>)
    return inner(req, model, runCtx)
  }
  try {
    await ctx.core.compact(opts)
  } finally {
    reg()
  }
}

/** Known identity override for the preamble scenario (core applyPromptPartOverride). */
const GOLDEN_COMPACT_IDENTITY = "GOLDEN-COMPACT-IDENTITY"

/**
 * Golden `resolveSystemPrompt` hook: the identity, a line with the other ctx
 * fields, an empty block (core drops it), then the body. The body stays last,
 * as with the real Anthropic hook.
 */
const goldenResolveSystemPrompt = (c: {
  identity: string
  body: Array<{ type: "text"; text: string }>
  authKind: string
  modelId: string
}) => [
  { type: "text" as const, text: `ID:${c.identity}` },
  { type: "text" as const, text: `CTX:authKind=${c.authKind} modelId=${c.modelId}` },
  { type: "text" as const, text: "" },
  ...c.body,
]

/**
 * Like compactRecordingSummary, but the fresh test provider plugin also has a
 * `resolveSystemPrompt` hook, so core takes the preamble branch of
 * buildCompactSummarySystem. `remote` also gives the fresh adapter a
 * `compact()` that records its request (tryRemoteCompact) and returns one
 * fixed replacement message. The finally restores the core overrides and
 * re-registers a plain provider (no hook, no compact), even when compact throws.
 */
async function compactRecordingWithPreamble(
  ctx: ScenarioCtx,
  opts: {
    /** Identity override for the compact call only (core applyPromptPartOverride). */
    identity?: string
    mode: "local" | "remote"
    keepTail: number
    focus: string
    reason: "manual"
  },
): Promise<void> {
  const { identity, ...compactOpts } = opts
  // AgentCore.compact forwards its `systemPromptOverrides` field to runCompact
  // (core sdk/agent-core.ts compact()). Set it for this call only, so the live
  // turns keep the base identity (no-core-fallback checks system[0]).
  const core = ctx.core as unknown as { systemPromptOverrides?: unknown }
  const prevOverrides = core.systemPromptOverrides
  if (identity !== undefined) {
    core.systemPromptOverrides = { identity: { kind: "replace", text: identity } }
  }
  const reg = () =>
    registerTestProvider({ id: "golden-compact-prov", models: [{ id: "golden-compact-model" }] })
  const { adapter, plugin } = reg()
  plugin.resolveSystemPrompt = goldenResolveSystemPrompt as never
  const inner = adapter.run.bind(adapter)
  adapter.run = (req, model, runCtx) => {
    const { signal: _signal, ...rest } = req
    ctx.record(rest as Record<string, unknown>)
    return inner(req, model, runCtx)
  }
  if (opts.mode === "remote") {
    adapter.compact = async ({ req }) => {
      const { signal: _signal, ...rest } = req
      ctx.record(rest as Record<string, unknown>)
      return {
        kind: "remote",
        replacementMessages: [{ role: "user", content: "GOLDEN-REMOTE-CHECKPOINT" }],
      }
    }
  }
  try {
    await ctx.core.compact(compactOpts)
  } finally {
    core.systemPromptOverrides = prevOverrides
    reg()
  }
}

const editA = {
  name: "Edit",
  input: { file_path: "a.txt", old_string: "hello", new_string: "bye" },
}

/** Edit-after-state scenario: core gets a file tracking store so the precondition runs. */
const staleFile = (
  name: string,
  script: Scenario["script"],
  shell?: (file: string) => string,
): Scenario => ({
  name,
  script,
  setup: (cwd) => {
    writeFileSync(join(cwd, "a.txt"), "hello\n")
    // Bash keeps its own cwd from process start, so it needs the absolute path.
    if (shell) {
      const call = script.flatMap((r) => r.tools ?? []).find((t) => t.name === "Bash")
      if (call) call.input = { command: shell(join(cwd, "a.txt")) }
    }
  },
  coreDeps: ({ root, cwd }) => ({
    fileTrackingStore: new FileTrackingStore({ sid: SID, dir: join(root, "ft"), cwd }),
  }),
  run: async ({ turn }) => turn("edit a.txt"),
  keep: [-1],
})

/** Resume a recorded compacted session fixture, then run one new user turn. */
const resumeFixture = (name: string, file: string): Scenario => ({
  name,
  script: [{ text: "after resume" }],
  coreDeps: storeDeps,
  run: async (ctx) => {
    mkdirSync(sessionDir(ctx.root), { recursive: true })
    copyFileSync(join(FIXTURES, file), join(sessionDir(ctx.root), `${SID}.jsonl`))
    const next = await resumeCore(ctx)
    await ctx.turnOn(next, "question five")
  },
  keep: [-1],
})

/** The text that the outcome offsets refer to (SPEC v6.1 D8 rule 1). */
const recordText = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const first = content.find((b) => (b as { type?: unknown })?.type === "text") as
    | { text?: unknown }
    | undefined
  return typeof first?.text === "string" ? first.text : ""
}

/**
 * SPEC v6.1 D8 rule 4 twin: one tool round, then the stored tool_result
 * records are rewritten to the old form (no `outcome`) or to the new form (a
 * valid `outcome` record: body to the end of the text, no spans). The run
 * then resumes and sends one more request. The scenario throws when restore
 * does not give the expected block (an outcome on the new twin, none on the
 * old twin), so the twin golden compares a real outcome against none.
 */
const resumeToolResults = (name: string, withOutcome: boolean): Scenario => ({
  name,
  script: [{ tools: [bash("printf 'one\\ntwo\\n'")] }, { text: "done" }, { text: "after resume" }],
  coreDeps: storeDeps,
  run: async (ctx) => {
    await ctx.turn("run it")
    const path = join(sessionDir(ctx.root), `${SID}.jsonl`)
    const rows = readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    let results = 0
    for (const row of rows) {
      if (row.kind !== "tool_result") continue
      results++
      delete row.outcome
      if (withOutcome) {
        const text = recordText(row.content)
        row.outcome = { v: 1, bodyEnd: text.length, annotations: [], data: { lines: 2 } }
      }
    }
    if (results !== 1) throw new Error(`${name}: expected 1 tool_result record, got ${results}`)
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`)
    const sideband = await pluginSideband()
    const restored = loadSession(SID, sessionDir(ctx.root), { sideband }).messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    )
    const block = restored.find((b) => b.type === "tool_result") as
      | Record<string, unknown>
      | undefined
    if (!block) throw new Error(`${name}: restore gave no tool_result block`)
    const has = "outcome" in block
    if (has !== withOutcome) {
      throw new Error(`${name}: restored outcome present=${has}, want ${withOutcome}`)
    }
    const next = await resumeCore(ctx)
    await ctx.turnOn(next, "continue")
  },
  keep: [-1],
})

export const EXTRA_SCENARIOS: Scenario[] = [
  {
    // D8 rule 4: the resumed tool_result comes from the stored record.
    name: "resume-tool-result",
    script: [
      { tools: [bash("printf 'one\\ntwo\\n'")] },
      { text: "done" },
      { text: "after resume" },
    ],
    coreDeps: storeDeps,
    run: async (ctx) => {
      await ctx.turn("run it")
      const next = await resumeCore(ctx)
      await ctx.turnOn(next, "continue")
    },
    keep: [-1],
  },
  resumeToolResults("resume-old-tool-results", false),
  resumeToolResults("resume-new-tool-results", true),
  resumeFixture("resume-old-compacted-tail", "old-compacted-tail.jsonl"),
  resumeFixture("resume-old-compacted-local", "old-compacted-local.jsonl"),
  resumeFixture("resume-new-compacted-tail", "new-compacted-tail.jsonl"),
  resumeFixture("resume-new-compacted-local", "new-compacted-local.jsonl"),
  {
    name: "binary-read",
    script: [{ tools: [{ name: "Read", input: { file_path: "blob.bin" } }] }],
    setup: (cwd) => {
      const bytes = new Uint8Array(512)
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 7 === 0 ? 0 : (i * 31) % 256
      writeFileSync(join(cwd, "blob.bin"), bytes)
    },
    run: async ({ turn }) => turn("read the binary file"),
  },
  {
    name: "data-uri",
    script: [
      {
        tools: [
          bash(`printf 'data:text/plain;base64,%s\\n' "$(head -c 600 /dev/zero | tr '\\0' 'A')"`),
        ],
      },
    ],
    run: async ({ turn }) => turn("print a data uri"),
  },
  {
    name: "image-read",
    script: [{ tools: [{ name: "Read", input: { file_path: "shot.png" } }] }],
    setup: (cwd) => writeFileSync(join(cwd, "shot.png"), pngBytes()),
    coreDeps: () => {
      registerTestProvider({
        id: "golden-img-prov",
        models: [{ id: "golden-img-model", capabilities: { modalities: { image: true } } }],
      })
      return { model: "golden-img-model", providerId: "golden-img-prov" }
    },
    run: async ({ turn }) => turn("look at the image"),
  },
  {
    name: "resume",
    script: [{ text: "first answer" }, { text: "second answer" }],
    coreDeps: storeDeps,
    run: async (ctx) => {
      await ctx.turn("turn one")
      const next = await resumeCore(ctx)
      await ctx.turnOn(next, "turn two after resume")
    },
  },
  {
    name: "kill-resume",
    script: [{ text: "earlier answer" }, { tools: [bash("echo hi")] }, { text: "after resume" }],
    keep: [-1],
    coreDeps: storeDeps,
    run: async (ctx) => {
      await ctx.turn("earlier work")
      await ctx.turn("start work")
      // Simulate a kill: cut the transcript right after the tool_use record.
      const path = join(sessionDir(ctx.root), `${SID}.jsonl`)
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
      const at = lines.findLastIndex(
        (l) => l.includes('"kind":"assistant"') && l.includes("tool_use"),
      )
      writeFileSync(path, `${lines.slice(0, at + 1).join("\n")}\n`)
      const next = await resumeCore(ctx)
      await ctx.turnOn(next, "continue after kill")
    },
  },
  {
    name: "stream-salvage",
    script: [
      {
        tools: [bash("echo salvaged")],
        stopReason: "end_turn",
        stopDetails: { type: "stream_closed_without_terminal" },
      },
    ],
    run: async ({ turn }) => turn("run a command, stream will drop"),
  },
  {
    name: "tail-compaction",
    script: [{ text: "a1" }, { text: "a2" }, { text: "a3" }, { text: "after compact" }],
    run: async ({ turn, core }) => {
      await turn("question one")
      await turn("question two")
      await turn("question three")
      await core.compact({ mode: "tail", keepTail: 2, reason: "manual" })
      await turn("question four")
    },
    keep: [-1],
  },
  {
    name: "local-compaction",
    script: [{ text: "a1" }, { text: "a2" }, { text: "after compact" }],
    coreDeps: () => compactDeps(),
    run: async ({ turn, core }) => {
      await turn("question one")
      await turn("question two")
      await core.compact({ mode: "local", keepTail: 2, reason: "manual" })
      await turn("question three")
    },
    keep: [-1],
  },
  {
    // Keeps the compaction summary request (index 2: after two turns) with the
    // summary system prompt and the focus line, plus the next turn (15d.0).
    name: "local-compaction-summary-request",
    script: [{ text: "a1" }, { text: "a2" }, { text: "after compact" }],
    coreDeps: () => compactDeps(),
    run: async (ctx) => {
      await ctx.turn("question one")
      await ctx.turn("question two")
      await compactRecordingSummary(ctx, {
        mode: "local",
        keepTail: 2,
        focus: "keep the API stable",
        reason: "manual",
      })
      await ctx.turn("question three")
    },
    keep: [2, -1],
  },
  {
    // 15d0b: the summary system on the provider resolveSystemPrompt path
    // (core run-compact.ts buildCompactSummarySystem). A known identity
    // override for the compact call only, a multi-block system with an empty
    // block dropped, body last.
    name: "local-compaction-summary-request-preamble",
    script: [{ text: "a1" }, { text: "a2" }, { text: "after compact" }],
    coreDeps: () => compactDeps(),
    run: async (ctx) => {
      await ctx.turn("question one")
      await ctx.turn("question two")
      await compactRecordingWithPreamble(ctx, {
        identity: GOLDEN_COMPACT_IDENTITY,
        mode: "local",
        keepTail: 2,
        focus: "keep the API stable",
        reason: "manual",
      })
      await ctx.turn("question three")
    },
    keep: [2, -1],
  },
  {
    // 15d0b: the remote compact request (tryRemoteCompact) with the same
    // preamble hook. No identity override: the identity comes from the base
    // prompt holder the loader registered (ma-base-prompt-plugin).
    name: "remote-compaction-request-preamble",
    script: [{ text: "a1" }, { text: "a2" }, { text: "after compact" }],
    coreDeps: () => compactDeps(),
    run: async (ctx) => {
      await ctx.turn("question one")
      await ctx.turn("question two")
      await compactRecordingWithPreamble(ctx, {
        mode: "remote",
        keepTail: 2,
        focus: "keep the API stable",
        reason: "manual",
      })
      await ctx.turn("question three")
    },
    keep: [2, -1],
  },
  {
    name: "unknown-tool",
    script: [{ tools: [{ name: "NoSuchTool", input: {} }] }],
    run: async ({ turn }) => turn("call a tool that does not exist"),
    keep: [-1],
  },
  {
    name: "grep-bad-regex",
    needsRg: true,
    script: [{ tools: [{ name: "Grep", input: { pattern: "(" } }] }],
    run: async ({ turn }) => turn("grep with a broken regex"),
    keep: [-1],
  },
  staleFile("stale-file-never-read", [{ tools: [editA] }]),
  staleFile(
    "stale-file-changed",
    [
      { tools: [{ name: "Read", input: { file_path: "a.txt" } }] },
      { tools: [bash("")] },
      { tools: [editA] },
    ],
    (f) => `echo x >> '${f}'`,
  ),
  staleFile(
    "stale-file-missing",
    [
      { tools: [{ name: "Read", input: { file_path: "a.txt" } }] },
      { tools: [bash("")] },
      { tools: [editA] },
    ],
    (f) => `rm '${f}'`,
  ),
  {
    name: "invalid-input-missing",
    script: [{ tools: [{ name: "Read", input: {} }] }],
    run: async ({ turn }) => turn("read with no path"),
    keep: [-1],
  },
  {
    name: "invalid-input-type",
    script: [{ tools: [{ name: "Bash", input: { command: 5 } }] }],
    run: async ({ turn }) => turn("run bash with a number"),
    keep: [-1],
  },
  {
    name: "plugin-handler-throws",
    script: [{ tools: [{ name: "FixtureThrow", input: {} }] }],
    pluginRoots: () => [join(FIXTURES, "throw")],
    run: async ({ turn }) => turn("call the throwing fixture tool"),
    keep: [-1],
  },
  {
    name: "policy-deny-default",
    script: [{ tools: [bash("echo hi")] }],
    pluginRoots: () => [join(FIXTURES, "deny")],
    run: async ({ turn }) => turn("run bash under a deny hook"),
    keep: [-1],
  },
  {
    // Pins the stream-interrupted continue text (text with no tool calls).
    name: "stream-interrupted-text-continue",
    script: [
      { text: "partial", stopDetails: { type: "stream_closed_without_terminal" } },
      { text: "rest" },
    ],
    run: async ({ turn }) => turn("write, the stream will drop"),
    keep: [-1],
  },
  {
    // Pins the note after the server refused each tool call of a reply. The
    // server refuses each time, so the last request is the one with the note.
    name: "tool-calls-not-run-continue",
    script: Array.from({ length: 3 }, () => ({
      text: "notice",
      stopDetails: { type: "tool_calls_not_run", message: "undeclared_parameter" },
    })),
    run: async ({ turn }) => turn("do the work, the server refuses the call"),
    keep: [-1],
  },
  {
    // Pins the placeholder core inserts for an empty assistant reply that
    // hit the output-token limit, plus the output-truncated continue text.
    name: "empty-response-placeholder",
    script: [{ stopReason: "max_tokens" }, { text: "rest" }],
    run: async ({ turn }) => turn("answer, the reply will be empty"),
    keep: [-1],
  },
  {
    // Pins the streak note on the 3rd truncated Read in a row.
    name: "streak-note-read",
    script: Array.from({ length: 3 }, () => ({
      tools: [{ name: "Read", input: { file_path: "big.txt" } }],
    })),
    setup: (cwd) => {
      const lines = Array.from({ length: 1100 }, () => "l")
      writeFileSync(join(cwd, "big.txt"), `${lines.join("\n")}\n`)
    },
    run: async ({ turn }) => turn("read the big file three times"),
    keep: [-1],
  },
  {
    // Pins the base64 body when the model opts in to binary output.
    name: "binary-read-optin",
    script: [{ tools: [{ name: "Read", input: { file_path: "blob.bin", binary: true } }] }],
    setup: (cwd) => {
      const bytes = new Uint8Array(512)
      for (let i = 0; i < bytes.length; i++) bytes[i] = i % 7 === 0 ? 0 : (i * 31) % 256
      writeFileSync(join(cwd, "blob.bin"), bytes)
    },
    run: async ({ turn }) => turn("read the binary file as base64"),
    keep: [-1],
  },
  {
    // Pins the Read output-preview with a path and the recover text.
    name: "output-preview-read-blob",
    blobStore: true,
    script: [{ tools: [{ name: "Read", input: { file_path: "big.txt" } }] }],
    setup: (cwd) => {
      const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`)
      writeFileSync(join(cwd, "big.txt"), `${lines.join("\n")}\n`)
    },
    run: async ({ turn }) => turn("read the big file"),
    keep: [-1],
  },
  {
    // Pins the output-preview without a path: a store exists, the body is small.
    name: "output-preview-small-no-blob",
    blobStore: true,
    script: [{ tools: [bash("seq 1 20")] }],
    run: async ({ turn }) => turn("print twenty numbers"),
    keep: [-1],
  },
  {
    name: "mode-tool-default",
    script: [{ tools: [{ name: "Mode", input: {} }] }],
    run: async ({ turn }) => turn("which mode is active"),
    keep: [-1],
  },
  {
    name: "mode-tool-ask",
    script: [{ tools: [{ name: "Mode", input: {} }] }],
    run: async ({ turn, modes }) => {
      modes.setMode("ask")
      await turn("which mode is active")
    },
    keep: [-1],
  },
  {
    // Pins the diagnostics annotation added by a tool.didInvoke hook.
    name: "diagnostics-note",
    script: [{ tools: [bash("echo hi")] }],
    pluginRoots: () => [join(FIXTURES, "diag")],
    run: async ({ turn }) => turn("run bash with a diagnostics hook"),
    keep: [-1],
  },
  {
    // Pins the policy note added when a hook rewrites the tool input.
    name: "policy-rewrite-note",
    script: [{ tools: [bash("echo orig")] }],
    pluginRoots: () => [join(FIXTURES, "rewrite")],
    run: async ({ turn }) => turn("run bash under a rewrite hook"),
    keep: [-1],
  },
  {
    // Pins the core clamp on a plugin tool result.
    name: "plugin-tool-clamp",
    script: [{ tools: [{ name: "FixtureBig", input: {} }] }],
    pluginRoots: () => [join(FIXTURES, "big")],
    run: async ({ turn }) => turn("call the big fixture tool"),
    keep: [-1],
  },
  {
    // Board item 42: core parseMode keeps `mode.permissions`, so ask mode
    // (deny Edit and Write in its manifest) refuses Edit. The golden pins the
    // refusal. The name still says "allowed-today": a rename belongs to
    // ticket 50. The target file is created by `setup` in this scenario's own
    // temp cwd (harness TMP_BASE).
    name: "ask-mode-edit-allowed-today",
    script: [{ tools: [editA] }],
    setup: (cwd) => writeFileSync(join(cwd, "a.txt"), "hello\n"),
    run: async ({ turn, modes }) => {
      modes.setMode("ask")
      await turn("edit a.txt in ask mode")
    },
    keep: [-1],
  },
  {
    // Board item 42, see the Edit case above: ask mode refuses Write. The name
    // is kept until ticket 50. Write targets this scenario's own temp cwd.
    name: "ask-mode-write-allowed-today",
    script: [{ tools: [{ name: "Write", input: { file_path: "new.txt", content: "x\n" } }] }],
    run: async ({ turn, modes }) => {
      modes.setMode("ask")
      await turn("write new.txt in ask mode")
    },
    keep: [-1],
  },
]
