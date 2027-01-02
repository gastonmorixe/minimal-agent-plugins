/**
 * Cross-session integration test: simulate two independent sessions sharing one
 * relocated `MINIMAL_AGENT_HOME`, and assert the end-to-end behaviors that make
 * intercom work — presence discovery, derived liveness, message delivery
 * (note/ping), and the wake channel — through the real filesystem layer.
 *
 * @module integration.test
 */

import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import beat from "./handlers/beat.ts"
import { type BeatDeps, runBeat } from "./lib/beat.ts"
import { resolveThresholds } from "./lib/config.ts"
import { advanceCursor, readCursor, resetCursor } from "./lib/cursors.ts"
import type { SelfIdentity } from "./lib/identity.ts"
import { drainInbox } from "./lib/inbox.ts"
import { scanInbox } from "./lib/inbox-scan.ts"
import {
  cursorPath,
  inboxPath,
  presenceDir,
  presencePath,
  subagentsPresenceDir,
} from "./lib/paths.ts"
import { readPresenceDir, readSubagentPresenceDir, writePresence } from "./lib/presence.ts"
import { mergePresence } from "./lib/roster.ts"
import { loadRoster, type ServiceDeps, send } from "./lib/service.ts"
import { createWakeState } from "./lib/wake-policy.ts"

let home: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "intercom-e2e-"))
  env = { MINIMAL_AGENT_HOME: home }
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

const HOST = "test-host"

function ident(sid: string, pid: number): SelfIdentity {
  return {
    sid,
    short: sid.slice(0, 6),
    pid,
    host: HOST,
    model: "m",
    agentVersion: "0.1.0",
    computerId: `cid-${HOST}`,
  }
}

/** A beat harness for one session against the shared temp home. */
function beatFor(
  self: SelfIdentity,
  nowMs: number,
  aliveByPid: (pid: number) => boolean,
  teams?: readonly string[],
): BeatDeps {
  return {
    self,
    state: {
      phase: "idle",
      activity: null,
      cwd: `/work/${self.short}`,
      projectRoot: `/work/${self.short}`,
      ...(teams ? { teams } : {}),
    },
    startedAt: new Date(nowMs - 60_000).toISOString(),
    nowMs,
    thresholds: resolveThresholds(env),
    probe: { now: nowMs, pidAlive: aliveByPid, host: HOST },
    publish: (rec) => writePresence(presencePath(self.sid, env), rec),
    readAllPresence: () =>
      mergePresence(
        readPresenceDir(presenceDir(env)),
        readSubagentPresenceDir(subagentsPresenceDir(env)),
      ),
    readMyCursor: () => readCursor(cursorPath(self.sid, env)),
    scanMyInbox: (cursor) => scanInbox(inboxPath(self.sid, env), cursor),
    resetMyCursor: (identity) => resetCursor(cursorPath(self.sid, env), identity),
    writeMyCursor: (c) => advanceCursor(cursorPath(self.sid, env), c),
    wakeState: createWakeState(),
    emit: () => {},
  }
}

/** Build ServiceDeps for a session against the shared temp home. */
function svc(self: SelfIdentity, nowMs: number, alive: (pid: number) => boolean): ServiceDeps {
  return {
    env,
    self,
    thresholds: resolveThresholds(env),
    now: () => nowMs,
    host: HOST,
    pidAlive: alive,
  }
}

describe("current session title in the live footer", () => {
  it("reads the active session on each beat without publishing its title", async () => {
    const sid = "aaaaaaaa-1"
    let saved: string | null = null
    const ctx = {
      packageDir: import.meta.dir,
      cwd: home,
      env: { MINIMAL_AGENT_HOME: home },
      abort: new AbortController().signal,
      stderr: process.stderr,
      tick: 1,
      agent: { sessionId: sid, pid: process.pid, model: "m", version: "0.1.0" },
      host: {
        capabilities: ["sessions:read"],
        sessions: {
          title: (target: string) => (target === sid ? saved : null),
          list: async () => ({ items: [], total: 0 }),
          meta: async () => null,
          window: async () => null,
        },
      },
    }

    expect(await beat(ctx)).toBeNull()
    saved = "Fix the footer"
    expect(await beat(ctx)).toEndWith("Fix the footer")
    saved = "Renamed session"
    expect(await beat(ctx)).toEndWith("Renamed session")
    expect(readPresenceDir(presenceDir(env))).toHaveLength(1)
    expect(readPresenceDir(presenceDir(env))[0]).not.toHaveProperty("title")
    saved = null
    expect(await beat(ctx)).toBeNull()
  })
})

describe("two sessions discover each other", () => {
  it("after both beat, each sees the other in the roster", () => {
    const a = ident("aaaaaaaa-1", 1001)
    const b = ident("bbbbbbbb-2", 1002)
    const now = Date.now()
    const alive = (pid: number) => pid === 1001 || pid === 1002

    runBeat(beatFor(a, now, alive))
    runBeat(beatFor(b, now, alive))

    const rosterFromA = loadRoster(svc(a, now + 1000, alive), { excludeSelf: true })
    expect(rosterFromA.map((r) => r.record.sid)).toContain("bbbbbbbb-2")
    expect(rosterFromA[0]?.liveness.status).toBe("online")
  })
})

describe("a session that dies is derived dead (no clean exit)", () => {
  it("stops beating + pid gone ⇒ peer classifies it dead past the stale window", () => {
    const a = ident("aaaaaaaa-1", 2001)
    const dead = ident("dddddddd-9", 2009)
    const t0 = Date.now()

    // Both beat once at t0; the doomed one never beats again and its pid dies.
    runBeat(beatFor(a, t0, () => true))
    runBeat(beatFor(dead, t0, () => true))

    // Long after the stale threshold, from A's view, with dead's pid gone.
    const later = t0 + 200_000
    const alive = (pid: number) => pid === 2001 // dead's pid 2009 is gone
    const roster = loadRoster(svc(a, later, alive), { excludeSelf: true })
    const deadRow = roster.find((r) => r.record.sid === "dddddddd-9")
    expect(deadRow?.liveness.status).toBe("dead")
  })

  it("stops beating but pid still alive ⇒ hung, not falsely online", () => {
    const a = ident("aaaaaaaa-1", 3001)
    const stuck = ident("ssssssss-8", 3008)
    const t0 = Date.now()
    runBeat(beatFor(stuck, t0, () => true))

    const later = t0 + 200_000
    const alive = () => true // stuck's pid is still around (wedged process)
    const roster = loadRoster(svc(a, later, alive), { excludeSelf: false })
    expect(roster.find((r) => r.record.sid === "ssssssss-8")?.liveness.status).toBe("hung")
  })
})

describe("message delivery between sessions", () => {
  it("a note from A lands in B's inbox and is drained once", () => {
    const a = ident("aaaaaaaa-1", 4001)
    const b = ident("bbbbbbbb-2", 4002)
    const now = Date.now()
    const alive = (pid: number) => pid === 4001 || pid === 4002

    // Both present so addressing resolves.
    runBeat(beatFor(a, now, alive))
    runBeat(beatFor(b, now, alive))

    const outcome = send(svc(a, now, alive), { to: "bbbbbb", body: "hello B", kind: "message" })
    expect(outcome.delivered.map((d) => d.sid)).toEqual(["bbbbbbbb-2"])

    // B drains its inbox.
    const drain = drainInbox(inboxPath(b.sid, env), 0)
    expect(drain.fresh.length).toBe(1)
    expect(drain.fresh[0]?.body).toBe("hello B")
    expect(drain.fresh[0]?.from.short).toBe("aaaaaa")

    // Second drain from the advanced mark yields nothing (delivered once).
    expect(drainInbox(inboxPath(b.sid, env), drain.nextMark).fresh.length).toBe(0)
  })

  it("broadcast 'all' reaches every reachable peer but not self", () => {
    const a = ident("aaaaaaaa-1", 5001)
    const b = ident("bbbbbbbb-2", 5002)
    const c = ident("cccccccc-3", 5003)
    const now = Date.now()
    const alive = (pid: number) => [5001, 5002, 5003].includes(pid)

    for (const s of [a, b, c]) runBeat(beatFor(s, now, alive))

    const outcome = send(svc(a, now, alive), { to: "all", body: "hi all", kind: "message" })
    const sids = outcome.delivered.map((d) => d.sid).sort()
    expect(sids).toEqual(["bbbbbbbb-2", "cccccccc-3"])
    expect(sids).not.toContain("aaaaaaaa-1")
  })

  it("team:<id> reaches only members of that team (local membership)", () => {
    const a = ident("aaaaaaaa-1", 8001) // sender, in backend
    const b = ident("bbbbbbbb-2", 8002) // in backend
    const c = ident("cccccccc-3", 8003) // in web only
    const d = ident("dddddddd-4", 8004) // teamless
    const now = Date.now()
    const alive = (pid: number) => [8001, 8002, 8003, 8004].includes(pid)

    runBeat(beatFor(a, now, alive, ["local:backend"]))
    runBeat(beatFor(b, now, alive, ["local:backend"]))
    runBeat(beatFor(c, now, alive, ["local:web"]))
    runBeat(beatFor(d, now, alive))

    const outcome = send(svc(a, now, alive), {
      to: "team:local:backend",
      body: "backend standup",
      kind: "message",
    })
    // Only b (backend member, not self) receives it; c (web) + d (teamless) don't.
    expect(outcome.delivered.map((x) => x.sid)).toEqual(["bbbbbbbb-2"])
    expect(drainInbox(inboxPath(b.sid, env), 0).fresh[0]?.body).toBe("backend standup")
    expect(drainInbox(inboxPath(c.sid, env), 0).fresh.length).toBe(0)
    expect(drainInbox(inboxPath(d.sid, env), 0).fresh.length).toBe(0)
  })

  it("team:<id> with an invalid id is reported, not delivered", () => {
    const a = ident("aaaaaaaa-1", 8101)
    const now = Date.now()
    const alive = () => true
    runBeat(beatFor(a, now, alive, ["local:backend"]))
    const outcome = send(svc(a, now, alive), { to: "team:../escape", body: "x", kind: "message" })
    expect(outcome.delivered.length).toBe(0)
    expect(outcome.skipped[0]?.reason).toContain("invalid team id")
  })

  it("a self-send is refused", () => {
    const a = ident("aaaaaaaa-1", 6001)
    const now = Date.now()
    const alive = () => true
    runBeat(beatFor(a, now, alive))
    const outcome = send(svc(a, now, alive), { to: "aaaaaa", body: "to me", kind: "message" })
    expect(outcome.delivered.length).toBe(0)
    expect(outcome.skipped[0]?.reason).toContain("self")
  })

  it("an unknown peer is reported, not delivered", () => {
    const a = ident("aaaaaaaa-1", 7001)
    const now = Date.now()
    const alive = () => true
    runBeat(beatFor(a, now, alive))
    const outcome = send(svc(a, now, alive), { to: "zzzzzz", body: "x", kind: "message" })
    expect(outcome.delivered.length).toBe(0)
    expect(outcome.skipped[0]?.reason).toContain("no such peer")
  })
})

describe("wake channel end-to-end", () => {
  it("the heartbeat handler saves its byte position and wakes again for a replaced inbox", async () => {
    const a = ident("aaaaaaaa-1", 9001)
    const b = ident("bbbbbbbb-2", 9002)
    const now = Date.now()
    const alive = () => true
    runBeat(beatFor(a, now, alive))
    runBeat(beatFor(b, now, alive))
    const injected: string[] = []
    const ctx = {
      packageDir: import.meta.dir,
      cwd: home,
      env: { MINIMAL_AGENT_HOME: home },
      abort: new AbortController().signal,
      stderr: process.stderr,
      tick: 1,
      agent: { sessionId: b.sid, pid: process.pid, model: "m", version: "0.1.0" },
      emit: (channel: string, payload: unknown) => {
        if (channel === "prompt.inject") injected.push((payload as { text: string }).text)
      },
    }

    for (const body of ["one", "two"])
      send(svc(a, now, alive), { to: "bbbbbb", body, kind: "message" })
    await beat(ctx)
    await beat(ctx)
    expect(injected).toHaveLength(1)
    expect(readCursor(cursorPath(b.sid, env))).toMatchObject({
      woken: 2,
      pos: { scanEnd: statSync(inboxPath(b.sid, env)).size, scanCount: 2 },
    })

    rmSync(inboxPath(b.sid, env))
    send(svc(a, now, alive), { to: "bbbbbb", body: "fresh start", kind: "message" })
    await beat(ctx)
    expect(injected).toHaveLength(2)
    expect(injected[1]).toContain("fresh start")
  })

  it("a message into B causes B's next beat to inject a prompt", () => {
    const a = ident("aaaaaaaa-1", 8001)
    const b = ident("bbbbbbbb-2", 8002)
    const now = Date.now()
    const alive = (pid: number) => pid === 8001 || pid === 8002
    runBeat(beatFor(a, now, alive))
    runBeat(beatFor(b, now, alive))

    send(svc(a, now, alive), { to: "bbbbbb", body: "wake up", kind: "message" })

    const injected: { channel: string; payload: unknown }[] = []
    const bBeat = beatFor(b, now + 1000, alive)
    const withCapture: BeatDeps = {
      ...bBeat,
      emit: (channel, payload) => injected.push({ channel, payload }),
    }
    const res = runBeat(withCapture)

    expect(res.woke).toBe(1)
    expect(injected.length).toBe(1)
    const first = injected[0]
    if (!first) throw new Error("expected an injected message")
    expect(first.channel).toBe("prompt.inject")
    expect((first.payload as { text: string }).text).toContain("wake up")
  })
})
