/**
 * Astra Task IDs (SPEC phase 4.2): the OpenAI Responses tool keeps `pattern`
 * on the Task ID fields, and no `x-ma-` schema key reaches the wire.
 *
 * Core strips `x-ma-repair` before a provider sees the schema (PLAN U2). The
 * second test is a defense in depth: an `x-ma-` key that gets through must not
 * make the tool non-strict or go out on the wire.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "bun:test"

import { buildOpenAIResponsesBody } from "./request-body.ts"
import { strictToolSchemas, toStrictParameters } from "./strict-tools.ts"

/** The board shows ordinal IDs. Legacy hashes are internal aliases only. */
const PATTERN = "^#?[1-9][0-9]*[a-z]?$"

const ID = { type: ["string", "integer"], pattern: PATTERN, "x-ma-repair": "identifier" }

const TASK_LIKE = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["start", "done", "remove"] },
    id: ID,
    parent: ID,
    after: ID,
  },
  required: ["action"],
  additionalProperties: false,
}

const model = {
  id: "gpt-test",
  surfaceId: "openai-responses",
  capabilities: { structuredOutputs: true, effort: { levels: [] }, modalities: { input: {} } },
} as never

function toolOf(inputSchema: unknown): Record<string, unknown> {
  const body = buildOpenAIResponsesBody(
    {
      modelId: "gpt-test",
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: [{ name: "Task", description: "d", inputSchema }],
    } as never,
    model,
  )
  return body.tools?.[0] as Record<string, unknown>
}

/** Remove each `x-ma-` key at each depth (what core does before send). */
function stripXma(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripXma)
  if (!v || typeof v !== "object") return v
  return Object.fromEntries(
    Object.entries(v).flatMap(([k, x]) => (k.startsWith("x-ma-") ? [] : [[k, stripXma(x)]])),
  )
}

describe("strict Task tool (astra)", () => {
  it("control: a stripped schema goes strict and keeps pattern on id, parent, after", () => {
    const tool = toolOf(stripXma(TASK_LIKE))
    expect(tool.strict).toBe(true)
    const props = (tool.parameters as { properties: Record<string, { pattern?: string }> })
      .properties
    for (const f of ["id", "parent", "after"]) expect(props[f]?.pattern).toBe(PATTERN)
  })

  it("a schema that still holds x-ma-repair goes strict, keeps pattern, sends no x-ma- key", () => {
    const tool = toolOf(TASK_LIKE)
    expect(JSON.stringify(tool)).not.toContain("x-ma-")
    expect(tool.strict).toBe(true)
    const props = (tool.parameters as { properties: Record<string, { pattern?: string }> })
      .properties
    expect(props.id?.pattern).toBe(PATTERN)
  })

  it("an unknown keyword that is not x-ma- still keeps the tool non-strict", () => {
    const schema = {
      ...TASK_LIKE,
      properties: { ...TASK_LIKE.properties, id: { ...ID, "x-other": "value" } },
    }
    const tool = toolOf(schema)
    expect(tool.strict).not.toBe(true)
  })

  it("the real Task manifest marks id, parent, after with pattern and x-ma-repair", () => {
    const raw = JSON.parse(
      readFileSync(join(import.meta.dir, "../../ma-tasks-plugin/manifest.json"), "utf-8"),
    ) as {
      headless: {
        tools: { trigger: { tool?: { name?: string; input_schema?: Record<string, unknown> } } }[]
      }
    }
    const schema = raw.headless.tools.find((t) => t.trigger.tool?.name === "Task")?.trigger.tool
      ?.input_schema as { properties: Record<string, Record<string, unknown>> }
    for (const f of ["id", "parent", "after"]) {
      expect(typeof schema.properties[f]?.pattern).toBe("string")
      expect(schema.properties[f]?.["x-ma-repair"]).toBe("identifier")
    }
    const tool = toolOf(stripXma(schema))
    expect(tool.strict).toBe(true)
    const props = (tool.parameters as { properties: Record<string, { pattern?: string }> })
      .properties
    for (const field of ["id", "parent", "after"]) {
      expect(props[field]?.pattern).toBe(PATTERN)
    }
  })

  it("the real Task manifest schema, x-ma- keys and all, converts to strict", () => {
    const schema = realTaskSchema()
    const strict = toStrictParameters(schema)
    expect(strict).toBeDefined()
    expect(JSON.stringify(strict)).not.toContain("x-ma-")
    expect(strictToolSchemas([{ name: "Task", inputSchema: schema }]).get("Task")).toBe(schema)
    const tool = toolOf(schema)
    expect(tool.strict).toBe(true)
    expect(JSON.stringify(tool)).not.toContain("x-ma-")
  })

  it("the strict Task schema has the 12 keys in order, with id last", () => {
    const keys = [
      "action",
      "title",
      "tasks",
      "titles",
      "parent",
      "after",
      "status",
      "reason",
      "order",
      "format",
      "force",
      "id",
    ]
    const strict = toStrictParameters(realTaskSchema()) as {
      properties: Record<string, { type: unknown }>
      required: string[]
    }
    expect(Object.keys(strict.properties)).toEqual(keys)
    expect(strict.required).toEqual(keys)
    expect(strict.properties.action?.type).toBe("string")
    expect(strict.properties.id?.type).toEqual(["string", "integer", "null"])
  })
})

/** The `input_schema` of the Task tool in the real manifest, unchanged. */
function realTaskSchema(): Record<string, unknown> {
  const raw = JSON.parse(
    readFileSync(join(import.meta.dir, "../../ma-tasks-plugin/manifest.json"), "utf-8"),
  ) as {
    headless: {
      tools: { trigger: { tool?: { name?: string; input_schema?: Record<string, unknown> } } }[]
    }
  }
  const schema = raw.headless.tools.find((t) => t.trigger.tool?.name === "Task")?.trigger.tool
    ?.input_schema
  if (schema === undefined) throw new Error("Task tool not found in manifest")
  return schema
}
