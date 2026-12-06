/**
 * The 14 panel states of the design (RECOMMENDATION.md, states A to N), as
 * real job records and raw log tails. The panel tests use them, and a preview
 * prints them:
 *
 * ```sh
 * bun -e 'import { previewText } from "./ma-background-plugin/lib/panel.fixture.ts"; console.log(previewText(70))'
 * ```
 *
 * The raw tails go through the real tail cleaner, so a scene also tests the
 * cleaner (escape codes, `\r` progress bars, secrets).
 *
 * @module lib/panel.fixture
 */

import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import type { Activity } from "./activity.ts"
import { renderWidget } from "./panel.ts"
import { summarizeTail } from "./tail-clean.ts"
import { type JobRecord, type JobStatus, jobId, pid } from "./types.ts"

/** The fixed "now" of every scene. */
export const PREVIEW_NOW = Date.parse("2026-06-04T12:00:00.000Z")

/** One job of a scene. */
export interface SceneJob {
  readonly id: string
  readonly label: string
  /** Seconds since the start (running), or the run time (finished). */
  readonly ranS: number
  readonly status: "running" | "ok" | "fail" | "timeout" | "stopped"
  /** Seconds since the log last grew. */
  readonly silentS?: number
  /** Seconds since the end (finished jobs). Default 1. */
  readonly endedS?: number
  /** The raw log tail, with escape codes and `\r`. */
  readonly raw: string
}

/** One scene: a title, its jobs and an optional width. */
export interface Scene {
  readonly title: string
  readonly jobs: readonly SceneJob[]
  readonly cols?: number
}

const ESC = "\x1b"
const POUR = "==> Pouring ffmpeg--7.1_3.arm64_sequoia.bottle.tar.gz"
const BREW = { id: "j1", label: "brew update+upgrade" }

/** All 14 scenes. State N is at 50 columns. */
export const SCENES: readonly Scene[] = [
  { title: "A  started, no output yet", jobs: [{ ...BREW, ranS: 2, status: "running", raw: "" }] },
  {
    title: "B  running",
    jobs: [
      { ...BREW, ranS: 14, status: "running", raw: `${ESC}[1;32m==>${ESC}[0m Updating\n${POUR}\n` },
    ],
  },
  {
    title: "C  progress bar (\\r output)",
    jobs: [
      {
        id: "j1",
        label: "ubuntu iso",
        ranS: 41,
        status: "running",
        raw: "ubuntu.iso 12%[=>        ] 0.7G 38MB/s\rubuntu.iso 51%[=====>    ] 2.9G 41MB/s eta 70s",
      },
    ],
  },
  {
    title: "D  quiet (no output for 30 s)",
    jobs: [{ ...BREW, ranS: 65, silentS: 42, status: "running", raw: `${POUR}\n` }],
  },
  {
    title: "E  stalled (no output for 2 min)",
    jobs: [{ ...BREW, ranS: 185, silentS: 151, status: "running", raw: `${POUR}\n` }],
  },
  {
    title: "F  success (held 8 s)",
    jobs: [
      {
        ...BREW,
        ranS: 134,
        status: "ok",
        raw: "==> Upgrading 3 outdated packages\nPruned 3 symbolic links from /opt/homebrew\n",
      },
    ],
  },
  {
    title: "G  failure (held 60 s)",
    jobs: [
      {
        id: "j2",
        label: "bun test",
        ranS: 52,
        status: "fail",
        raw: `${ESC}[31m✗ compositor > drops footer rows first${ESC}[0m\n 41 pass\n 1 fail\nRan 42 tests across 9 files. [1.20s]\n`,
      },
    ],
  },
  {
    title: "H  three jobs",
    jobs: [
      {
        ...BREW,
        ranS: 72,
        status: "running",
        raw: "==> Pouring x265--4.0.arm64_sequoia.bottle.tar.gz\n",
      },
      {
        id: "j2",
        label: "bun test",
        ranS: 41,
        status: "running",
        raw: "✓ compositor > clips footer rows first [0.31ms]\n",
      },
      {
        id: "j3",
        label: "docker build",
        ranS: 260,
        silentS: 125,
        status: "running",
        raw: "#9 RUN pip install -r requirements.txt\n",
      },
    ],
  },
  {
    title: "I  mixed: running, failed, done",
    jobs: [
      {
        ...BREW,
        ranS: 134,
        status: "ok",
        raw: "Pruned 3 symbolic links from /opt/homebrew\n",
      },
      {
        id: "j2",
        label: "bun test",
        ranS: 52,
        status: "fail",
        raw: "✗ compositor > drops footer rows first\n 1 fail\nRan 42 tests\n",
      },
      {
        id: "j3",
        label: "docker build",
        ranS: 281,
        status: "running",
        raw: "#9 61.30 Installing collected packages: numpy\n",
      },
    ],
  },
  {
    title: "J  timed out and stopped",
    jobs: [
      {
        id: "j5",
        label: "npm run e2e",
        ranS: 1800,
        status: "timeout",
        raw: "▸ login.spec.ts > signs in\n",
      },
      {
        id: "j6",
        label: "tail -f server.log",
        ranS: 33,
        status: "stopped",
        raw: "GET /health 200 2ms\n",
      },
    ],
  },
  {
    title: "K  long job (1 h+) and no-output job",
    jobs: [
      {
        id: "j7",
        label: "ollama pull llama4",
        ranS: 3725,
        status: "running",
        raw: "pulling 9f43…  ██████░░░░ 60% 32/54G\rpulling 9f43…  ███████░░░  71% 38/54G",
      },
      { id: "j8", label: "sleep 600", ranS: 100, silentS: 100, status: "running", raw: "" },
    ],
  },
  {
    title: "L  overflow (8 jobs)",
    jobs: Array.from({ length: 8 }, (_, i) => ({
      id: `j${i + 1}`,
      label: `shard ${i + 1}/8`,
      ranS: 60 * (i + 1) + i,
      status: "running" as const,
      ...(i === 6 ? { silentS: 160 } : {}),
      raw: i === 6 ? "waiting for lock\n" : `✓ suite ${i + 1} > case ${10 + i} [0.${i}ms]\n`,
    })),
  },
  {
    title: "M  secret masked in tail",
    jobs: [
      {
        id: "j9",
        label: "deploy api",
        ranS: 7,
        status: "running",
        raw: "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc123' https://api.example.com\n",
      },
    ],
  },
  {
    title: "N  narrow terminal (50 cols)",
    cols: 50,
    jobs: [{ ...BREW, ranS: 14, status: "running", raw: `${POUR}\n` }],
  },
]

/** The job status of a scene job. */
function statusOf(j: SceneJob, now: number): JobStatus {
  const endedAt = new Date(now - (j.endedS ?? 1) * 1000).toISOString()
  switch (j.status) {
    case "running":
      return {
        kind: "running",
        pid: pid(1),
        startedAt: new Date(now - j.ranS * 1000).toISOString(),
      }
    case "ok":
      return { kind: "exited", endedAt, exitCode: 0 }
    case "fail":
      return { kind: "exited", endedAt, exitCode: 1 }
    case "timeout":
      return { kind: "timedout", endedAt, timeoutMs: j.ranS * 1000 }
    case "stopped":
      return { kind: "stopped", endedAt, reason: "BackgroundStop" }
    default: {
      const _exhaustive: never = j.status
      throw new Error(`unhandled scene status: ${String(_exhaustive)}`)
    }
  }
}

/** The job record of a scene job at `now`. */
export function sceneRecord(j: SceneJob, now = PREVIEW_NOW): JobRecord {
  const end = j.status === "running" ? now : now - (j.endedS ?? 1) * 1000
  return {
    id: jobId(j.id),
    command: j.label,
    description: j.label,
    cwd: "/tmp",
    runnerPid: pid(100),
    timeoutMs: 600_000,
    spawnedAt: new Date(end - j.ranS * 1000).toISOString(),
    status: statusOf(j, now),
    logPath: `/tmp/${j.id}.log`,
    statusPath: `/tmp/${j.id}.status.json`,
  }
}

/** The activity of a scene job at `now`. */
export function sceneActivity(j: SceneJob, now = PREVIEW_NOW): Activity {
  return {
    lastGrowthAt: now - (j.silentS ?? 0) * 1000,
    size: j.raw.length,
    tail: summarizeTail(j.raw, false),
  }
}

/** Render one scene as ANSI text, at `nowMs` (default {@link PREVIEW_NOW}). */
export function renderScene(s: Scene, cols = 70, nowMs = PREVIEW_NOW): string | null {
  const acts = new Map(s.jobs.map((j) => [j.id, sceneActivity(j)]))
  return renderWidget(
    s.jobs.map((j) => sceneRecord(j)),
    { nowMs, cols: s.cols ?? cols, activity: (r) => acts.get(r.id) },
  )
}

/** All scenes as plain text, at `cols` (state N keeps its 50 columns). */
export function previewText(cols = 70): string {
  return SCENES.map(
    (s) => `[${s.title}]\n${stripAnsi(renderScene(s, cols) ?? "(no rows)")}\n`,
  ).join("\n")
}
