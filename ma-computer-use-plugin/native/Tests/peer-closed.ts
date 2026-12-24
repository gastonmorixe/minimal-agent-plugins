/**
 * Checks `peerClosed` of HumanActivity.swift with the real `fetch` of Bun.
 * `test-human-activity.sh` runs it. The server is the test binary, on a test
 * socket in a temporary folder: no helper runs.
 *
 * Usage: `bun native/Tests/peer-closed.ts native/build/tests/human-activity-tests`
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { makeBunSocketFetch } from "../../lib/client.ts"

const ABORT_AFTER_MS = 300

/** Send one request. Gives the lines of the server and the result of the client. */
async function run(
  binary: string,
  abortAfterMs?: number,
): Promise<{ log: string; result: string }> {
  const dir = mkdtempSync(join(tmpdir(), "cu-peer-"))
  const sock = join(dir, "s.sock")
  const server = Bun.spawn([binary, "--peer", sock], { stdout: "pipe", timeout: 10_000 })
  const abort = new AbortController()
  let log = ""
  let result: Promise<string> = Promise.resolve("no request")
  try {
    const decoder = new TextDecoder()
    for await (const part of server.stdout) {
      const text = decoder.decode(part, { stream: true })
      log += text
      if (text.includes("ready\n")) {
        result = makeBunSocketFetch(sock)("find", { a: 1 }, { signal: abort.signal }).then(
          (r) => `status ${r.status}`,
          (e: unknown) => String(e),
        )
      }
      if (text.includes("request\n") && abortAfterMs !== undefined) {
        setTimeout(() => abort.abort(new Error("stop")), abortAfterMs)
      }
    }
    return { log: log.trim().replaceAll("\n", ", "), result: await result }
  } finally {
    server.kill()
    rmSync(dir, { recursive: true, force: true })
  }
}

const binary = process.argv[2]
if (!binary) throw new Error("usage: peer-closed.ts <test binary>")

const slow = await run(binary)
const aborted = await run(binary, ABORT_AFTER_MS)
console.log(`peerClosed, slow answer: ${slow.log}. Client: ${slow.result}`)
console.log(
  `peerClosed, abort after ${ABORT_AFTER_MS} ms: ${aborted.log}. Client: ${aborted.result}`,
)

const closedAt = Number(/closed (\d+)$/.exec(aborted.log)?.[1] ?? Number.NaN)
const ok =
  slow.log === "ready, request, open" &&
  slow.result === "status 200" &&
  closedAt >= ABORT_AFTER_MS - 50 &&
  closedAt <= ABORT_AFTER_MS + 500
if (!ok) {
  console.error("FAIL peerClosed with the fetch of Bun")
  process.exit(1)
}
