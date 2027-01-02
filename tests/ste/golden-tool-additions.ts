/**
 * Intended new tools for the golden leaf diff of `ste-golden-shape.test.ts`.
 * The list is temporary: remove each entry when main has the new goldens, as
 * for `SCHEMA_ADDITIONS` and `golden-removals.ts`.
 *
 * @module tests/ste/golden-tool-additions
 */

/**
 * One intended new TOOL: a whole tool entry that the goldens gain. It is not
 * prose, and `SCHEMA_ADDITIONS` (`ste-golden-shape.test.ts`) allows only one key of one property, so
 * neither can allow it. Each entry names the tool and gives the reason.
 *
 * The same rules as `SCHEMA_ADDITIONS` apply. The list is temporary.
 * Remove an entry when main has the new goldens: the guard compares with the
 * merge base, so after the change lands the entry matches nothing. Do not add
 * a check that fails on a stale entry: on the push run to main the merge base
 * is HEAD, and that check would turn main red.
 */
export interface ToolAddition {
  /** Tool name (`tools[i].name`). */
  name: string
  /** Why the tool is new. */
  reason: string
  /** The date of the change (`YYYY-MM-DD`). */
  date: string
}

/**
 * Intended new tools. Keep it narrow: each entry needs a reason. Remove each
 * entry in a follow-up after its change is on main.
 *
 * Empty today. The `SessionTitle` tool (`ma-title-plugin`, plugins 564fbbe)
 * used it until it landed on main. The merge base now has its goldens. Add an
 * entry here for the next intended new tool. The unit tests of
 * {@link withoutAddedTools} are in `golden-tool-additions.test.ts`.
 */
export const TOOL_ADDITIONS: readonly ToolAddition[] = []

/**
 * Intended removed tools: a whole tool entry that a golden loses on purpose.
 * The same rules as {@link TOOL_ADDITIONS} apply. Each entry names the tool,
 * the golden that loses it, and the reason. The list is temporary: remove the
 * entries when main has the new goldens.
 */
export interface ToolRemoval {
  /** Tool name (`tools[i].name`). */
  name: string
  /** The golden file that loses the tool (`<name>.json`). */
  golden: string
  /** Why the tool is gone. */
  reason: string
  /** The date of the change (`YYYY-MM-DD`). */
  date: string
}

const LEAD_ONLY_REASON =
  "sub-agents: lead-only tools are hidden in a worker (available gate), to cut worker tool tokens"

/** Intended removed tools. Remove each entry after its change is on main. */
export const TOOL_REMOVALS: readonly ToolRemoval[] = [
  "SubAgentsSpawnAgent",
  "SubAgentsListAgents",
  "SubAgentsAgentStatus",
  "SubAgentsAgentResult",
  "SubAgentsAgentOutput",
  "SubAgentsStopAgent",
].map((name) => ({
  name,
  golden: "subagent-budget-warn.json",
  reason: LEAD_ONLY_REASON,
  date: "2026-11-27",
}))

/**
 * A copy of `before` with no removed listed tool: in each `tools` array of
 * `before`, remove each tool that a {@link TOOL_REMOVALS} entry lists for
 * `golden` and that the `tools` array at the same path of `after` does not
 * have. All other tools stay, in the same order.
 *
 * @param golden - Golden file name.
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @param removals - The allowlist (a test passes its own).
 * @returns `before`, or a copy of it with the removed listed tools gone.
 */
export function withoutRemovedTools(
  golden: string,
  before: unknown,
  after: unknown,
  removals: readonly ToolRemoval[] = TOOL_REMOVALS,
): unknown {
  const listed = new Set(removals.filter((r) => r.golden === golden).map((r) => r.name))
  if (listed.size === 0) return before
  const walk = (b: unknown, a: unknown, key: string | undefined): unknown => {
    if (Array.isArray(b)) {
      const aArr = Array.isArray(a) ? a : []
      let items = b
      if (key === "tools") {
        const kept = toolNames(a)
        items = b.filter((t) => {
          const name = (t as { name?: unknown } | null)?.name
          return !(typeof name === "string" && listed.has(name) && !kept.has(name))
        })
      }
      return items.map((x, i) => walk(x, aArr[i], undefined))
    }
    if (b === null || typeof b !== "object") return b
    const aObj = a !== null && typeof a === "object" ? (a as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(b)) out[k] = walk(v, aObj[k], k)
    return out
  }
  return walk(before, after, undefined)
}

/**
 * Both goldens with the listed tool changes removed: the merge-base golden
 * loses each listed removed tool ({@link withoutRemovedTools}), and the current
 * golden loses each listed added tool and each listed schema change
 * ({@link withoutIntended}).
 *
 * @param golden - Golden file name.
 * @param before - The merge-base golden.
 * @param current - The current golden.
 * @param additions - The added-tool allowlist (a test passes its own).
 * @returns `[before, after]`, ready for the leaf diff.
 */
export function toolChangePair(
  golden: string,
  before: unknown,
  current: unknown,
  additions: readonly ToolAddition[] = TOOL_ADDITIONS,
): readonly [unknown, unknown] {
  const after = withoutIntended(before, current, additions)
  return [withoutRemovedTools(golden, before, after), after]
}

/** The names of the tools of a `tools` array. */
function toolNames(tools: unknown): Set<unknown> {
  if (!Array.isArray(tools)) return new Set()
  return new Set(tools.map((t) => (t as { name?: unknown } | null)?.name))
}

/**
 * A copy of `after` with no added listed tool: in each `tools` array, remove
 * each tool whose name a {@link TOOL_ADDITIONS} entry lists and that the
 * `tools` array at the same path of `before` does not have. All other tools
 * stay, in the same order, so a change to another tool, a new order or a new
 * length is still a difference.
 *
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @param additions - The allowlist (a test passes its own).
 * @returns `after`, or a copy of it with the added listed tools removed.
 */
export function withoutAddedTools(
  before: unknown,
  after: unknown,
  additions: readonly ToolAddition[] = TOOL_ADDITIONS,
): unknown {
  if (additions.length === 0) return after
  const listed = new Set(additions.map((a) => a.name))
  const walk = (b: unknown, a: unknown, key: string | undefined): unknown => {
    if (Array.isArray(a)) {
      const bArr = Array.isArray(b) ? b : []
      let items = a
      if (key === "tools") {
        const had = toolNames(b)
        items = a.filter((t) => {
          const name = (t as { name?: unknown } | null)?.name
          return !(typeof name === "string" && listed.has(name) && !had.has(name))
        })
      }
      return items.map((x, i) => walk(bArr[i], x, undefined))
    }
    if (a === null || typeof a !== "object") return a
    const bObj = b !== null && typeof b === "object" ? (b as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(a)) out[k] = walk(bObj[k], v, k)
    return out
  }
  return walk(before, after, undefined)
}

/**
 * One intended change to the `input_schema` of a tool that the merge-base
 * golden already has: new properties, and enum values that change. It is not
 * prose, and `SCHEMA_ADDITIONS` allows only one new key of one existing
 * property, so neither can allow it. The same rules as {@link ToolAddition}
 * apply. The list is temporary.
 */
export interface ToolSchemaChange {
  /** Tool name (`tools[i].name`). */
  tool: string
  /**
   * Properties that the tool gains, each with its exact expected schema. A
   * property goes only when the merge base does not have it AND its schema is
   * the same JSON value as `schema` (key order does not count, because the
   * goldens sort their keys). A different type, a new
   * `enum` or a changed description stays as a difference (review R2).
   */
  addedProperties: ReadonlyArray<{ name: string; schema: unknown }>
  /**
   * Properties that the tool loses, each with its exact merge-base schema. A
   * property comes back only when the merge base has it with this schema and
   * the new tool does not have it. A different change stays as a difference.
   */
  removedProperties?: ReadonlyArray<{ name: string; schema: unknown }>
  /** Pattern changes must match both the merge base and the new schema exactly. */
  patterns?: ReadonlyArray<{ property: string; from: string; to: string }>
  /** Enum changes: the property, its merge-base enum and its new enum. */
  enums: ReadonlyArray<{ property: string; from: readonly unknown[]; to: readonly unknown[] }>
  /** Why the schema changed. */
  reason: string
  /** The date of the change (`YYYY-MM-DD`). */
  date: string
}

/**
 * Intended tool schema changes. Keep it narrow: each entry needs a reason.
 * Remove each entry in a follow-up after its change is on main.
 */
export const TOOL_SCHEMA_CHANGES: readonly ToolSchemaChange[] = [
  {
    tool: "IntercomInbox",
    addedProperties: [
      { name: "id", schema: { type: "string", description: "One message id or position." } },
      {
        name: "part",
        schema: {
          type: "integer",
          minimum: 1,
          description: "With `id`, the part number (default 1).",
        },
      },
      {
        name: "after",
        schema: {
          type: "string",
          description: "Next page after this id or position. Use without `id`.",
        },
      },
    ],
    enums: [],
    reason:
      "Read messages omitted from a bounded Intercom attachment and page through long bodies.",
    date: "2027-01-01",
  },
  {
    tool: "Task",
    addedProperties: [],
    removedProperties: [
      {
        name: "items",
        schema: {
          type: "array",
          description: "An alias of `tasks`. Use `tasks`.",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "A top-level task title." },
              children: {
                type: "array",
                items: { type: "string" },
                description: "Optional. The subtask titles, as strings, at depth 2.",
              },
            },
            required: ["title"],
            additionalProperties: false,
          },
        },
      },
      {
        name: "filter",
        schema: {
          type: "string",
          enum: ["all", "active", "done", "canceled"],
          description:
            "For `list`: the status of the tasks to show. The tool ignores it at this time.",
        },
      },
      {
        name: "query",
        schema: {
          type: "string",
          description:
            "For `list`: the text to find in the titles. The tool ignores it at this time.",
        },
      },
      {
        name: "parallel",
        schema: {
          type: "boolean",
          description: "For `start`. The tool ignores it, and does not change other `doing` tasks.",
        },
      },
    ],
    enums: [],
    patterns: ["id", "parent", "after"].map((property) => ({
      property,
      from: "^#?([0-9a-f]{6}|[1-9][0-9]*)[a-z]?$",
      to: "^#?[1-9][0-9]*[a-z]?$",
    })),
    reason:
      "Show only ordinal board IDs. Keep legacy hash aliases in the task store. Remove the alias `items` and the ignored `filter`, `query` and `parallel` from the model schema: the handler still accepts them.",
    date: "2026-12-27",
  },
  {
    tool: "SubAgentsMailbox",
    addedProperties: [],
    enums: [{ property: "action", from: ["post", "read"], to: ["post", "read", "peers"] }],
    reason: "Workers can find a peer ID without sending a message.",
    date: "2026-12-27",
  },
  {
    tool: "Computer",
    addedProperties: [
      {
        name: "sequence",
        schema: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: true,
          },
          description:
            "For `batch`: 1 to 20 operations. Only `el`, `windowId`, `pid`, `x`, `y`, `toX` and `toY` can use a previous result, as the full value. Examples: `$prev.el`, or `$0.matches[0].center[0]` for `x`. `yielded_to_human` always stops the sequence.",
        },
      },
      {
        name: "stopOnError",
        schema: {
          type: "boolean",
          description: "For `batch`: stop after the first error (default `true`).",
        },
      },
      {
        name: "for",
        schema: {
          type: "string",
          enum: ["element", "gone", "title", "focused"],
          description:
            "For `wait`: the condition. Use `find` filters. For `title`, use `windowId`, not `el`.",
        },
      },
      {
        name: "timeoutMs",
        schema: {
          type: "number",
          description:
            "The time limit in milliseconds. For `wait`: 50 to 30000 (default 5000). Less than 30000 can stop after 5 s with no change. For `open`: 1000 to 20000 (default 10000).",
        },
      },
      {
        name: "pollMs",
        schema: {
          type: "number",
          description: "For `wait`: milliseconds between checks, 50 to 1000 (default 150).",
        },
      },
      {
        name: "url",
        schema: {
          type: "string",
          description:
            'For `open`: an `http` or `https` page. Use `wait` for the page title: `page:"new"` shows only a UI change, and `page:"not_confirmed"` can be the previous page. Example, with the `scroll` step 3 times: `{"action":"open","url":"https://a.com"},{"action":"wait","for":"title","title":"News","pid":"$0.pid","windowId":"$0.windowId"},{"action":"mouse","op":"scroll","dy":-20,"windowId":"$0.windowId","x":"$0.center[0]","y":"$0.center[1]"},{"action":"snapshot","format":"text","windowId":"$0.windowId"}`',
        },
      },
      {
        name: "includeMenuBar",
        schema: {
          type: "boolean",
          description: "For `snapshot`: also read the `AXMenuBar`.",
        },
      },
      {
        name: "boxes",
        schema: {
          type: "boolean",
          description: "For `snapshot`: add `box=x,y,w,h` to each `interactive` line.",
        },
      },
      {
        name: "strokes",
        schema: {
          type: "array",
          items: { type: "array", items: { type: "number" } },
          description:
            "For `path`: 1 to 300 lines. Each line is a flat `[x,y,x,y]` sequence of 2 points or more. `windowId` or `pid` is necessary. After an error, `completed` gives the number of full lines: continue from there.",
        },
      },
      {
        name: "box",
        schema: {
          type: "array",
          items: { type: "number" },
          description: "For `path` with `view`: the canvas area `[x,y,w,h]` in points.",
        },
      },
      {
        name: "view",
        schema: {
          type: "array",
          items: { type: "number" },
          description:
            "For `path`: the `[width,height]` of the area for your coordinates, for example `[1000,700]`. The tool puts this area in the middle of `box` and keeps its shape. With no `view`, give screen points and no `box`.",
        },
      },
      {
        name: "curve",
        schema: {
          type: "boolean",
          description: "For `path`: `true` makes smooth lines through the points.",
        },
      },
    ],
    enums: [
      {
        property: "op",
        from: [
          "move",
          "click",
          "doubleclick",
          "rightclick",
          "middleclick",
          "down",
          "up",
          "drag",
          "scroll",
        ],
        to: [
          "move",
          "click",
          "doubleclick",
          "rightclick",
          "middleclick",
          "down",
          "up",
          "drag",
          "path",
          "scroll",
        ],
      },
      {
        property: "format",
        from: ["path", "base64"],
        to: ["interactive", "text", "json", "path", "base64"],
      },
      {
        property: "action",
        from: [
          "ping",
          "perms",
          "apps",
          "activate",
          "windows",
          "snapshot",
          "find",
          "elementAtPoint",
          "focused",
          "describe",
          "getValue",
          "setValue",
          "perform",
          "mouse",
          "type",
          "key",
          "keypress",
          "screenshot",
          "targets",
        ],
        to: [
          "ping",
          "perms",
          "apps",
          "activate",
          "windows",
          "snapshot",
          "find",
          "elementAtPoint",
          "focused",
          "describe",
          "getValue",
          "setValue",
          "perform",
          "mouse",
          "type",
          "key",
          "screenshot",
          "targets",
          "wait",
          "batch",
        ],
      },
      {
        property: "action",
        from: [
          "ping",
          "perms",
          "apps",
          "activate",
          "windows",
          "snapshot",
          "find",
          "elementAtPoint",
          "focused",
          "describe",
          "getValue",
          "setValue",
          "perform",
          "mouse",
          "type",
          "key",
          "screenshot",
          "targets",
          "wait",
          "batch",
        ],
        to: [
          "ping",
          "perms",
          "apps",
          "activate",
          "open",
          "windows",
          "snapshot",
          "find",
          "elementAtPoint",
          "focused",
          "describe",
          "getValue",
          "setValue",
          "perform",
          "mouse",
          "type",
          "key",
          "screenshot",
          "targets",
          "wait",
          "batch",
        ],
      },
    ],
    reason:
      "ma-computer-use P0-3: add the `wait` and `batch` actions and their params. Wave 1A: add the compact `snapshot` formats, `includeMenuBar` and `boxes`. 2026-12-24: add the `open` action with `url`, and the `path` operation of `mouse` with `strokes`, `box`, `view` and `curve`",
    date: "2026-12-23",
  },
]

/** The same JSON value. */
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** A copy of a JSON value with the keys of each object in sorted order. */
const sortKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v === null || typeof v !== "object") return v
  const o = v as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, sortKeys(o[k])]),
  )
}

/** The same JSON value, with any key order (the goldens sort their keys). */
const sameSchema = (a: unknown, b: unknown): boolean =>
  a !== undefined && same(sortKeys(a), sortKeys(b))

/**
 * Undo one listed schema change on a copy of one tool. A new property goes
 * only when the merge-base tool does not have it and its schema is the listed
 * schema (JSON equal). An enum goes back only when the merge-base enum is
 * `from` and the new enum is `to`. A removed property comes back only when the
 * merge-base tool has it with the listed schema and the new tool does not.
 */
function undoSchemaChange(before: unknown, after: unknown, change: ToolSchemaChange): unknown {
  const propsOf = (t: unknown): Record<string, unknown> | undefined =>
    (t as { input_schema?: { properties?: Record<string, unknown> } } | null)?.input_schema
      ?.properties
  const propsBefore = propsOf(before)
  const propsAfter = propsOf(after)
  if (!propsBefore || !propsAfter) return after
  const props: Record<string, unknown> = { ...propsAfter }
  for (const { name, schema } of change.addedProperties) {
    if (!Object.hasOwn(propsBefore, name) && sameSchema(props[name], schema)) delete props[name]
  }
  for (const { property, from, to } of change.patterns ?? []) {
    const b = propsBefore[property] as { pattern?: unknown } | undefined
    const a = props[property] as { pattern?: unknown } | undefined
    if (b?.pattern === from && a?.pattern === to) props[property] = { ...a, pattern: from }
  }
  for (const { property, from, to } of change.enums) {
    const b = propsBefore[property] as { enum?: unknown } | undefined
    const a = props[property] as { enum?: unknown } | undefined
    if (b && a && same(b.enum, from) && same(a.enum, to)) props[property] = { ...a, enum: b.enum }
  }
  for (const { name, schema } of change.removedProperties ?? []) {
    if (!Object.hasOwn(props, name) && sameSchema(propsBefore[name], schema))
      props[name] = propsBefore[name]
  }
  // The goldens sort their keys, and the contract check reads them in order.
  const ordered = change.removedProperties
    ? Object.fromEntries(
        Object.keys(props)
          .sort()
          .map((k) => [k, props[k]]),
      )
    : props
  const tool = after as { input_schema: Record<string, unknown> }
  return { ...tool, input_schema: { ...tool.input_schema, properties: ordered } }
}

/**
 * A copy of `after` with each listed schema change undone ({@link
 * TOOL_SCHEMA_CHANGES}). Each `tools` array is matched by tool name with the
 * `tools` array at the same path of `before`. A tool that `before` does not
 * have, and every other difference, stays.
 *
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @param changes - The allowlist (a test passes its own).
 * @returns `after`, or a copy of it with the listed changes undone.
 */
export function withoutSchemaChanges(
  before: unknown,
  after: unknown,
  changes: readonly ToolSchemaChange[] = TOOL_SCHEMA_CHANGES,
): unknown {
  if (changes.length === 0) return after
  const walk = (b: unknown, a: unknown, key: string | undefined): unknown => {
    if (Array.isArray(a)) {
      const bArr = Array.isArray(b) ? b : []
      if (key === "tools") {
        return a.map((t) => {
          const name = (t as { name?: unknown } | null)?.name
          const change = changes.find((c) => c.tool === name)
          const old = bArr.find((x) => (x as { name?: unknown } | null)?.name === name)
          return change && old ? undoSchemaChange(old, t, change) : t
        })
      }
      return a.map((x, i) => walk(bArr[i], x, undefined))
    }
    if (a === null || typeof a !== "object") return a
    const bObj = b !== null && typeof b === "object" ? (b as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(a)) out[k] = walk(bObj[k], v, k)
    return out
  }
  return walk(before, after, undefined)
}

/**
 * A copy of `after` with each listed new tool removed ({@link withoutAddedTools})
 * and each listed tool schema change undone ({@link withoutSchemaChanges}).
 *
 * @param before - The merge-base golden.
 * @param after - The current golden.
 * @param additions - The new-tool allowlist (a test passes its own).
 * @returns `after`, or a copy of it with the intended changes undone.
 */
export function withoutIntended(
  before: unknown,
  after: unknown,
  additions: readonly ToolAddition[] = TOOL_ADDITIONS,
): unknown {
  return withoutSchemaChanges(before, withoutAddedTools(before, after, additions))
}
