/**
 * Test helpers around `fake-lsp-server.ts`: a temp project that holds the
 * server, the pids that it started, and a cleanup that kills them also when
 * an assertion fails.
 *
 * @module plugins/diagnostics/__fixtures__/lsp-harness
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** Behavior of the fake server. The default is a normal, fast server. */
export interface FakeServerOptions {
  /** Ignore SIGTERM, as a server in a long project load does. */
  ignoreSigterm?: boolean
  /** Never answer `initialize`. */
  hangInit?: boolean
  /** Never answer a diagnostic pull. */
  hangPull?: boolean
  /** Exit with an error on a diagnostic pull. */
  crashOnPull?: boolean
  /**
   * Hold this much resident memory. A running server obeys a change too, and
   * holds all of it before it answers a pull. Keep it at 200 or less.
   */
  allocMb?: number
}

/** A temp project with the fake server as its `tsc` 7 binary. */
export interface FakeProject {
  root: string
  /** The fake server, at `node_modules/.bin/tsc`. */
  bin: string
  /** A TypeScript file in the project. */
  file: string
  /** Change the behavior of the servers that start after this call (`allocMb`: of each server). */
  configure(options: FakeServerOptions): void
  /** The pid of each server that started, in order. */
  pids(): number[]
  /** Kill each server that is still alive and delete the project. */
  cleanup(): void
}

const SERVER = join(import.meta.dir, "fake-lsp-server.ts")

/** True while `pid` exists. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Poll `condition` until it is true. Returns false after `ms`. */
export async function waitFor(condition: () => boolean, ms = 3000): Promise<boolean> {
  const end = performance.now() + ms
  while (!condition()) {
    if (performance.now() > end) return false
    await Bun.sleep(10)
  }
  return true
}

/** Make a temp project whose `tsc` is the fake server. */
export function fakeProject(options: FakeServerOptions = {}): FakeProject {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "diag-lsp-")))
  const bin = join(root, "node_modules", ".bin", "tsc")
  const file = join(root, "a.ts")
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true })
  mkdirSync(join(root, "node_modules", "typescript"), { recursive: true })
  // `exec` keeps the pid, so the child of the client is the server itself.
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${SERVER}" "$@"\n`)
  chmodSync(bin, 0o755)
  writeFileSync(
    join(root, "node_modules", "typescript", "package.json"),
    JSON.stringify({ name: "typescript", version: "7.0.0" }),
  )
  writeFileSync(join(root, "tsconfig.json"), "{}")
  writeFileSync(file, "export const a = 1\n")
  // The rename is atomic: a running server never reads a part of the file.
  const configure = (next: FakeServerOptions): void => {
    writeFileSync(join(root, "fake-lsp.next"), JSON.stringify(next))
    renameSync(join(root, "fake-lsp.next"), join(root, "fake-lsp.json"))
  }
  configure(options)
  const pids = (): number[] => {
    const log = join(root, "fake-lsp.pids")
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(Number) : []
  }
  return {
    root,
    bin,
    file,
    configure,
    pids,
    cleanup() {
      for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL")
      rmSync(root, { recursive: true, force: true })
    },
  }
}
