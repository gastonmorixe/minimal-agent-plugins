/**
 * Minimal LSP client over stdio (JSON-RPC framing).
 *
 * Just enough protocol to drive a language server for "check after edit":
 * initialize, didOpen/didChange to sync the proposed buffer, and a PULL
 * `textDocument/diagnostic` request (preferred over push for an on-demand
 * check : you request exactly when you want, vs push whose timing you can't
 * know : per the LSP 3.17 pull-diagnostics guidance). Server→client requests
 * (registerCapability, configuration) are auto-acked so the server doesn't
 * stall.
 *
 * Validated against `tsc --lsp -stdio` (TS7+) and the legacy
 * `tsgo --lsp -stdio`: cold init ~220ms, then per-edit pull 2-3ms. The client
 * is transport-only : the {@link TsLspProvider} owns lifecycle, the adapter
 * owns shape.
 *
 * @module plugins/diagnostics/lib/lsp-client
 */
import { type ChildProcess, spawn } from "node:child_process"

interface PendingResolver {
  (msg: Record<string, unknown>): void
}

/** Time between SIGTERM and SIGKILL. A server that loads a large project can ignore SIGTERM. */
const KILL_GRACE_MS = 500

/** Clients whose child has not exited yet. */
const running = new Set<LspClient>()
let exitListenerInstalled = false

/**
 * SIGKILL each server that is still alive. For the end of the host process,
 * where a SIGKILL timer cannot fire.
 */
export function killRunningServers(): void {
  for (const client of running) client.killNow()
}

/** The server did not answer in time. */
export class LspTimeoutError extends Error {
  constructor(
    readonly reason: "init-timeout" | "pull-timeout",
    readonly timeoutMs: number,
  ) {
    super(`lsp ${reason}`)
  }
}

export interface LspClientOptions {
  /** ms to wait for `initialize` to resolve before failing. Default 8000. */
  initTimeoutMs?: number
}

/**
 * Minimal JSON-RPC-over-stdio LSP client for pull diagnostics: spawns the
 * server, performs the `initialize` handshake (with a timeout), tracks
 * opened documents and their versions, and correlates request ids to
 * resolvers. Implements only the slice of LSP the diagnostics plugin needs;
 * a dead or failed server flips it into a permanent failed state instead of
 * throwing on every call.
 */
export class LspClient {
  private proc: ChildProcess
  private buf = Buffer.alloc(0)
  private pending = new Map<number, PendingResolver>()
  private nextId = 1
  private opened = new Set<string>()
  private version = new Map<string, number>()
  private readyPromise: Promise<void>
  private disposed = false
  private failed = false
  private closeHandlers: (() => void)[] = []
  private killTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    cmd: string[],
    private cwd: string,
    opts: LspClientOptions = {},
  ) {
    this.proc = spawn(cmd[0], cmd.slice(1), { cwd })
    // CRASH GUARD: a ChildProcess (and its stdin Writable) is an
    // EventEmitter; an `error` with no listener is an UNCAUGHT EXCEPTION
    // that would take down the whole agent process. Spawn failure
    // (ENOENT/EMFILE) and EPIPE on a write to a just-crashed server both
    // land here. Mark the client dead and flush pending requests so
    // callers fail fast instead of hanging.
    this.proc.on("error", () => this.markFailed())
    this.proc.stdin?.on("error", () => this.markFailed())
    this.proc.on("exit", () => {
      clearTimeout(this.killTimer)
      running.delete(this)
      this.close()
    })
    running.add(this)
    if (!exitListenerInstalled) {
      exitListenerInstalled = true
      process.on("exit", killRunningServers)
    }
    this.proc.stdout?.on("data", (c: Buffer) => this.onData(c))
    this.proc.stderr?.on("data", () => {})
    this.readyPromise = this.initialize(opts.initTimeoutMs ?? 8000)
  }

  /** Mark the client unusable, fail every in-flight request and stop the child. */
  private markFailed(): void {
    this.failed = true
    // A failed spawn has no child and gives no exit event.
    if (this.proc.pid === undefined) running.delete(this)
    this.dispose()
  }

  /** Fail every in-flight request and run the close handlers, one time. */
  private close(): void {
    this.flushPending()
    for (const handler of this.closeHandlers.splice(0)) handler()
  }

  /** Resolve all pending requests with an error envelope (no hung promises). */
  private flushPending(): void {
    const waiting = [...this.pending.values()]
    this.pending.clear()
    for (const resolve of waiting) {
      resolve({ error: { message: "lsp client died" } })
    }
  }

  /** Resolves once `initialize`/`initialized` completed. Rejects on failure. */
  whenReady(): Promise<void> {
    return this.readyPromise
  }

  /** True if the child failed to spawn, exited, or was disposed. */
  get dead(): boolean {
    return (
      this.disposed || this.failed || this.proc.exitCode !== null || this.proc.signalCode !== null
    )
  }

  /** Process id of the server. Undefined when the spawn failed. */
  get pid(): number | undefined {
    return this.proc.pid
  }

  /** Register a callback for the end of the client: dispose, failure or exit of the child. */
  onClose(handler: () => void): void {
    this.closeHandlers.push(handler)
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    while (true) {
      const headerEnd = this.buf.indexOf("\r\n\r\n")
      if (headerEnd === -1) break
      const header = this.buf.subarray(0, headerEnd).toString("utf8")
      const m = header.match(/Content-Length: (\d+)/i)
      if (!m) {
        this.buf = this.buf.subarray(headerEnd + 4)
        continue
      }
      const len = Number(m[1])
      const start = headerEnd + 4
      if (this.buf.length < start + len) break
      const body = this.buf.subarray(start, start + len).toString("utf8")
      this.buf = this.buf.subarray(start + len)
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(body)
      } catch {
        continue
      }
      this.handleMessage(msg)
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const id = msg.id
    if (typeof id === "number" && this.pending.has(id)) {
      this.pending.get(id)?.(msg)
      this.pending.delete(id)
      return
    }
    // Server→client request (registerCapability, workspace/configuration):
    // ack with a null result so the server doesn't block.
    if (msg.method !== undefined && id !== undefined) {
      const idLit = typeof id === "string" ? `"${id}"` : String(id)
      this.write(`{"jsonrpc":"2.0","id":${idLit},"result":null}`)
    }
  }

  private write(json: string): void {
    if (this.dead) return
    this.proc.stdin?.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`)
  }

  private request(method: string, params: unknown): Promise<Record<string, unknown>> {
    // No answer can come from a dead server.
    if (this.dead) return Promise.resolve({ error: { message: "lsp client died" } })
    const id = this.nextId++
    this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    return new Promise((resolve) => this.pending.set(id, resolve))
  }

  private notify(method: string, params: unknown): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", method, params }))
  }

  private async initialize(timeoutMs: number): Promise<void> {
    const initPromise = this.request("initialize", {
      // (request resolves with an `error` envelope when the client dies;
      // checked below so whenReady() rejects and the breaker sees it)
      processId: process.pid,
      rootUri: `file://${this.cwd}`,
      capabilities: {
        textDocument: { diagnostic: { dynamicRegistration: true }, publishDiagnostics: {} },
      },
      workspaceFolders: [{ uri: `file://${this.cwd}`, name: "root" }],
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_res, rej) => {
      timer = setTimeout(() => rej(new LspTimeoutError("init-timeout", timeoutMs)), timeoutMs)
    })
    try {
      const res = await Promise.race([initPromise, timeout])
      if (res && typeof res === "object" && "error" in res && res.error) {
        throw new Error("lsp initialize failed: client died")
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    this.notify("initialized", {})
    // Let config-watch registration settle (tsgo registers a watcher).
    await new Promise((r) => setTimeout(r, 200))
  }

  /** Sync `text` for `path` (didOpen first time, then didChange). */
  sync(path: string, text: string): void {
    const uri = `file://${path}`
    if (!this.opened.has(uri)) {
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: languageIdFor(path), version: 1, text },
      })
      this.opened.add(uri)
      this.version.set(uri, 1)
    } else {
      const v = (this.version.get(uri) ?? 1) + 1
      this.version.set(uri, v)
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: v },
        contentChanges: [{ text }],
      })
    }
  }

  /**
   * Pull diagnostics for `path`. Returns the raw LSP `items` array.
   * Throws when the server answered with an error envelope (including the
   * synthetic `lsp client died` one from {@link flushPending}) so the
   * caller's circuit breaker sees the failure instead of a hollow `[]`.
   */
  async pullDiagnostics(path: string): Promise<unknown[]> {
    const uri = `file://${path}`
    const res = await this.request("textDocument/diagnostic", { textDocument: { uri } })
    if (res.error) {
      const errMsg = (res.error as { message?: string }).message ?? "lsp error"
      throw new Error(errMsg)
    }
    const result = res.result as { items?: unknown[] } | undefined
    return Array.isArray(result?.items) ? result.items : []
  }

  /** True while the child process exists. */
  private get childRuns(): boolean {
    return (
      this.proc.pid !== undefined && this.proc.exitCode === null && this.proc.signalCode === null
    )
  }

  /** SIGKILL the child, if it has not exited. */
  killNow(): void {
    if (this.childRuns) this.proc.kill("SIGKILL")
  }

  /** End the client and SIGKILL the server at once. For a server that hangs or grows. */
  kill(): void {
    this.killNow()
    this.disposed = true
    this.close()
  }

  /** Stop the server: SIGTERM, then SIGKILL after {@link KILL_GRACE_MS}. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.childRuns) {
      this.proc.kill()
      this.killTimer = setTimeout(() => this.killNow(), KILL_GRACE_MS)
      this.killTimer.unref()
    }
    this.close()
  }
}

/** Map a file path to its LSP language identifier. */
export function languageIdFor(path: string): string {
  if (path.endsWith(".tsx")) return "typescriptreact"
  if (path.endsWith(".jsx")) return "javascriptreact"
  if (path.endsWith(".swift")) return "swift"
  if (path.endsWith(".mm")) return "objective-cpp"
  if (/\.(h|m)$/.test(path)) return "objective-c"
  if (/\.(js|mjs|cjs)$/.test(path)) return "javascript"
  return "typescript"
}
