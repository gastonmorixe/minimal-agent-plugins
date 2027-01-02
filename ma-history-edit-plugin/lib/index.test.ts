/** U-PLG-01: the list, and the facts of what a rewind takes away. */
import { describe, expect, test } from "bun:test"

import {
  at,
  call,
  generatedSession,
  longSession,
  type Raw,
  reply,
  result,
  shortSession,
  typed,
  user,
} from "./index.fixture.ts"
import { buildIndex, expectFor, fullText, isBackNow, stripFor, summaryFor } from "./index.ts"
import type { RemovedChatInfo, RewindExpect, SessionIndex } from "./rewind-types.ts"

const build = (...records: unknown[]): SessionIndex => buildIndex(records, [])

const removedChat = (id: string, more: Partial<RemovedChatInfo> = {}): RemovedChatInfo => ({
  removedChatId: id,
  by: "rewind",
  at: at("11:20"),
  prompts: 1,
  replies: 1,
  toolCalls: 0,
  firstTs: at("10:15"),
  lastTs: at("11:18"),
  firstNumber: 1,
  lastNumber: 1,
  backupSid: id,
  backupOfSid: "s",
  ...more,
})

describe("the sample session at 11:20", () => {
  const index = buildIndex(shortSession(), [])

  test("numbers, tool counts and +N, oldest first", () => {
    const prompts = index.entries.filter((entry) => entry.typed)
    expect(index.promptCount).toBe(9)
    expect(prompts.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(prompts.map((entry) => entry.tools)).toEqual([9, 4, 3, 5, 3, 28, 14, 12, 7])
    expect(prompts.map((entry) => entry.plus)).toEqual([0, 0, 0, 0, 1, 0, 1, 1, 0])
    expect(prompts[5]).toEqual({
      id: "p6",
      ts: at("10:15"),
      typed: true,
      origin: null,
      number: 6,
      text: "refactor src/auth/session.ts so the token refresh lives in one place.",
      tools: 28,
      plus: 0,
    })
    const others = index.entries.filter((entry) => !entry.typed)
    expect(others.map((entry) => entry.origin)).toEqual(["timer", "peer", "note"])
  })

  test("a rewind to prompt 6", () => {
    expect(stripFor(index, "p6")).toEqual({
      laterPrompts: 3,
      replies: 4,
      toolCalls: 61,
      notTyped: 2,
      firstLine:
        "I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.",
      lastLine: "Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.",
      files: [
        "src/auth/session.ts",
        "src/auth/refresh.ts",
        "src/auth/middleware.ts",
        "src/auth/login.ts",
        "src/auth/session.test.ts",
        "docs/atuh.md",
      ],
      bash: 4,
      agents: 1,
      jobs: 0,
      tasks: 1,
      timers: 0,
      peerMessages: 0,
      compactionInRange: false,
      contextIsEstimate: false,
      imagesLost: 0,
    })
  })

  test("the last prompt, an image prompt, and a record that nobody typed", () => {
    expect(stripFor(index, "p9")).toMatchObject({
      laterPrompts: 0,
      replies: 1,
      toolCalls: 7,
      firstLine: "I ran the suite: 44 tests pass. Then I looked for docs/atuh.md.",
    })
    expect(stripFor(index, "p3").imagesLost).toBe(1)
    // The target itself is not in "N not typed": the strip counts what comes after it.
    expect(stripFor(index, "n7-0")).toMatchObject({ laterPrompts: 2, replies: 2, notTyped: 1 })
  })

  test("the summary of a rewind to prompt 6", () => {
    expect(summaryFor(index, "p6")).toEqual({
      counts: {
        prompts: 4,
        replies: 4,
        toolCalls: 61,
        firstTs: at("10:15"),
        lastTs: at("11:12"),
        firstNumber: 6,
        lastNumber: 9,
      },
      firstText:
        "I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.",
      lastText: "Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.",
    })
    expect(summaryFor(index, "n7-0").counts).toMatchObject({
      prompts: 2,
      firstNumber: 8,
      lastNumber: 9,
    })
  })
})

describe("the sample session at 17:45", () => {
  const index = buildIndex(longSession(), [])

  test("30 typed prompts in 200 records, and a rewind over the compaction", () => {
    expect([index.promptCount, index.entries.length]).toEqual([30, 200])
    expect(stripFor(index, "p12")).toMatchObject({
      laterPrompts: 18,
      replies: 19,
      toolCalls: 388,
      notTyped: 160,
      compactionInRange: true,
      contextIsEstimate: true,
    })
    expect(stripFor(index, "p18").compactionInRange).toBe(false)
  })

  test("the compaction row is before the entry of prompt 18", () => {
    expect(index.compactions).toHaveLength(1)
    const [row] = index.compactions
    expect(row?.ts).toBe(at("14:20"))
    expect(index.entries[row?.beforeEntry ?? -1]?.id).toBe("p18")
  })
})

describe("files and work", () => {
  const edit = (id: string, path: string, name = "Edit"): Raw => call(id, name, { file_path: path })

  test("files: the order of the first good edit, each path one time, no failed edit", () => {
    const index = build(
      typed("a", "one"),
      edit("1", "/x/bad.ts"),
      result("1", true),
      edit("2", "/x/b.ts"),
      result("2"),
      edit("3", "/x/a.ts", "Write"),
      result("3"),
      typed("b", "two"),
      edit("4", "/x/b.ts"),
      result("4"),
      edit("5", "/x/a.ts"),
      result("5", true),
      call("6", "Read", { file_path: "/x/read.ts" }),
      result("6"),
    )
    expect(stripFor(index, "a").files).toEqual(["/x/b.ts", "/x/a.ts"])
    expect(stripFor(index, "b").files).toEqual(["/x/b.ts"])
    expect(stripFor(index, "a").toolCalls).toBe(6)
  })

  test("a failed result that comes after a later prompt still removes the file", () => {
    const index = build(
      typed("a", "one"),
      edit("1", "/x/a.ts"),
      typed("b", "two"),
      result("1", true),
    )
    expect(stripFor(index, "a").files).toEqual([])
  })

  test("work that started: failed calls do not count, a failed Bash command does", () => {
    const calls: [name: string, input: Raw, failed?: boolean][] = [
      ["SubAgentsSpawnAgent", {}],
      ["SubAgentsSpawnAgent", {}, true],
      ["BackgroundRun", {}],
      ["ScheduleCronCreate", {}],
      ["IntercomSend", {}],
      ["IntercomSend", {}],
      ["Task", { action: "add", title: "x" }],
      ["Task", { action: "add_many", tasks: [{ title: "x", children: ["y", "z"] }, "w"] }],
      ["Task", { action: "add_many", titles: ["x", "y"] }],
      ["Task", { action: "done", id: "1" }],
      ["Bash", {}],
      ["Bash", {}, true],
    ]
    const index = build(
      typed("a", "one"),
      ...calls.flatMap(([name, input, failed], i) => [
        call(`${i}`, name, input),
        result(`${i}`, failed),
      ]),
    )
    expect(stripFor(index, "a")).toMatchObject({
      agents: 1,
      jobs: 1,
      timers: 1,
      peerMessages: 2,
      tasks: 7,
      bash: 2,
      toolCalls: 12,
    })
  })
})

describe("replies", () => {
  test("an assistant record with no text is no reply", () => {
    const thinking = { kind: "assistant", ts: at("09:01"), content: [{ type: "thinking" }] }
    const index = build(
      typed("a", "one"),
      thinking,
      call("1", "Bash"),
      result("1"),
      reply("  \n"),
      reply("\n\nFirst line.\nmore\n"),
      reply("middle"),
      reply("x\n  Last line.  \n\n"),
    )
    expect(stripFor(index, "a")).toMatchObject({
      replies: 3,
      firstLine: "First line.",
      lastLine: "Last line.",
    })
  })

  test("no reply after the target: empty lines and no texts", () => {
    const index = build(typed("a", "one"), reply("old"), typed("b", "two"))
    expect(stripFor(index, "b")).toMatchObject({ replies: 0, firstLine: "", lastLine: "" })
    expect(summaryFor(index, "b")).not.toHaveProperty("firstText")
    expect(summaryFor(index, "b")).not.toHaveProperty("lastText")
  })

  test("the summary texts are 200 characters maximum and never end in half a character", () => {
    const index = build(typed("a", "one"), reply(`${"x".repeat(199)}\u{1F600}${"y".repeat(50)}`))
    const { firstText, lastText } = summaryFor(index, "a")
    expect(firstText).toBe("x".repeat(199))
    expect(lastText).toBe(firstText)
  })
})

describe("expectFor: rule 6 of spec 5.2", () => {
  /** The rule, written again here as core has it: 4 kinds count, from the target to the end. */
  function countTail(records: readonly Raw[], from: number): RewindExpect {
    const counted = records
      .slice(from)
      .filter((r) => ["user", "assistant", "tool_result", "compact"].includes(String(r.kind)))
    return { tailRecords: counted.length, lastTs: (counted.at(-1)?.ts as string) ?? null }
  }

  test("only user, assistant, tool_result and compact count, with the target", () => {
    const records: Raw[] = [
      { kind: "meta", ts: "m" },
      typed("a", "one"),
      reply("r"),
      typed("b", "two", { ts: "1" }),
      call("1", "Bash"),
      result("1"),
      { kind: "compact", ts: "2", replacementMessages: [] },
      reply("r", { ts: "3" }),
      ...[
        "note",
        "target_switch",
        "round_checkpoint",
        "control_action",
        "thinking_policy",
        "user_rollback",
        "rewind",
        "history_edit",
        "history_restore",
        "attach",
        "detach",
        "a_later_kind",
      ].map((kind) => ({ kind, ts: "9" })),
    ]
    const index = buildIndex(records, [])
    expect(expectFor(index, "b")).toEqual({ tailRecords: 5, lastTs: "3" })
    expect(expectFor(index, "a")).toEqual({ tailRecords: 7, lastTs: "3" })
  })

  test("the same as the rule for each entry of the long session", () => {
    const records = longSession()
    const index = buildIndex(records, [])
    for (const { id } of index.entries) {
      const from = records.findIndex((record) => record.id === id)
      expect(expectFor(index, id)).toEqual(countTail(records, from))
    }
  })
})

describe("the context percent", () => {
  const usage = (input: number): Raw => ({
    usage: {
      input_tokens: input,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 50,
      output_tokens: 50,
    },
  })
  const records = [
    typed("a", "one"),
    reply("r", usage(200)),
    typed("b", "two"),
    reply("r", usage(600)),
  ]
  const strip = (contextWindow?: number) =>
    stripFor(buildIndex(records, [], { contextWindow }), "b")

  test("a good window: before is the last reply, after is the last reply before the target", () => {
    expect(strip(1000)).toMatchObject({ contextBefore: 75, contextAfter: 35 })
  })

  test("no window, or a bad one: no percent", () => {
    for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(strip(bad)).not.toHaveProperty("contextBefore")
      expect(strip(bad)).not.toHaveProperty("contextAfter")
    }
  })

  test("the first prompt has no value after the rewind", () => {
    const first = stripFor(buildIndex(records, [], { contextWindow: 1000 }), "a")
    expect(first.contextBefore).toBe(75)
    expect(first).not.toHaveProperty("contextAfter")
  })

  test("a compaction makes the old value wrong until the next reply", () => {
    const compact = { kind: "compact", ts: "2", replacementMessages: [] }
    const index = buildIndex([...records, compact, typed("c", "three")], [], {
      contextWindow: 1000,
    })
    expect(stripFor(index, "c")).not.toHaveProperty("contextAfter")
    const over = stripFor(index, "b")
    expect(over).toMatchObject({ contextAfter: 35, contextIsEstimate: true })
    expect(over).not.toHaveProperty("contextBefore")
  })
})

describe("what an undo takes away", () => {
  const before = [typed("a", "one"), reply("r1")]
  const edit = { kind: "history_edit", ts: "e", backupSid: "s-backup-01" }

  test("the newest removed chat: the records after the rewind", () => {
    const records = [...before, edit, typed("b", "try"), call("1", "Bash"), result("1"), reply("t")]
    const index = buildIndex(records, [removedChat("s-backup-01", { firstNumber: 2 })])
    expect(stripFor(index, "s-backup-01")).toMatchObject({
      laterPrompts: 1,
      replies: 1,
      toolCalls: 1,
      firstLine: "t",
    })
    expect(expectFor(index, "s-backup-01")).toEqual({ tailRecords: 4, lastTs: at("09:01") })
    expect(summaryFor(index, "s-backup-01").counts).toMatchObject({
      prompts: 1,
      firstNumber: 2,
      lastNumber: 2,
    })
  })

  test("after an undo: the prompts from the first number of the saved try", () => {
    const restore = { kind: "history_restore", ts: "e", savedAs: "s-backup-02" }
    const records = [...before, typed("b", "two"), reply("r2"), restore]
    const index = buildIndex(records, [
      removedChat("s-backup-02", { by: "undo", firstNumber: 2 }),
      removedChat("s-backup-01"),
    ])
    expect(stripFor(index, "s-backup-02")).toMatchObject({ laterPrompts: 1, firstLine: "r2" })
    // An undo counts from the audit record, and nothing came after it.
    expect(expectFor(index, "s-backup-02")).toEqual({ tailRecords: 0, lastTs: null })
    // An older removed chat replaces the full active chat.
    expect(stripFor(index, "s-backup-01")).toMatchObject({ laterPrompts: 2, firstLine: "r1" })
  })

  test("the chat that the last undo brought back: only the records after that undo", () => {
    const restore = {
      kind: "history_restore",
      ts: "e",
      restoredFrom: "s-backup-01",
      savedAs: "s-backup-02",
    }
    const back = [
      ...before,
      typed("b", "two"),
      call("1", "Edit", { file_path: "a.ts" }),
      reply("r2"),
    ]
    const row = removedChat("s-backup-01", { firstNumber: 2 })
    const still = buildIndex([...back, restore], [row])
    expect(stripFor(still, "s-backup-01")).toMatchObject({ laterPrompts: 0, replies: 0, files: [] })
    expect(summaryFor(still, "s-backup-01").counts).toMatchObject({ prompts: 0, firstNumber: 0 })
    expect(expectFor(still, "s-backup-01")).toEqual({ tailRecords: 0, lastTs: null })
    expect(isBackNow(still, "s-backup-01")).toBe(true)

    const more = buildIndex([...back, restore, typed("c", "three"), reply("r3")], [row])
    expect(stripFor(more, "s-backup-01")).toMatchObject({ laterPrompts: 1, firstLine: "r3" })
    expect(expectFor(more, "s-backup-01")).toEqual({ tailRecords: 2, lastTs: at("09:01") })
    expect(summaryFor(more, "s-backup-01").counts).toMatchObject({ firstNumber: 3, lastNumber: 3 })
    expect(
      isBackNow(buildIndex([...back, restore], [removedChat("s-backup-09")]), "s-backup-09"),
    ).toBe(false)
  })

  test("rewind and stop: nothing goes away", () => {
    const index = buildIndex([...before, edit], [removedChat("s-backup-01", { firstNumber: 2 })])
    expect(stripFor(index, "s-backup-01")).toMatchObject({ laterPrompts: 0, replies: 0 })
    expect(summaryFor(index, "s-backup-01").counts).toMatchObject({ prompts: 0, firstTs: "" })
  })

  test("a removed chat with no counts: the full active chat", () => {
    const chat = removedChat("s-backup-07", { firstNumber: 0, noCounts: true })
    const index = buildIndex(before, [chat])
    expect(index.removed).toEqual([chat])
    expect(stripFor(index, "s-backup-07")).toMatchObject({ laterPrompts: 1, replies: 1 })
    expect(expectFor(index, "s-backup-07").tailRecords).toBe(2)
  })
})

describe("an index with no sums, and unknown ids", () => {
  const { sums: _sums, ...bare } = buildIndex(shortSession(), [removedChat("s-backup-01")])

  test("a known id gives zero values", () => {
    for (const id of ["p6", "s-backup-01"]) {
      expect(stripFor(bare, id)).toMatchObject({ laterPrompts: 0, firstLine: "", files: [] })
      expect(expectFor(bare, id)).toEqual({ tailRecords: 0, lastTs: null })
      expect(summaryFor(bare, id).counts).toMatchObject({ prompts: 0, firstTs: "", lastTs: "" })
    }
  })

  test("an unknown id throws an error with the id", () => {
    for (const index of [bare, buildIndex(shortSession(), [])]) {
      expect(() => stripFor(index, "nope")).toThrow("nope")
      expect(() => expectFor(index, "nope")).toThrow("nope")
      expect(() => summaryFor(index, "nope")).toThrow("nope")
    }
    expect(() => fullText(shortSession(), "nope")).toThrow("nope")
  })
})

describe("the input", () => {
  test("fullText gives the exact text, and the entry has the same", () => {
    const text = `  line 1\n\tline 2 ${"z".repeat(5000)}\n`
    const records = [
      user("a", "", {
        content: [
          { type: "text", text: "the time", sideband: { kind: "policy" } },
          { type: "text", text },
          { type: "image", source: {} },
          { type: "text", text: "second block" },
        ],
      }),
    ]
    expect(fullText(records, "a")).toBe(`${text}\nsecond block`)
    expect(build(...records).entries[0]?.text).toBe(`${text}\nsecond block`)
  })

  test("damaged records do not throw", () => {
    const index = build(
      null,
      3,
      "x",
      {},
      { kind: "assistant", content: null },
      { kind: "assistant", content: [null, 1, { type: "tool_use" }, { type: "text" }] },
      { kind: "assistant", content: [{ type: "tool_use", name: "Task", input: { action: 1 } }] },
      { kind: "tool_result" },
      { kind: "compact" },
      user("a", "one"),
    )
    expect(index.entries).toHaveLength(1)
    expect(index.compactions).toEqual([{ ts: "", beforeEntry: 0 }])
    expect(stripFor(index, "a")).toMatchObject({ toolCalls: 0, replies: 0 })
  })

  test("a record with no id is an entry, and its text can be read", () => {
    const records = [typed("a", "one"), { ...typed("x", "old"), id: undefined }]
    const [, old] = build(...records).entries
    expect(old).toMatchObject({ number: 2, text: "old" })
    expect(fullText(records, old?.id ?? "")).toBe("old")
  })

  test("the index is plain data, and the input does not change", () => {
    const records = longSession()
    const copy = structuredClone(records)
    const index = buildIndex(records, [])
    expect(records).toEqual(copy)
    expect(JSON.parse(JSON.stringify(index))).toEqual(index)
  })

  test("an empty session", () => {
    expect(build()).toMatchObject({ entries: [], promptCount: 0, compactions: [], removed: [] })
  })
})

test("report the time for 10,000 records", () => {
  const records = generatedSession(10_000)
  buildIndex(records, [])
  const start = performance.now()
  const index = buildIndex(records, [])
  const built = performance.now()
  for (const { id } of index.entries) stripFor(index, id)
  const done = performance.now()
  const each = (done - built) / index.entries.length
  console.log(
    `index of ${records.length} records: ${(built - start).toFixed(1)} ms, one strip: ${each.toFixed(3)} ms`,
  )
  expect(records).toHaveLength(10_000)
  expect(index.entries.length).toBeGreaterThan(500)
})
