/**
 * Fake LSP server for the lifecycle tests. It is a real child process.
 *
 * It reads its behavior from `fake-lsp.json` in its working directory (the
 * project root) and appends its pid to `fake-lsp.pids` there. The type
 * {@link FakeServerOptions} in `lsp-harness.ts` lists the options. It always
 * ends after 30 s, so a failed test cannot leave it alive for long.
 *
 * @module plugins/diagnostics/__fixtures__/fake-lsp-server
 */
import { appendFileSync, readFileSync } from "node:fs"

import type { FakeServerOptions } from "./lsp-harness.ts"

const readOptions = (): FakeServerOptions => JSON.parse(readFileSync("fake-lsp.json", "utf8"))
const options = readOptions()

setTimeout(() => process.exit(0), 30_000)
if (options.ignoreSigterm) process.on("SIGTERM", () => {})
// The pid goes to the file after the signal handler is in place.
appendFileSync("fake-lsp.pids", `${process.pid}\n`)

let held: Buffer | null = null

/**
 * Hold `allocMb` of resident memory. The non-zero fill makes each page
 * resident, and the repeated fill keeps it so: macOS compresses idle pages,
 * and `ps` does not count those.
 */
function holdMemory(): void {
  const { allocMb } = readOptions()
  if (!allocMb) return
  held ??= Buffer.allocUnsafe(allocMb * 1024 * 1024)
  held.fill(1)
}
setInterval(holdMemory, 200)

function send(message: Record<string, unknown>): void {
  const json = JSON.stringify({ jsonrpc: "2.0", ...message })
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`)
}

function onMessage(message: { id?: number; method?: string }): void {
  if (message.method === "initialize" && !options.hangInit) {
    send({ id: message.id, result: { capabilities: {} } })
  }
  if (message.method === "textDocument/diagnostic") {
    holdMemory()
    if (options.crashOnPull) process.exit(3)
    if (!options.hangPull) send({ id: message.id, result: { items: [] } })
  }
}

let input = Buffer.alloc(0)
process.stdin.on("data", (chunk: Buffer) => {
  input = Buffer.concat([input, chunk])
  while (true) {
    const headerEnd = input.indexOf("\r\n\r\n")
    if (headerEnd === -1) return
    const length = Number(/Content-Length: (\d+)/i.exec(input.toString("utf8", 0, headerEnd))?.[1])
    const start = headerEnd + 4
    if (input.length < start + length) return
    const body = input.toString("utf8", start, start + length)
    input = input.subarray(start + length)
    onMessage(JSON.parse(body))
  }
})
