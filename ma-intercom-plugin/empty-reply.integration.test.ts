/**
 * Test inbox delivery across an empty reply and its continuation.
 *
 * @module empty-reply.integration.test
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { expect, it, spyOn } from "bun:test"

import { PromptContributorAdapter } from "@minimal-agent/core/host-kit/prompt-contributor-adapter"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { pluginSideband } from "../tests/support/sideband.ts"

import { InboxAttachment } from "./handlers/inbox_attachment.ts"
import { readCursor } from "./lib/cursors.ts"
import { buildEnvelope } from "./lib/envelope.ts"
import { appendEnvelope } from "./lib/inbox.ts"
import { cursorPath, inboxPath } from "./lib/paths.ts"

const body = "unique inbox payload"
const sid = "receiver"

async function setup(home: string, failContinuation: boolean) {
  const env = { MINIMAL_AGENT_HOME: home }
  const from = { sid: "sender", short: "sender", pid: 1, host: "h", cwd: home, model: "m" }
  appendEnvelope(
    inboxPath(sid, env),
    buildEnvelope({ from, to: sid, scope: sid, kind: "message", body }),
  )
  const inbox = new InboxAttachment(sid, env, await pluginSideband())
  const delivery = spyOn(inbox, "onDelivery")
  const contributor = await PromptContributorAdapter.create({ turnAttachments: [inbox] })
  const seen = () => readCursor(cursorPath(sid, env)).seen
  const requests: string[] = []
  const core = new AgentCore({
    auth: { type: "api-key", token: "test" },
    model: "test-model",
    systemPrompt: "",
    maxTokens: 4096,
    toolRegistry: { list: () => [] },
    toolExecutor: { execute: async () => ({ content: "ok", isError: false }) },
    eventSink: { emit: () => {} },
    promptContributors: [contributor],
    syntheticTextProviders: [
      { kinds: ["continue.reply_empty", "assistant.placeholder"], text: (kind) => kind },
    ],
    async *sendFn({ messages }) {
      requests.push(JSON.stringify(messages))
      if (requests.length <= (failContinuation ? 3 : 2)) {
        expect(seen()).toBe(0)
        expect(delivery).not.toHaveBeenCalled()
      }
      if (requests.length === 1) return { blocks: [], text: "", stopReason: "end_turn" }
      if (requests.length === 2 && failContinuation) throw new Error("continuation failed")
      yield "ok"
      return { blocks: [{ type: "text" as const, text: "ok" }], text: "ok", stopReason: "end_turn" }
    },
  })
  async function run(prompt: string) {
    const turn = core.run(prompt)
    let step = await turn.next()
    while (!step.done) step = await turn.next()
    return step.value.outcome
  }
  return { core, delivery, requests, run, seen }
}

for (const rollback of [false, true]) {
  const path = rollback ? "after rollback of a failed continuation" : "on continuation"
  it(`confirms retained inbox mail once ${path}`, async () => {
    const home = mkdtempSync(join(tmpdir(), "intercom-empty-"))
    try {
      const { core, delivery, requests, run, seen } = await setup(home, rollback)
      if (rollback) {
        await expect(run("start")).rejects.toThrow("continuation failed")
        expect(requests).toHaveLength(2)
        // Rollback removes the nudge but keeps the input before the placeholder.
        expect(core.rollbackPendingTurn()).toBe(true)
        expect(seen()).toBe(0)
        expect(delivery).not.toHaveBeenCalled()
      }
      expect(await run(rollback ? "retry" : "start")).toBe("completed")
      expect(requests).toHaveLength(rollback ? 3 : 2)
      expect(requests[1]).toContain("continue.reply_empty")
      if (rollback) expect(requests[2]).not.toContain("continue.reply_empty")
      expect(seen()).toBe(1)
      expect(delivery.mock.calls.map(([, outcome]) => outcome)).toEqual(["answered"])

      expect(await run("next")).toBe("completed")
      expect(requests).toHaveLength(rollback ? 4 : 3)
      // The original user message stays in history. No turn adds another copy.
      for (const request of requests) expect(request.split(body)).toHaveLength(2)
      expect(delivery).toHaveBeenCalledTimes(1)
      expect(seen()).toBe(1)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}
