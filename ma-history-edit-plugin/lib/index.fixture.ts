/**
 * Raw session records for the tests of `index.ts`. All content is invented:
 * the sample session of the design (9 prompts at 11:20, 30 prompts at 17:45),
 * and a generated long session for the time report.
 */

export type Raw = Record<string, unknown>

/** The label that the host writes for each kind of injected prompt. */
const LABEL = { agent: "subagent:A11", peer: "intercom", timer: "cron:c1", note: "bgjob:J1" }
type Word = keyof typeof LABEL

interface Sample {
  time: string
  text: string
  reply: string
  tools: number
  bash?: number
  files?: string[]
  /** Other tool calls by name, with their input. */
  work?: [name: string, input: Raw][]
  /** The records after this prompt that nobody typed. */
  notes?: [time: string, word: Word, text: string][]
  images?: number
}

export const at = (time: string): string => `2027-01-01T${time}:00.000Z`

export const user = (id: string, text: string, more: Raw = {}): Raw => ({
  kind: "user",
  ts: at("09:00"),
  id,
  content: [{ type: "text", text }],
  ...more,
})

export const typed = (id: string, text: string, more: Raw = {}): Raw =>
  user(id, text, { origin: { source: "user" }, ...more })

export const reply = (text: string, more: Raw = {}): Raw => ({
  kind: "assistant",
  ts: at("09:01"),
  content: [{ type: "text", text }],
  stopReason: "end_turn",
  ...more,
})

export const call = (id: string, name: string, input: Raw = {}): Raw => ({
  kind: "assistant",
  ts: at("09:01"),
  content: [{ type: "tool_use", id, name, input }],
  stopReason: "tool_use",
})

export const result = (id: string, isError = false): Raw => ({
  kind: "tool_result",
  ts: at("09:01"),
  tool_use_id: id,
  content: isError ? "it failed" : "ok",
  isError,
})

const SHORT: Sample[] = [
  {
    time: "09:02",
    text: "read src/auth and tell me how the token refresh works",
    reply: "The refresh runs in 3 places: session.ts, middleware.ts and login.ts.",
    tools: 9,
  },
  {
    time: "09:14",
    text: "this trace is from staging. which of the 3 places throws?",
    reply: "The trace ends in middleware.ts, line 31. It reads the old cookie name.",
    tools: 4,
  },
  {
    time: "09:21",
    text: "the login page shows this error after a refresh",
    reply: 'The screenshot shows "401 token expired" on /login.',
    tools: 3,
    images: 1,
  },
  {
    time: "09:33",
    text: "fix the cookie name in middleware.ts",
    reply: "Fixed: middleware.ts reads the cookie sid_v2 now.",
    tools: 5,
    bash: 1,
    files: ["src/auth/middleware.ts"],
  },
  {
    time: "09:58",
    text: "run the tests and show me what fails",
    reply: "41 pass, 0 fail. No test covers refresh yet.",
    tools: 3,
    bash: 1,
    notes: [["10:05", "timer", "check the CI run and report"]],
  },
  {
    time: "10:15",
    text: "refactor src/auth/session.ts so the token refresh lives in one place.",
    reply: "I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.",
    tools: 28,
    bash: 2,
    files: [
      "src/auth/session.ts",
      "src/auth/refresh.ts",
      "src/auth/middleware.ts",
      "src/auth/login.ts",
    ],
  },
  {
    time: "10:41",
    text: "the 3 failing tests are in session.test.ts, fix them",
    reply: "Fixed. The 3 tests await get() now. 44 tests pass.",
    tools: 14,
    bash: 1,
    files: ["src/auth/session.test.ts"],
    notes: [["10:49", "peer", "Dorothy: the staging deploy is green again"]],
  },
  {
    time: "10:58",
    text: "add logout tests with a sub-agent, and put a task on the board for the docs",
    reply: "I started A4 (logout-tests) and added the task to the board.",
    tools: 12,
    work: [
      ["SubAgentsSpawnAgent", { task: "write the logout tests", label: "logout-tests" }],
      ["Task", { action: "add", title: "Write docs/auth.md" }],
    ],
    notes: [["11:06", "note", "1 background job finished"]],
  },
  {
    time: "11:12",
    text: "run the full suite and update docs/atuh.md",
    reply:
      "I ran the suite: 44 tests pass. Then I looked for docs/atuh.md.\n\nDone. 44 tests pass. I created docs/atuh.md, because that file did not exist.",
    tools: 7,
    bash: 1,
    files: ["docs/atuh.md"],
  },
]

/** Tool counts and `+N` of the prompts 10 to 30 of the design. */
const LONG: [time: string, tools: number, plus: number][] = [
  ["11:36", 21, 4],
  ["12:10", 8, 3],
  ["12:31", 27, 12],
  ["12:52", 11, 6],
  ["13:05", 34, 9],
  ["13:31", 6, 3],
  ["13:44", 19, 7],
  ["13:58", 41, 10],
  ["14:25", 9, 5],
  ["14:41", 18, 8],
  ["14:55", 23, 11],
  ["15:10", 52, 16],
  ["15:42", 14, 9],
  ["15:58", 17, 8],
  ["16:12", 38, 13],
  ["16:31", 10, 7],
  ["16:44", 16, 9],
  ["16:52", 12, 6],
  ["17:10", 29, 12],
  ["17:28", 7, 5],
  ["17:39", 5, 4],
]

/** The records of one prompt: the prompt, its tool rounds, the reply, the injected prompts. */
function recordsOf(sample: Sample, n: number): Raw[] {
  const ts = at(sample.time)
  const calls: [string, Raw][] = [
    ...(sample.files ?? []).map((path): [string, Raw] => ["Edit", { file_path: path }]),
    ...Array.from({ length: sample.bash ?? 0 }, (): [string, Raw] => ["Bash", { command: "ls" }]),
    ...(sample.work ?? []),
  ]
  while (calls.length < sample.tools) calls.push(["Read", { file_path: "src/auth/session.ts" }])
  const images = Array.from({ length: sample.images ?? 0 }, () => ({ type: "image", source: {} }))
  return [
    typed(`p${n}`, sample.text, {
      ts,
      content: [
        { type: "text", text: "a policy block", sideband: { kind: "policy" } },
        ...images,
        { type: "text", text: sample.text },
      ],
    }),
    ...calls.flatMap(([name, input], i) => [
      { ...call(`t${n}-${i}`, name, input), ts },
      { ...result(`t${n}-${i}`), ts },
      { kind: "round_checkpoint", ts, round: i + 1 },
    ]),
    reply(sample.reply, { ts }),
    ...(sample.notes ?? []).map(([time, word, text], i) =>
      user(`n${n}-${i}`, text, {
        ts: at(time),
        origin: { source: "inject", injectSource: LABEL[word] },
      }),
    ),
  ]
}

const META: Raw = { kind: "meta", sid: "3f9a1c2e", createdAt: at("09:00"), model: "sample" }

/** The sample session at 11:20: 9 typed prompts, 3 records that nobody typed. */
export const shortSession = (): Raw[] => [
  META,
  ...SHORT.flatMap((sample, i) => recordsOf(sample, i + 1)),
]

/** The sample session at 17:45: 30 typed prompts in 200 user records, a compaction after prompt 17. */
export const longSession = (): Raw[] => [
  ...shortSession(),
  ...LONG.flatMap(([time, tools, plus], i) => {
    const n = i + 10
    const notes = Array.from({ length: plus }, (): [string, Word, string] => [
      time,
      "peer",
      "Dorothy: I look at the staging logs",
    ])
    const records = recordsOf({ time, text: `prompt ${n}`, reply: `Done ${n}.`, tools, notes }, n)
    if (n === 17) records.push({ kind: "compact", ts: at("14:20"), replacementMessages: [] })
    return records
  }),
]

/** A generated session of exactly `count` records, with no `origin`, as the sessions of today. */
export function generatedSession(count: number): Raw[] {
  const body = "x".repeat(2000)
  const records: Raw[] = [META]
  for (let n = 1; records.length < count; n++) {
    records.push(user(`g${n}`, n % 3 === 0 ? `intercom: 1 message(s) from p${n}` : `prompt ${n}`))
    for (let i = 0; i < 6; i++) {
      const id = `g${n}-${i}`
      const name = i % 3 === 0 ? "Edit" : "Bash"
      records.push(call(id, name, { file_path: `src/f${n % 200}.ts`, new_string: body }))
      records.push(result(id, i === 3))
    }
    records.push(reply(`Done ${n}.\n${body}`, { usage: { input_tokens: n, output_tokens: 10 } }))
  }
  return records.slice(0, count)
}
