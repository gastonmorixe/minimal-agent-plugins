import { expect, test } from "bun:test"

import { braveFactory } from "./brave.ts"

const opts = { type: "news", count: 10 } as const
const success = () => Response.json({ results: [] })

/** Advance the shared clock only when all searches have yielded. Each search chooses its own delay. */
function clock(seed: number) {
  let now = 0
  const waits: { at: number; wake: () => void }[] = []
  function tick() {
    const next = waits.sort((a, b) => a.at - b.at).shift()
    if (!next) return
    now = next.at
    next.wake()
    if (waits.length) setImmediate(tick)
  }
  return {
    now: () => now,
    random: () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2 ** 32
    },
    sleep: (ms: number) =>
      new Promise<void>((wake) => {
        waits.push({ at: now + ms, wake })
        if (waits.length === 1) setImmediate(tick)
      }),
  }
}

test("ten independent calls recover under a sliding subscription limit", async () => {
  for (const capacity of [1, 3, 10]) {
    const deps = clock(42)
    let admitted: number[] = []
    let requests = 0
    const provider = braveFactory({
      apiKey: "test",
      retryDeps: deps,
      fetch: () => {
        requests++
        const now = deps.now()
        admitted = admitted.filter((t) => t > now - 1000)
        if (admitted.length >= capacity) {
          return Response.json({ error: { code: "RATE_LIMITED" } }, { status: 429 })
        }
        admitted.push(now)
        return success()
      },
    })
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        provider.search(`q${i}`, opts, new AbortController().signal),
      ),
    )
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10)
    if (capacity === 10) expect(requests).toBe(10)
    if (capacity === 1) expect(deps.now()).toBeGreaterThanOrEqual(9000)
  }
})

test("monthly quota, credit and billing failures stop immediately and redact secrets", async () => {
  for (const [status, code] of [
    [429, "QUOTA_LIMITED"],
    [402, "CREDIT_EXHAUSTED"],
    [402, "USAGE_LIMIT_EXCEEDED"],
  ] as const) {
    let attempts = 0
    const p = braveFactory({
      apiKey: "private-key",
      retryDeps: clock(1),
      fetch: () => {
        attempts++
        return Response.json(
          { error: { code, detail: "private-key", meta: { token: "private-data" } } },
          { status },
        )
      },
    })
    const err = await p.search("q", opts, new AbortController().signal).catch((e: Error) => e)
    expect(attempts).toBe(1)
    expect(String(err)).toContain(code)
    expect(String(err)).not.toContain("private-")
    expect(err).toMatchObject({ transient: false })
  }
})

test("use the blocked organization window, not an unlimited monthly quota", async () => {
  const deps = clock(7)
  const p = braveFactory({
    apiKey: "test",
    retryDeps: deps,
    fetch: () =>
      deps.now()
        ? success()
        : new Response("", {
            status: 429,
            headers: {
              "x-ratelimit-limit": "50, 0, 100",
              "x-ratelimit-remaining": "49, 0, 0",
              "x-ratelimit-reset": "1, 100000, 3",
              "retry-after": "2",
            },
          }),
  })
  await p.search("q", opts, new AbortController().signal)
  expect(deps.now()).toBeGreaterThan(3000)
  expect(deps.now()).toBeLessThan(4000)
})

test("a persistent outage stops earlier than ordinary contention", async () => {
  let attempts = 0
  const p = braveFactory({
    apiKey: "test",
    retryDeps: clock(3),
    fetch: () => {
      attempts++
      return new Response("", { status: 503 })
    },
  })
  await expect(p.search("q", opts, new AbortController().signal)).rejects.toThrow(/503/)
  expect(attempts).toBe(3)
})
