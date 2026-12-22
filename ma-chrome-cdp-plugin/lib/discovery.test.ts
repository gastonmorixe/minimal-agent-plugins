import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { expect, test } from "bun:test"

import { discoverBrowser } from "./discovery.ts"
import { candidateDtapPaths } from "./profile.ts"

test("stalled HTTP discovery times out and uses the profile", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdp-test-"))
  const paths: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      paths.push(new URL(req.url).pathname)
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"))
          },
        }),
      )
    },
  })
  try {
    const port = Number(server.port)
    const file = candidateDtapPaths(home)[0]
    if (!file) throw new Error("Missing profile path")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${port}\n/devtools/browser/profile`)
    const start = performance.now()
    expect(await discoverBrowser(port, home)).toBe(
      `ws://127.0.0.1:${port}/devtools/browser/profile`,
    )
    expect(performance.now() - start).toBeGreaterThan(800)
    expect(paths).toEqual(["/json/version"])
  } finally {
    await server.stop(true)
    rmSync(home, { recursive: true, force: true })
  }
}, 4000)

test("fixed port discovery validates the endpoint and never follows redirects", async () => {
  const home = mkdtempSync(join(tmpdir(), "cdp-test-"))
  let advertised = ""
  const paths: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      paths.push(new URL(req.url).pathname)
      if (!advertised) return Response.redirect(new URL("/other", req.url).href)
      return Response.json({ webSocketDebuggerUrl: advertised })
    },
  })
  try {
    const port = Number(server.port)
    const file = candidateDtapPaths(home)[0]
    if (!file) throw new Error("Missing profile path")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${port}\n/devtools/browser/profile`)
    const base = `ws://127.0.0.1:${port}`
    const fallback = `${base}/devtools/browser/profile`
    advertised = `${base}/devtools/browser/headless`
    expect(await discoverBrowser(port, home, file)).toBe(fallback)
    expect(paths).toEqual([])
    expect(await discoverBrowser(port, home)).toBe(advertised)
    advertised = ""
    expect(await discoverBrowser(port, home)).toBe(fallback)
    expect(paths).toEqual(["/json/version", "/json/version"])
    for (const bad of [
      `ws://example.org:${port}/devtools/browser/id`,
      "ws://localhost:1/devtools/browser/id",
      `${base}/devtools/page/id`,
      `${base}/devtools/browser/id?query`,
      `${base}/devtools/browser/${"x".repeat(65536)}`,
    ]) {
      advertised = bad
      expect(await discoverBrowser(port, home)).toBe(fallback)
    }
  } finally {
    await server.stop(true)
    rmSync(home, { recursive: true })
  }
})
