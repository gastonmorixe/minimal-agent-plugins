import { readFile } from "node:fs/promises"

import { resolveDtapPath } from "./profile.ts"
import { browserWsUrl, parseDevToolsActivePort } from "./protocol.ts"

const browserPath = /^\/devtools\/browser\/[A-Za-z0-9_-]+$/

async function probe(port: number): Promise<string | undefined> {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
    redirect: "error",
    signal: AbortSignal.timeout(1000),
    proxy: "",
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return undefined
  }
  const decoder = new TextDecoder()
  let text = ""
  let remaining = 65536
  for await (const chunk of response.body) {
    remaining -= chunk.byteLength
    if (remaining < 0) return undefined
    text += decoder.decode(chunk, { stream: true })
  }
  const data = JSON.parse(text + decoder.decode()) as { webSocketDebuggerUrl?: unknown }
  const url = data.webSocketDebuggerUrl
  if (typeof url !== "string") return undefined
  const match = /^ws:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(\/.*)$/.exec(url)
  if (!match || match[1] !== String(port) || !match[2] || !browserPath.test(match[2])) {
    return undefined
  }
  return browserWsUrl(port, match[2])
}

/** Resolve a fresh browser endpoint without following an advertised host. */
export async function discoverBrowser(
  port: number,
  home: string,
  override?: string,
): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid CDP_PORT")
  if (!override) {
    const url = await probe(port).catch(() => undefined)
    if (url) return url
  }
  const path = resolveDtapPath({ home, override })
  const { wsPath } = parseDevToolsActivePort(await readFile(path, "utf8"))
  if (!browserPath.test(wsPath)) throw new Error("Invalid DevToolsActivePort browser path")
  return browserWsUrl(port, wsPath)
}
