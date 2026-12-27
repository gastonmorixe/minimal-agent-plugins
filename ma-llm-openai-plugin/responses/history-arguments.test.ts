import { expect, it } from "bun:test"

import type { CanonicalToolDefinition } from "@minimal-agent/core/plugin-api/llm/canonical-tools"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"

import type { CanonicalRequest } from "../lib/canonical-request.ts"
import type { ModelEntry } from "../lib/host-types.ts"

import { buildOpenAIResponsesCompactBody } from "./compact.ts"
import { buildOpenAIResponsesBody } from "./request-body.ts"
import { dropOptionalNulls } from "./strict-tools.ts"

const model = { id: "m", capabilities: defaultCapabilities() } as ModelEntry
const tool: CanonicalToolDefinition = {
  name: "TestBoard",
  description: "Record progress",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["done", "add"] },
      id: { type: ["string", "integer"] },
      tasks: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: { type: "string" },
            children: { type: "array", items: { type: "string" } },
          },
        },
      },
      quiet: { type: "boolean" },
    },
  },
}

function request(input: unknown, providerMessageId = "resp_test"): CanonicalRequest {
  return {
    modelId: "m",
    messages: [
      {
        role: "assistant",
        providerMessageId,
        content: [{ type: "tool_use", name: tool.name, id: "call_demo", input }],
      },
    ],
    tools: [tool],
  }
}

function args(req: CanonicalRequest): string {
  const item = buildOpenAIResponsesBody(req, model).input[0]
  if (typeof item !== "object" || item.type !== "function_call") throw new Error("missing call")
  return item.arguments
}

it("replays the strict shape in schema order, without changing execution input", () => {
  const input = { quiet: false, id: "1a", action: "done" }
  const req = request(input)
  const before = structuredClone(req)
  const json = args(req)
  expect(json).toBe('{"action":"done","id":"1a","tasks":null,"quiet":false}')
  expect(args(req)).toBe(json)
  expect(req).toEqual(before)
  expect(dropOptionalNulls(JSON.parse(json), tool.inputSchema)).toEqual(input)
  expect(buildOpenAIResponsesCompactBody(req, model).input).toEqual(
    buildOpenAIResponsesBody(req, model).input,
  )
})

it("restores missing fields in array elements, not only the outer object", () => {
  const input = { action: "add", tasks: [{ title: "A" }, { title: "B", children: [] }] }
  const json = args(request(input))
  expect(JSON.parse(json)).toEqual({
    action: "add",
    id: null,
    tasks: [
      { title: "A", children: null },
      { title: "B", children: [] },
    ],
    quiet: null,
  })
  expect(dropOptionalNulls(JSON.parse(json), tool.inputSchema)).toEqual(input)
})

it("keeps legacy and foreign history, missing tools and non-strict calls unchanged", () => {
  const input = { action: "done", id: "1a" }
  const req = request(input)
  for (const other of [
    request(input, "msg_test"),
    request(input, ""),
    { ...req, tools: [] },
    { ...req, tools: [{ ...tool, strict: false }] },
    {
      ...req,
      tools: [
        { ...tool, strict: true, inputSchema: { ...tool.inputSchema, additionalProperties: true } },
      ],
    },
  ]) {
    expect(args(other)).toBe(JSON.stringify(input))
  }
  const encoded = '{ "action": "done" }'
  expect(args(request(encoded))).toBe(encoded)
})

it("does not change an entire historical call when its schema no longer fits", () => {
  for (const input of [
    { action: "old" },
    { id: 1 },
    { action: "done", id: true },
    { action: "done", removed: "old field" },
    { action: "add", tasks: [{ title: "A" }, { title: "B", other: 1 }] },
    { action: "add", tasks: [{}] },
    null,
    [1],
  ]) {
    expect(args(request(input))).toBe(JSON.stringify(input))
  }
})
