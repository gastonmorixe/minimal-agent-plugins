import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { spawnRetryDelayMs } from "./limits.ts"
import { JobService } from "./service.ts"
import { SpawnQueue, tryStart } from "./spawn-queue.ts"
import { JobStore } from "./store.ts"

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: refused`), { code })
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-jobs-queue-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe("spawn retry", () => {
  test("backoff goes from 1 s to 60 s", () => {
    expect(spawnRetryDelayMs(1)).toBe(1000)
    expect(spawnRetryDelayMs(2)).toBe(2000)
    expect(spawnRetryDelayMs(3)).toBe(4000)
    expect(spawnRetryDelayMs(7)).toBe(60_000)
    expect(spawnRetryDelayMs(100)).toBe(60_000)
  })

  test("tryStart: EAGAIN, EMFILE, ENFILE, ENOMEM retry, ENOENT does not", () => {
    for (const c of ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"]) {
      const t = tryStart(() => {
        throw errno(c)
      })
      expect(t.ok ? true : t.retry).toBe(true)
    }
    const t = tryStart(() => {
      throw errno("ENOENT")
    })
    expect(t.ok).toBe(false)
    expect(t.ok ? true : t.retry).toBe(false)
  })

  test("queued on EAGAIN, then started at a kick, FIFO", () => {
    const q = new SpawnQueue<string>({ timer: false })
    let refuse = true
    const started: string[] = []
    const start = (name: string) => () => {
      if (refuse) throw errno("EAGAIN")
      return name
    }
    const ev = { started: (h: string) => started.push(h), failed: () => undefined }
    expect(q.submit("j1", start("a"), ev).status).toBe("queued")
    expect(q.submit("j2", start("b"), ev).status).toBe("queued")
    expect(q.kick()).toBe(0)
    expect(q.list()[0]?.attempts).toBe(2)
    refuse = false
    expect(q.kick()).toBe(2)
    expect(started).toEqual(["a", "b"])
    expect(q.size).toBe(0)
  })

  test("a non-retry error at a retry fails the job", () => {
    const q = new SpawnQueue<string>({ timer: false })
    let code = "EAGAIN"
    const failed: string[] = []
    q.submit(
      "j1",
      () => {
        throw errno(code)
      },
      { started: () => undefined, failed: (e) => failed.push(e) },
    )
    code = "EACCES"
    q.kick()
    expect(failed).toEqual(["EACCES"])
    expect(q.size).toBe(0)
  })

  test("the timer retries with backoff", async () => {
    const q = new SpawnQueue<number>({ delayMs: () => 20 })
    let n = 0
    const got = new Promise<number>((resolve) => {
      q.submit(
        "j1",
        () => {
          n++
          if (n < 3) throw errno("EAGAIN")
          return n
        },
        { started: (h) => resolve(h), failed: () => undefined },
      )
    })
    expect(await got).toBe(3)
    q.dispose()
  })

  test("service: queued record, retry gives running, stop gives stopped", () => {
    const store = new JobStore(dir, "sid").open()
    const svc = new JobService(store)
    const q = new SpawnQueue<number>({ timer: false })
    const mk = () =>
      svc.create({
        tool: "Bash",
        title: "x",
        inputSummary: "x",
        cwd: dir,
        timeoutMs: null,
        spec: { kind: "process", argv: ["true"], host: "detached" },
      })
    let refuse = true
    const start = () => {
      if (refuse) throw errno("EAGAIN")
      return 123
    }
    const started: string[] = []
    const a = mk()
    const b = mk()
    expect(svc.startQueued(q, a, start, { onStarted: (_, r) => started.push(r.id) })).toBe("queued")
    expect(svc.startQueued(q, b, start, { onStarted: (_, r) => started.push(r.id) })).toBe("queued")
    expect(store.get(a.id)?.state.status).toBe("queued")
    const st = store.get(a.id)?.state
    expect(st?.status === "queued" ? st.errno : "").toBe("EAGAIN")
    const c = svc.stopQueued(q, b.id, "JobStop")
    expect(c?.status).toBe("stopped")
    expect(store.get(b.id)?.state.status).toBe("stopped")
    refuse = false
    q.kick()
    expect(started).toEqual([a.id])
    expect(store.get(a.id)?.state.status).toBe("running")
  })
})
