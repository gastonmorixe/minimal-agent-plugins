import { describe, expect, test } from "bun:test"

import { copy, keys } from "./copy.ts"
import { stripFor } from "./index.ts"
import type { RewindPanelView, RewindRow, StripRow } from "./panel-types.ts"
import {
  type ActionsState,
  type CommitError,
  type Facts,
  type IndexEntry,
  type ListState,
  OLDER_ROW_ID,
  type RemovedChatInfo,
  type RemovedCounts,
  type SessionIndex,
  type StagedState,
  type State,
  type StripData,
} from "./rewind-types.ts"
import { buildMarker, buildView, type IndexReads, listItems } from "./view.ts"

/** A local time of the sample day, as an ISO text. */
const at = (time: string, day = 1): string => {
  const [hour = 0, minute = 0, second = 0] = time.split(":").map(Number)
  return new Date(2027, 0, day, hour, minute, second).toISOString()
}
const NOW = new Date(2027, 0, 1, 11, 20, 7)
const UNDO_AT = new Date(2027, 0, 1, 11, 34, 12)
const DRAFT = "also check the logout path for the same bug"

const PROMPTS: [time: string, text: string, tools: number, plus: number][] = [
  ["09:02", "read src/auth and tell me how the token refresh works", 9, 0],
  ["09:14", "[Paste 38 lines] this trace is from staging. which of the 3 places throws?", 4, 0],
  ["09:21", "[Image 1] the login page shows this error after a refresh", 3, 0],
  ["09:33", "fix the cookie name in middleware.ts", 5, 0],
  ["09:58", "run the tests and show me what fails", 3, 1],
  [
    "10:15",
    "refactor src/auth/session.ts so the token refresh lives in one place. keep the public API of SessionStore.",
    28,
    0,
  ],
  ["10:41", "the 3 failing tests are in session.test.ts, fix them", 14, 1],
  ["10:58", "add logout tests with a sub-agent, and put a task on the board for the docs", 12, 1],
  ["11:12", "run the full suite and update docs/atuh.md", 7, 0],
]
const NOTES: Record<number, [time: string, origin: "timer" | "peer" | "note", text: string]> = {
  5: ["10:05", "timer", "check the CI run and report"],
  7: ["10:49", "peer", "Dorothy: the staging deploy is green again"],
  8: ["11:06", "note", "1 background job finished"],
}

const entries: IndexEntry[] = PROMPTS.flatMap(([time, text, tools, plus], i) => {
  const number = i + 1
  const prompt: IndexEntry = {
    id: `p${number}`,
    ts: at(time),
    typed: true,
    origin: null,
    number,
    text,
    tools,
    plus,
  }
  const note = NOTES[number]
  if (!note) return [prompt]
  const other: IndexEntry = {
    id: `n${number}`,
    ts: at(note[0]),
    typed: false,
    origin: note[1],
    number: null,
    text: note[2],
    tools: 0,
    plus: 0,
  }
  return [prompt, other]
})

const index: SessionIndex = { entries, promptCount: 9, compactions: [], removed: [] }

/** An index with no sums gives zero counts. */
const emptyStrip: StripData = stripFor(index, "p1")
const FIRST = "I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail."
const LAST = "Done. 44 tests pass. I created docs/atuh.md, because that file did not exist."
const FILES = [
  "/repo/src/auth/session.ts",
  "/repo/src/auth/refresh.ts",
  "/repo/src/auth/middleware.ts",
  "/repo/src/auth/login.ts",
  "/repo/src/auth/session.test.ts",
  "/repo/docs/atuh.md",
]
const strips: Record<string, StripData> = {
  p9: {
    ...emptyStrip,
    replies: 1,
    toolCalls: 7,
    firstLine: "I ran the suite: 44 tests pass. Then I looked for docs/atuh.md.",
    lastLine: LAST,
    files: ["/repo/docs/atuh.md"],
    bash: 1,
  },
  p6: {
    ...emptyStrip,
    laterPrompts: 3,
    replies: 4,
    toolCalls: 61,
    notTyped: 2,
    firstLine: FIRST,
    lastLine: LAST,
    files: FILES,
    bash: 4,
    agents: 1,
    tasks: 1,
  },
  n5: {
    ...emptyStrip,
    laterPrompts: 4,
    replies: 4,
    toolCalls: 61,
    notTyped: 2,
    firstLine: FIRST,
    lastLine: LAST,
    files: FILES,
    bash: 4,
  },
  p5: {
    ...emptyStrip,
    laterPrompts: 4,
    replies: 5,
    toolCalls: 64,
    notTyped: 3,
    firstLine: "41 pass, 0 fail. No test covers refresh yet.",
    lastLine: LAST,
  },
  p3: {
    ...emptyStrip,
    laterPrompts: 6,
    replies: 7,
    toolCalls: 72,
    notTyped: 3,
    firstLine: 'The screenshot shows "401 token expired" on /login.',
    lastLine: LAST,
    files: FILES,
    bash: 6,
    agents: 1,
    tasks: 1,
    imagesLost: 1,
  },
}
const counts = (over: Partial<RemovedCounts> = {}): RemovedCounts => ({
  prompts: 4,
  replies: 4,
  toolCalls: 61,
  firstTs: at("10:15"),
  lastTs: at("11:18"),
  firstNumber: 6,
  lastNumber: 9,
  ...over,
})
const reads: IndexReads = {
  stripFor: (_index, id) => strips[id] ?? emptyStrip,
  summaryFor: () => ({ counts: counts() }),
}

const facts: Facts = { turnRunning: false, compacting: false, queued: 0, columns: 120, rows: 40 }
const running: Facts = { ...facts, turnRunning: true, queued: 2 }
const short: Facts = { ...facts, columns: 50, rows: 15 }

const list = (over: Partial<ListState> = {}): ListState => ({
  kind: "list",
  draft: { text: DRAFT, cursor: 0 },
  index,
  selectedId: "p9",
  filter: "",
  showAll: false,
  olderOpen: false,
  openedAt: NOW.getTime(),
  kept: new Map(),
  question: null,
  error: null,
  ...over,
})
const staged = (over: Partial<StagedState> = {}, from: Partial<ListState> = {}): StagedState => ({
  kind: "staged",
  from: list({ selectedId: over.targetId ?? "p6", ...from }),
  targetId: "p6",
  original: PROMPTS[5]?.[1] ?? "",
  question: null,
  error: null,
  mode: "send",
  ...over,
})
const actions = (over: Partial<ActionsState> = {}): ActionsState => ({
  kind: "actions",
  from: list({ selectedId: "p6" }),
  action: 1,
  question: null,
  error: null,
  ...over,
})
const view = (state: State, f: Facts = facts, r: IndexReads = reads): RewindPanelView =>
  buildView(state, f, r)

const stripText = ({ label, parts }: StripRow): string => {
  const value = parts.map((part) => part.text).join(" · ")
  return !label ? value : `${label.padEnd(11)}${value}`
}
const stripOf = (v: RewindPanelView): string[] => v.strip.map(stripText)
const keyText = ({ keyRow }: RewindPanelView): string =>
  [
    keyRow.busy,
    [keyRow.question, keyRow.pairs.map((pair) => `${pair.key} ${pair.verb}`).join(" · ")]
      .filter(Boolean)
      .join(" "),
  ]
    .filter(Boolean)
    .join(" ")
const rowText = (row: RewindRow): string => {
  switch (row.kind) {
    case "prompt": {
      const meta = row.edited ? "edited" : `${row.tools} tools`
      const text = row.parts.map((part) => part.text).join("")
      return `${row.number} ${row.time} ${text} ${meta}${row.plus ? ` +${row.plus}` : ""}`
    }
    case "removed":
      return `↶ ${row.time} ${row.text}`
    case "other":
      return `${row.time} ${row.origin} ${row.text}`
    case "action":
      return `${row.label} | ${row.hint}`
    case "compaction":
      return `${row.time} compacted`
    case "older":
    case "message":
      return row.text
  }
}
const rowsOf = (v: RewindPanelView): string[] => (v.rows ?? []).map(rowText)

const STRIP_6 = [
  "Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed",
  `first      ${FIRST}`,
  `last       ${LAST}`,
  "Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3",
  "4 Bash commands: not tracked · 1 agent started · 1 task added",
]

describe("the list", () => {
  test("scene 1, frame 2: the list opens on the newest prompt", () => {
    const v = view(list())
    expect(v.title).toEqual({ text: "Rewind · 9/9 · ↓4", tone: "normal" })
    expect(v.selected).toBe(0)
    expect(stripOf(v)).toEqual([
      "Goes away  1 reply · 7 tool calls",
      "first      I ran the suite: 44 tests pass. Then I looked for docs/atuh.md.",
      `last       ${LAST}`,
      "Stays      1 file edited: atuh.md",
      "1 Bash command: not tracked",
    ])
    expect(v.draftRow).toBeUndefined()
  })

  test("scene 2, frame 1: the list and the strip", () => {
    const v = view(list({ selectedId: "p6" }))
    expect(v.title.text).toBe("Rewind · 6/9 · ↓4")
    expect(rowsOf(v)).toEqual([
      "9 11:12 run the full suite and update docs/atuh.md 7 tools",
      "8 10:58 add logout tests with a sub-agent, and put a task on the board for the docs 12 tools +1",
      "7 10:41 the 3 failing tests are in session.test.ts, fix them 14 tools +1",
      `6 10:15 ${PROMPTS[5]?.[1]} 28 tools`,
      "5 09:58 run the tests and show me what fails 3 tools +1",
    ])
    expect(v.selected).toBe(3)
    expect(stripOf(v)).toEqual(STRIP_6)
    expect(keyText(v)).toBe(
      "Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter",
    )
  })

  test("scene 6, frame 2: a kept edit shows on its row, and an equal one does not", () => {
    const kept = new Map([
      ["p6", "new text"],
      ["p5", PROMPTS[4]?.[1] ?? ""],
    ])
    const v = view(list({ selectedId: "p6", kept }))
    expect(rowsOf(v)[3]).toEndWith("SessionStore. edited")
    expect(rowsOf(v)[4]).toEndWith("3 tools +1")
  })

  test("scene 5, frame 1: the chip, the image line and the short Stays", () => {
    const v = view(list({ selectedId: "p3", top: 4 }))
    expect(v.title.text).toBe("Rewind · 3/9 · ↑4")
    const row = v.rows?.[2]
    expect(row?.kind === "prompt" && row.parts[0]).toEqual({ text: "[Image 1]", tone: "chip" })
    expect(stripOf(v).slice(3)).toEqual([
      "Stays      6 files edited · 6 Bash commands: not tracked · 1 agent started",
      "⚠ Image 1 does not come back. Attach it again before you send.",
    ])
  })

  test("an image that is not in the text gets a chip", () => {
    const bare = entries.map((e) => (e.id === "p3" ? { ...e, text: "" } : e))
    const v = view(list({ index: { ...index, entries: bare }, selectedId: "p3" }))
    const row = v.rows?.[v.selected ?? -1]
    expect(row?.kind === "prompt" && row.parts).toEqual([{ text: "[Image 1]", tone: "chip" }])
  })

  test("scene 9, frame 4: 3 rows and 4 strip rows under 20 terminal rows", () => {
    const v = view(list({ selectedId: "p6" }), short)
    expect(v.title.text).toBe("Rewind · 6/9 · ↑2 ↓4")
    expect(v.rows).toHaveLength(3)
    expect(stripOf(v)).toEqual([
      "Goes away  3 prompts · 4 replies · 61 tool calls · 2 not typed",
      `first      ${FIRST}`,
      `last       ${LAST}`,
      "Stays      6 files · 4 Bash · 1 agent",
    ])
  })

  test("a turn runs on the last prompt", () => {
    const v = view(list(), running)
    expect(v.title.text).toBe("Rewind · 9/9 · ● turn running · ↓4")
    expect(stripOf(v)[0]).toBe(
      "Goes away  the reply so far · 7 tool calls · the running turn stops first",
    )
    expect(stripOf(v)[4]).toBe("1 Bash command: not tracked · ⧗ 2 queued")
  })

  test("a filter keeps the rows with the text", () => {
    const v = view(list({ filter: "TESTS", selectedId: "p7" }))
    expect(v.title.text).toBe("Rewind · 7/9 · filter: TESTS▏ · 3 found")
    expect(v.rows).toHaveLength(3)
    expect(keyText(v)).toBe("Enter edit · Esc clear filter · ↑↓ select · → more")
  })

  test("a number keeps all rows and puts its prompt in the middle", () => {
    const v = view(list({ filter: "5", selectedId: "p5" }))
    expect(v.title.text).toBe("Rewind · 5/9 · filter: 5▏ · ↑2 ↓2")
    expect(v.rows).toHaveLength(5)
    expect(v.selected).toBe(2)
  })

  test("a filter with no result", () => {
    const v = view(list({ filter: "xyz" }))
    expect(rowsOf(v)).toEqual(['No prompt has "xyz". Backspace to change the filter.'])
    expect(v.selected).toBeUndefined()
    expect(v.strip).toEqual([])
    expect(keyText(v)).toBe("Esc clear filter")
  })

  test("Tab shows the records that nobody typed, with no `more` on them", () => {
    const v = view(list({ showAll: true, selectedId: "n5" }))
    expect(v.title.text).toBe("Rewind · 5/9 · all 12 · ↑3 ↓4")
    expect(rowsOf(v)[v.selected ?? -1]).toBe("10:05 timer check the CI run and report")
    expect(stripOf(v)[4]).toBe("⚠ Nobody typed this. It looks like a timer.")
    expect(keyText(v)).toBe("Enter edit · Esc close · ↑↓ select · Tab typed only · type to filter")
  })

  test("a compaction row is between its prompts and is not counted as hidden", () => {
    const compacted = { ...index, compactions: [{ ts: at("10:30"), beforeEntry: 7 }] }
    const v = view(list({ index: compacted, selectedId: "p6" }))
    expect(rowsOf(v)[2]).toBe("10:30 compacted")
    expect(v.title.text).toBe("Rewind · 6/9 · ↑1 ↓4")
  })

  test("a record of another day shows the date", () => {
    const old = entries.map((e) => (e.id === "p9" ? { ...e, ts: at("10:00", 0) } : e))
    const row = view(list({ index: { ...index, entries: old } })).rows?.[0]
    expect(row?.kind === "prompt" && row.time).toBe("12/31")
  })
})

describe("the compaction warning", () => {
  const first = (over: Partial<StripData>, f: Facts = facts): StripRow | undefined =>
    view(list({ selectedId: "p6" }), f, {
      ...reads,
      stripFor: () => ({ ...emptyStrip, compactionInRange: true, ...over }),
    }).strip[0]

  test("scene 4: with the 2 percents", () => {
    const row = first({ contextBefore: 52, contextAfter: 71, contextIsEstimate: true })
    expect(row?.parts.at(-1)).toEqual({
      text: "⚠ context goes up: 52% to about 71%",
      tone: "gold",
      keep: true,
    })
  })

  test("with a percent absent: words only", () => {
    for (const over of [{}, { contextBefore: 52 }, { contextAfter: 71 }]) {
      const row = first(over)
      expect(row?.parts.at(-1)?.text).toBe("⚠ context compacted after this point")
      expect(JSON.stringify(row)).not.toMatch(/%|\?|undefined|NaN/)
    }
  })

  test("no compaction: no context text, also with the 2 percents", () => {
    const row = first({ compactionInRange: false, contextBefore: 52, contextAfter: 24 })
    expect(JSON.stringify(row)).not.toContain("context")
  })

  test("the short form under 60 columns", () => {
    expect(first({ contextBefore: 52, contextAfter: 71 }, short)?.parts.at(-1)?.text).toBe(
      "⚠ compacted",
    )
  })
})

describe("the actions, scene 13", () => {
  test("frame 1", () => {
    const v = view(actions())
    expect(v.title).toEqual({ text: "Rewind · 6/9", tone: "normal", tail: PROMPTS[5]?.[1] ?? "" })
    expect(rowsOf(v)).toEqual([
      "Edit and send | The prompt goes to the editor. Nothing is removed until you send.",
      "Rewind and stop | Go back now and send nothing. The prompt waits in the editor.",
    ])
    expect(v.selected).toBe(1)
    expect(stripOf(v)).toEqual(STRIP_6)
    expect(keyText(v)).toBe("Enter rewind, send nothing · Esc back · ↑↓ select")
    expect(keyText(view(actions({ action: 0 })))).toBe("Enter edit · Esc back · ↑↓ select")
  })

  test("the question and the compaction", () => {
    expect(keyText(view(actions({ question: "turn" }), running))).toBe(
      "⚠ Stop the running turn? Enter stop and rewind · Esc back",
    )
    const compacting = { ...facts, compacting: true }
    expect(keyText(view(actions(), compacting))).toBe("Compacting. Enter works when it ends.")
    expect(keyText(view(actions({ action: 0 }), compacting))).toStartWith("Enter edit")
  })
})

describe("the staged editor", () => {
  test("scene 2, frame 2", () => {
    const v = view(staged({}, { kept: new Map([["p6", "other text"]]) }))
    expect(v.title.text).toBe("↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet · edited")
    expect(v.rows).toBeUndefined()
    expect(stripOf(v)).toEqual(STRIP_6)
    expect(v.draftRow).toBe(DRAFT)
    expect(v.guardsEnter).toBe(true)
    expect(keyText(v)).toBe("Enter rewind and send · Esc back to the list")
  })

  test("scene 3, frame 1", () => {
    const v = view(staged({ targetId: "p9" }, { kept: new Map([["p9", "fixed"]]) }))
    expect(v.title.text).toBe("↶ Rewind to prompt 9 of 9 · 11:12 · nothing removed yet · edited")
    expect(stripOf(v)[0]).toBe("Goes away  1 reply · 7 tool calls")
  })

  test("scene 6, frame 1: the question for the same text", () => {
    const v = view(staged({ question: "same" }))
    expect(v.title.text).toBe("↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet")
    expect(keyText(v)).toBe("⚠ Send the same prompt again? Enter rewind and send · Esc back")
  })

  test("scene 9, frame 5: the small screen", () => {
    const v = view(staged(), short)
    expect(v.title.text).toBe("↶ Rewind to prompt 6 of 9 · nothing removed yet")
    expect(stripOf(v)[3]).toBe("Stays      6 files · 4 Bash · 1 agent · draft")
    expect(v.draftRow).toBeUndefined()
  })

  test("scene 10: a turn runs", () => {
    const v = view(staged(), running)
    expect(v.title.text).toBe(
      "↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet · ● turn running",
    )
    expect(stripOf(v)[4]).toEndWith("1 task added · ⧗ 2 queued")
    expect(stripOf(view(staged({ targetId: "p9" }), running))[4]).toBe(
      "1 Bash command: not tracked · ⧗ 2 queued: sent after your prompt",
    )
    expect(keyText(v)).toBe("Enter stop, rewind and send · Esc back to the list")
    expect(keyText(view(staged({ question: "turn" }), running))).toBe(
      "⚠ Stop the running turn? Enter stop, rewind and send · Esc back",
    )
  })

  test("a target that nobody typed has its own title", () => {
    const v = view(staged({ targetId: "n5", original: "check the CI run and report" }))
    expect(v.title.text).toBe("↶ Rewind to 10:05, after prompt 5 of 9 · nothing removed yet")
    expect(stripOf(v)[4]).toBe("⚠ Nobody typed this. It looks like a timer.")
  })

  test("the empty text, the compaction and no draft", () => {
    expect(keyText(view(staged({ question: "empty" })))).toBe(
      'Type a prompt. To send nothing: Esc, then → and "Rewind and stop".',
    )
    expect(keyText(view(staged(), { ...facts, compacting: true }))).toBe(
      "Compacting. Enter works when it ends.",
    )
    expect(view(staged({}, { draft: { text: "", cursor: 0 } })).draftRow).toBeUndefined()
  })

  test("each error takes the title", () => {
    const title = (error: CommitError) => view(staged({ error })).title
    expect(title("changed")).toEqual({
      text: "✘ Not rewound. The chat changed at the same time. Nothing was removed.",
      tone: "error",
    })
    expect(title("save").text).toBe(
      "✘ Not rewound. The chat could not be saved. Nothing was removed.",
    )
    expect(title("busy").text).toBe("✘ Not rewound. The session is busy. Nothing was removed.")
    expect(keyText(view(staged({ error: "busy" })))).toBe("Enter try again · Esc back to the list")
  })

  test("scene 12, frame 3: the target is gone", () => {
    const v = view(staged({ error: "gone" }))
    expect(v.title).toEqual({
      text: "⚠ Prompt 6 is no longer in the chat. Nothing was removed.",
      tone: "warn",
    })
    expect(stripOf(v)).toEqual([
      "Another window of this session changed the chat while you edited.",
      "Your text is kept. It stays in the editor as a draft.",
      "",
      "",
      "",
    ])
    expect(keyText(v)).toBe("Esc back to the list")
    // The new index does not have the target.
    expect(view(staged({ error: "gone", targetId: "absent" })).title.text).toBe(
      "⚠ That prompt is no longer in the chat. Nothing was removed.",
    )
  })
})

const removedChat = (over: Partial<RemovedChatInfo> = {}): RemovedChatInfo => ({
  ...counts(),
  removedChatId: "s-backup-02",
  by: "rewind",
  at: at("11:20"),
  firstText: FIRST,
  lastText: LAST,
  backupSid: "s-backup-02",
  backupOfSid: "s",
  ...over,
})
const older = removedChat({ removedChatId: "s-backup-01", at: at("10:30") })
const withRemoved = (...removed: RemovedChatInfo[]): SessionIndex => ({
  entries: entries.filter((e) => (e.number ?? 0) <= 6 && !["n7", "n8"].includes(e.id)),
  promptCount: 6,
  compactions: [],
  removed,
})
const TRY = counts({
  prompts: 1,
  replies: 1,
  toolCalls: 9,
  firstTs: at("11:20"),
  lastTs: at("11:28"),
  firstNumber: 6,
  lastNumber: 6,
})
const undoReads: IndexReads = {
  stripFor: () => ({
    ...emptyStrip,
    laterPrompts: 1,
    replies: 1,
    toolCalls: 9,
    files: FILES.slice(0, 2),
  }),
  summaryFor: () => ({ counts: TRY }),
}
const nothingReads: IndexReads = {
  stripFor: () => emptyStrip,
  summaryFor: () => ({ counts: counts({ prompts: 0, replies: 0, toolCalls: 0, firstTs: "" }) }),
}

describe("removed chats", () => {
  const index1 = withRemoved(removedChat())
  const index3 = withRemoved(
    removedChat({ removedChatId: "s-backup-03" }),
    removedChat({ at: at("11:00") }),
    older,
  )

  test("scene 8, frame 1", () => {
    const v = view(list({ index: index1, selectedId: "s-backup-02" }), facts, undoReads)
    expect(v.title.text).toBe("Rewind · removed chat · ↓2")
    expect(rowsOf(v)[0]).toBe("↶ 11:20 removed chat · prompts 6 to 9 · 4 replies")
    expect(stripOf(v)).toEqual([
      "Comes back 4 prompts · 4 replies · 61 tool calls, from 10:15 to 11:18",
      `first      ${FIRST}`,
      `last       ${LAST}`,
      "Goes away  your try of 11:20: 1 prompt · 1 reply · 9 tool calls. It is saved first.",
      "Stays      all files, as they are now: 2 edited after the rewind",
    ])
    expect(keyText(v)).toBe("Enter undo · Esc close · ↓ select")
  })

  test("scene 9: the undo strip at 80 and at 50 columns", () => {
    const state = list({ index: index1, selectedId: "s-backup-02" })
    expect(stripOf(view(state, { ...facts, columns: 80, rows: 24 }, undoReads))[3]).toBe(
      "Goes away  your try of 11:20: 1 prompt · 1 reply. It is saved first.",
    )
    const small = view(state, short, undoReads)
    expect(rowsOf(small)[0]).toBe("↶ 11:20 removed chat · prompts 6 to 9")
    expect(stripOf(small)).toEqual([
      "Comes back 4 prompts · 4 replies, from 10:15",
      `first      ${FIRST}`,
      `last       ${LAST}`,
      "Stays      all files · your try is saved",
    ])
  })

  test("scene 8, frame 3: the second undo", () => {
    const back = removedChat({ ...TRY, by: "undo", at: at("11:34") })
    const state = list({ index: { ...index, removed: [back] }, selectedId: "s-backup-02" })
    const v = view(state, facts, {
      stripFor: () => strips.p6 ?? emptyStrip,
      summaryFor: reads.summaryFor,
    })
    expect(rowsOf(v)[0]).toBe("↶ 11:34 removed chat · your try of 11:20 · 1 prompt · 1 reply")
    expect(stripOf(v)[0]).toBe("Comes back your try of 11:20: 1 prompt · 1 reply · 9 tool calls")
    expect(stripOf(v).slice(3)).toEqual([
      "Goes away  prompts 6 to 9 · 4 replies · 61 tool calls. They are saved first.",
      "Stays      all files, as they are now",
    ])
  })

  test("the older chats are behind one row", () => {
    const v = view(list({ index: index3, selectedId: OLDER_ROW_ID }))
    expect(rowsOf(v).slice(0, 3)).toEqual([
      "↶ 11:20 removed chat · prompts 6 to 9 · 4 replies",
      "2 older removed chats",
      `6 10:15 ${PROMPTS[5]?.[1]} 28 tools`,
    ])
    expect(v.strip).toEqual([])
    expect(keyText(v)).toBe("Enter show · Esc close · ↓ select")
    const two = listItems(list({ index: withRemoved(removedChat(), older) }))
    expect(two[1]?.id).toBe(OLDER_ROW_ID)
    expect(two[1]?.row()).toMatchObject({ text: "1 older removed chat" })
    expect(listItems(list({ index: index1 }))[1]?.id).toBe("p6")
  })

  test("the opened group", () => {
    const state = list({ index: index3, olderOpen: true, selectedId: "s-backup-02" })
    const v = view(state, facts, undoReads)
    expect(v.title.text).toBe("Rewind · removed chats · 2/3")
    expect(v.rows).toHaveLength(2)
    expect(stripOf(v)[3]).toBe(
      "Goes away  your chat of now: 1 prompt · 1 reply · 9 tool calls. It is saved first.",
    )
    expect(keyText(v)).toBe("Enter undo to this chat · Esc back · ↓ select")
  })

  test("a removed chat with no counts, and one with nothing in it", () => {
    const bare = removedChat({ noCounts: true, prompts: 0, replies: 0, firstTs: "", lastTs: "" })
    const v = view(list({ index: withRemoved(bare), selectedId: "s-backup-02" }), facts, undoReads)
    expect(rowsOf(v)[0]).toBe("↶ 11:20 removed chat")
    expect(stripOf(v)[0]).toBe("Comes back the chat that was removed at 11:20")
    const empty = removedChat({ prompts: 0, replies: 0 })
    expect(listItems(list({ index: withRemoved(empty) }))[0]?.id).toBe("p6")
  })

  test("the question, the compaction and the errors of an undo", () => {
    const at2 = (over: Partial<ListState>) =>
      list({ index: index1, selectedId: "s-backup-02", ...over })
    expect(keyText(view(at2({ question: "undo-turn" }), running, undoReads))).toBe(
      "⚠ Stop the running turn? Enter stop and undo · Esc back",
    )
    expect(keyText(view(at2({}), { ...facts, compacting: true }, undoReads))).toBe(
      "Compacting. Enter works when it ends.",
    )
    const failed = view(at2({ error: "busy" }), facts, undoReads)
    expect(failed.title.text).toBe("✘ Not undone. The session is busy. Nothing was removed.")
    expect(keyText(failed)).toBe("Enter try again · Esc close")
    const gone = view(at2({ error: "gone" }), facts, undoReads)
    expect(gone.title.text).toBe("⚠ That removed chat is not there now. Nothing was removed.")
    expect(keyText(gone)).toBe("Esc back to the list")
  })
})

describe("the other states", () => {
  const kept = new Map<string, string>()
  const draft = { text: DRAFT, cursor: 3 }

  test("closed and loading", () => {
    expect(view({ kind: "closed", kept }).title.text).toBe("")
    const v = view({
      kind: "loading",
      draft,
      token: 1,
      keys: [],
      openOn: "newest",
      openedAt: 0,
      kept,
    })
    expect(v.title.text).toBe("Rewind · reading the chat…")
    expect(v.rows).toEqual([])
    expect(keyText(v)).toBe("Esc close")
  })

  test("committing keeps each row, and only the key row can change", () => {
    const from = staged({ question: "turn" })
    const commit: State = {
      kind: "committing",
      from,
      act: "send",
      token: 1,
      text: "x",
      stopping: true,
    }
    const v = view(commit, running)
    expect(v.keyRow).toEqual({ busy: "● Stopping the turn…", pairs: [] })
    expect({ ...v, keyRow: null }).toEqual({ ...view(from, running), keyRow: null })
    expect(view({ ...commit, stopping: false }, running)).toEqual(view(from, running))
  })

  test("waiting, scene 13, frame 2", () => {
    const v = view({ kind: "waiting", draft, kept, number: 6 })
    expect(v.title.text).toBe("")
    expect(v.draftRow).toBe(DRAFT)
    expect(keyText(v)).toBe(
      "Prompt 6 waits below. Send it, change it, or clear it to get your draft back.",
    )
    expect(keyText(view({ kind: "waiting", draft, kept, number: 6 }, short))).toBe(
      "Prompt 6 waits below. Clear it for your draft.",
    )
    expect(keyText(view({ kind: "waiting", draft, kept }))).toStartWith(
      "Your old prompt waits below.",
    )
  })
})

describe("the marker", () => {
  const commit = (
    from: ListState | ActionsState | StagedState,
    act: "send" | "stop" | "undo",
  ): State => ({ kind: "committing", from, act, token: 1, text: "", stopping: false })

  test("scene 7: a rewind and send", () => {
    expect(buildMarker(commit(staged(), "send"), NOW, reads)).toEqual({
      title: "↶ Rewound to prompt 6 of 9 · 11:20",
      rows: [
        {
          label: "Removed",
          text: "prompts 6 to 9 and 4 replies above (10:15 to 11:18). The model no longer has them.",
        },
        {
          label: "Last kept",
          text: '❯ 5 "run the tests and show me what fails" · "41 pass, 0 fail. No test covers refresh yet."',
        },
        { label: "Stays", text: "6 edited files, as they are now. The model is told." },
      ],
      tail: "/undo brings the chat back",
      note: `The user went back to prompt 6. Prompts 6 to 9 and their replies are removed. These files changed after that point and stay as they are: ${FILES.join(", ")}. (rewind at 11:20:07)`,
    })
  })

  test("scene 13, frame 2: a stop", () => {
    const marker = buildMarker(commit(actions(), "stop"), NOW, reads)
    expect(marker.title).toBe("↶ Rewound to prompt 6 of 9 · 11:20 · nothing sent")
    expect(marker.rows[2]?.text).toBe(
      "6 edited files, as they are now. The model is told with your next prompt.",
    )
  })

  test("scene 3, frame 2: one prompt and one file", () => {
    const marker = buildMarker(commit(staged({ targetId: "p9" }), "send"), NOW, reads)
    expect(marker.rows[0]?.text).toStartWith("prompt 9 and 1 reply above (11:12 to 11:18).")
    expect(marker.rows[2]?.text).toBe("1 edited file, as it is now: atuh.md. The model is told.")
    expect(marker.note).toContain("Prompt 9 and its replies are removed.")
  })

  test("a target that nobody typed, and the first prompt", () => {
    const marker = buildMarker(commit(staged({ targetId: "n5" }), "send"), NOW, reads)
    expect(marker.title).toBe("↶ Rewound to 10:05, after prompt 5 of 9 · 11:20")
    expect(marker.rows[1]?.text).toStartWith('❯ 5 "run the tests')
    expect(marker.note).toStartWith("The user went back to 10:05, after prompt 5. Prompts 6 to 9")
    const start = buildMarker(commit(staged({ targetId: "p1" }), "send"), NOW, reads)
    expect(start.rows[1]?.text).toBe("nothing. The chat starts again.")
    expect(start.note).not.toContain("These files")
  })

  test("the note names 20 files at most", () => {
    const files = Array.from({ length: 23 }, (_, i) => `/f${i}.ts`)
    const many: IndexReads = { ...reads, stripFor: () => ({ ...emptyStrip, files }) }
    const { note } = buildMarker(commit(staged(), "send"), NOW, many)
    expect(note).toContain("/f19.ts and 3 more. (rewind at")
  })

  const undo = (removed: RemovedChatInfo[], selectedId: string, r: IndexReads) =>
    buildMarker(commit(list({ index: withRemoved(...removed), selectedId }), "undo"), UNDO_AT, r)

  test("scene 8, frame 2: an undo", () => {
    const marker = undo([removedChat()], "s-backup-02", undoReads)
    expect(marker.title).toBe("↶ Undo · the chat of 10:15 to 11:18 is back · 11:34")
    expect(marker.rows).toEqual([
      { label: "Back", text: `prompts 6 to 9. The last reply: "${LAST}"` },
      {
        label: "Removed",
        text: "your try of 11:20 above: 1 prompt and 1 reply. The model no longer has them.",
      },
      { label: "Stays", text: "all files, as they are now. The model is told that 2 changed." },
    ])
    expect(marker.tail).toBe("/undo again brings your try back")
    expect(marker.note).toBe(
      `The user brought back prompts 6 to 9 and their replies. These files changed in the removed try and stay as they are: ${FILES.slice(0, 2).join(", ")}. (undo at 11:34:12)`,
    )
  })

  test("an undo with no new try has no way back", () => {
    const marker = undo([removedChat()], "s-backup-02", nothingReads)
    expect(marker.rows[1]?.text).toBe("nothing. You sent no prompt after the rewind.")
    expect(marker.tail).toBeUndefined()
  })

  test("an undo to an older removed chat", () => {
    const now = {
      counts: counts({ prompts: 3, replies: 3, firstTs: at("10:02"), lastTs: at("11:40") }),
    }
    const marker = undo([removedChat(), older], "s-backup-01", {
      stripFor: () => ({ ...emptyStrip, laterPrompts: 3, replies: 3 }),
      summaryFor: () => now,
    })
    expect(marker.rows[1]?.text).toStartWith(
      "your chat of 10:02 to 11:40: 3 prompts and 3 replies.",
    )
    expect(marker.tail).toBe("/undo brings it back")
  })

  test("the second undo", () => {
    const marker = undo([removedChat({ ...TRY, by: "undo" })], "s-backup-02", {
      ...reads,
      stripFor: () => strips.p6 ?? emptyStrip,
    })
    expect(marker.title).toBe("↶ Undo · your try of 11:20 is back · 11:34")
    expect(marker.rows[1]?.text).toStartWith("prompts 6 to 9 and 4 replies above.")
    expect(marker.tail).toBe("/undo brings the chat back")
  })
})

test("no text of the copy file has a word of W1 or a dead claim", () => {
  const texts: string[] = []
  const collect = (value: unknown): void => {
    if (typeof value === "string") texts.push(value)
    else if (typeof value === "function") {
      for (const n of [0, 1, 2]) texts.push(JSON.stringify(value(n, n, n, n)) ?? "")
    } else if (value && typeof value === "object") Object.values(value).forEach(collect)
  }
  collect(copy)
  collect(keys)
  expect(texts.length).toBeGreaterThan(60)
  for (const text of texts) {
    expect(text).not.toMatch(
      /\b(timeline|records?|future|history.edit|review|dropped|backup|branch|still runs?)\b/i,
    )
    expect(text).not.toMatch(/[\u2012-\u2015\u2018\u2019\u201c\u201d\u001b]/)
  }
})
