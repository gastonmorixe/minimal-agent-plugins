/**
 * What Bun does with the unix socket when a request aborts (Wave 1C). The
 * helper reads a closed socket as "the client is gone" and stops its input
 * (`peerClosed` in HumanActivity.swift). A fake server in this process gets the
 * requests: no helper runs.
 *
 * @module lib/socket-close.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdtempSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { HelperTimeoutError, makeBunSocketFetch } from "./client.ts"

/** A close later than this is not "at once". The helper checks at each event. */
const AT_ONCE_MS = 250

const RESPONSE =
  'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{"ok":true}'

let dir = ""
let sock = ""
let server: Server
let peers: Socket[] = []
/** Resolves with the request text when the server has the full request. */
let gotRequest: Promise<string>
/** Resolves with the time of the end of the stream: `recv` gives 0 at that point. */
let gotEnd: Promise<number>
let ended = false

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "cu-sock-"))
  sock = join(dir, "s.sock")
  peers = []
  ended = false
  const request = Promise.withResolvers<string>()
  const end = Promise.withResolvers<number>()
  gotRequest = request.promise
  gotEnd = end.promise
  // `allowHalfOpen`: the server does not close its side when it gets the end.
  server = createServer({ allowHalfOpen: true }, (peer) => {
    let text = ""
    peers.push(peer)
    peer.on("error", () => {})
    peer.on("data", (part) => {
      text += part.toString()
      if (text.includes("\r\n\r\n") && text.endsWith("}")) request.resolve(text)
    })
    peer.on("end", () => {
      ended = true
      end.resolve(performance.now())
    })
  })
  await new Promise<void>((resolve) => server.listen(sock, resolve))
})
afterEach(() => {
  for (const peer of peers) peer.destroy()
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

/** The time from `since` to the end of the stream, or a failure after 2 s. */
async function msToEnd(since: number): Promise<number> {
  const limit = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error("the socket stayed open for 2 s")), 2000).unref()
  })
  return (await Promise.race([gotEnd, limit])) - since
}

/** Write to the peer after its end. An error code means that it closed both sides. */
function writeAfterEnd(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const peer = peers[0]
    if (!peer) throw new Error("no peer")
    const guard = setTimeout(() => resolve(undefined), 500)
    const done = (code: string | undefined): void => {
      clearTimeout(guard)
      resolve(code)
    }
    peer.on("error", (e: NodeJS.ErrnoException) => done(e.code))
    peer.write(RESPONSE, (e) => done((e as NodeJS.ErrnoException | null | undefined)?.code))
  })
}

describe("the unix socket of a request", () => {
  test("an abort of the caller closes the full socket at once", async () => {
    const abort = new AbortController()
    const result = makeBunSocketFetch(sock)("type", { text: "x" }, { signal: abort.signal }).catch(
      (e: unknown) => e,
    )
    await gotRequest
    expect(ended).toBe(false)
    const at = performance.now()
    abort.abort(new Error("stop"))
    expect(await msToEnd(at)).toBeLessThan(AT_ONCE_MS)
    expect(((await result) as Error).message).toBe("stop")
    expect(["EPIPE", "ECONNRESET"]).toContain(String(await writeAfterEnd()))
  })

  test("the time limit of the request closes it too", async () => {
    const at = performance.now()
    const result = makeBunSocketFetch(sock)("type", { text: "x" }, { timeoutMs: 100 }).catch(
      (e: unknown) => e,
    )
    expect(await msToEnd(at)).toBeLessThan(100 + AT_ONCE_MS)
    expect(await result).toBeInstanceOf(HelperTimeoutError)
  })

  test("Bun does not close its write side while it waits for a slow answer", async () => {
    const result = makeBunSocketFetch(sock)("type", { text: "x" })
    const text = await gotRequest
    expect(text.toLowerCase()).toContain("x-timeout-ms: 30000\r\n")
    await Bun.sleep(400)
    expect(ended).toBe(false)
    peers[0]?.end(RESPONSE)
    expect(await result).toEqual({ status: 200, body: { ok: true } })
  })
})
