/**
 * Small host process for the "host exit leaves no server" tests.
 *
 * Usage: `bun lsp-host.ts <mode> <root>`. The host drives the real hook handler
 * on `<root>/a.ts` and then ends in the way that `<mode>` names:
 *
 *  - `exit`: `process.exit` with a ready server.
 *  - `SIGTERM`, `SIGINT`: that signal to itself with a ready server (no `exit`
 *    event). Exit code 0 after 5 s when the signal does not end the host.
 *  - `owner`: two times a check and a SIGTERM, with a listener of the host that
 *    does not exit. Exit code 0 when the host saw each signal one time.
 *  - `boot`: `process.exit` while the server boots.
 *  - `disposed`: `process.exit` just after `dispose()`, before the grace time ends.
 *
 * @module plugins/diagnostics/__fixtures__/lsp-host
 */
import { join } from "node:path"

import onToolDidInvoke from "../handlers/on_tool_did_invoke.ts"
import { LspClient } from "../lib/lsp-client.ts"

import { alive, waitFor } from "./lsp-harness.ts"

const [mode, root] = process.argv.slice(2)
if (!mode || !root) throw new Error("usage: lsp-host.ts <mode> <root>")

if (mode === "disposed") {
  const client = new LspClient([join(root, "node_modules", ".bin", "tsc")], root)
  await client.whenReady()
  client.dispose()
  process.exit(0)
}

const pidLog = join(root, "fake-lsp.pids")
const file = join(root, "a.ts")
const payload = {
  tool: "Edit",
  input: { file_path: file },
  cwd: root,
  ok: true,
  filePath: file,
  findings: [],
  notes: [],
}
const check = onToolDidInvoke(payload, { cwd: root, env: {} })
if (mode === "boot") await waitFor(() => Bun.file(pidLog).size > 0)
else await check

if (mode === "owner") {
  let seen = 0
  process.on("SIGTERM", () => seen++)
  for (const round of [1, 2]) {
    if (round === 2) await onToolDidInvoke(payload, { cwd: root, env: {} })
    const pids = (await Bun.file(pidLog).text()).trim().split("\n").map(Number)
    process.kill(process.pid, "SIGTERM")
    const stopped = await waitFor(() => !pids.some(alive), 5000)
    // A signal that is raised again arrives in this time.
    await Bun.sleep(200)
    if (pids.length !== round || !stopped || seen !== round) {
      console.error(`round ${round}: ${pids.length} servers, stopped ${stopped}, saw ${seen}`)
      process.exit(1)
    }
  }
}

if (mode === "SIGTERM" || mode === "SIGINT") {
  process.kill(process.pid, mode)
  await Bun.sleep(5000)
}
process.exit(0)
