/**
 * Shared lifecycle of every provider that runs a PERSISTENT LSP server.
 *
 * A provider gives an {@link LspServerDefinition} (what is different for its
 * server), and this class does the rest: it boots the server lazily, reuses it
 * across edits, bounds each pull, and disposes it.
 *
 * Resilience: a {@link CircuitBreaker} guards the child. A crash/timeout
 * records a failure; once the breaker opens, checks return [] (degraded) until
 * a cooldown permits a restart trial. After too many trips the breaker goes
 * `dead` and the provider stays quiet : never a crash, never a hot restart
 * loop. A new provider (after a pool eviction) starts with a new breaker.
 *
 * Memory: a guard samples the server on a timer, from its spawn to its end,
 * and one more time when it does not answer. A server above the limit gets
 * SIGKILL and stays off ({@link LspSession}), because a restart would load the
 * same project again.
 *
 * @module plugins/diagnostics/lib/persistent-lsp-provider
 */
import { adaptLspDiagnostics } from "../adapters/lsp.ts"

import { CircuitBreaker, type CircuitBreakerOptions } from "./circuit-breaker.ts"
import { LspClient, LspTimeoutError } from "./lsp-client.ts"
import { type LspReport, LspSession } from "./lsp-session.ts"
import type { DiagnosticProvider, ProviderKind } from "./provider.ts"
import type { Finding } from "./types.ts"

/** What is different for one LSP server. */
export interface LspServerDefinition {
  /** Finding source, status label and server id. */
  id: string
  kind: ProviderKind
  /** The file paths that the server checks. */
  files: RegExp
  /** What the server checks, for the warnings: "TypeScript". */
  checks: string
  /** What to look at when the server uses too much memory. */
  memoryHint?: string
  /** Binary and arguments. */
  command: string[]
  /** ms to wait for `initialize`. Default: the {@link LspClient} default. */
  initTimeoutMs?: number
  /** ms to wait for one diagnostic pull. */
  pullTimeoutMs: number
  breaker: CircuitBreakerOptions
}

/**
 * Longest wait for the memory sample of a server that did not answer. Such a
 * server can grow by more than 1 GB in 500 ms, so the kill does not wait for a
 * slow `ps`.
 */
const LAST_SAMPLE_MS = 250

/** Race `p` against a deadline. Rejects with an {@link LspTimeoutError} on expiry. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_res, rej) => {
    timer = setTimeout(() => rej(new LspTimeoutError("pull-timeout", ms)), ms)
  })
  return Promise.race([p, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  }) as Promise<T>
}

/**
 * Diagnostic provider backed by a long-lived LSP server. Boots the server
 * lazily (sharing one boot promise across concurrent checks), pulls
 * diagnostics per file with a timeout, and wraps every interaction in a
 * {@link CircuitBreaker} so a crashing or hung server degrades the provider
 * instead of stalling every Edit/Write.
 */
export class PersistentLspProvider implements DiagnosticProvider {
  readonly id: string
  readonly kind: ProviderKind

  private client: LspClient | null = null
  private booting: Promise<LspClient> | null = null
  /** The client of {@link booting}, so that a dispose can stop it. */
  private starting: LspClient | null = null
  private disposed = false
  private readonly sampling = new Map<LspClient, Promise<number | null>>()
  private readonly breaker: CircuitBreaker

  constructor(
    private readonly server: LspServerDefinition,
    readonly root: string,
    private readonly session: LspSession = new LspSession(),
  ) {
    this.id = server.id
    this.kind = server.kind
    this.breaker = new CircuitBreaker(server.breaker)
  }

  handles(path: string): boolean {
    return this.server.files.test(path)
  }

  /** Lazily boot (or reuse) the LSP child. Honors the breaker and the memory stop. */
  private async ensureClient(): Promise<LspClient | null> {
    if (this.disposed || this.session.isOff(this)) return null
    if (!this.breaker.canAttempt()) return null
    if (this.client && !this.client.dead) return this.client
    if (this.booting) return this.booting

    this.booting = (async () => {
      const { command, initTimeoutMs } = this.server
      const client = new LspClient(command, this.root, { initTimeoutMs })
      this.starting = client
      client.onClose(() => {
        // Drop the handle so the next check reboots (subject to the breaker).
        // The breaker failure is recorded by `check`.
        if (this.client === client) this.client = null
      })
      this.watchMemory(client)
      try {
        await client.whenReady()
        if (client.dead) throw new Error("lsp client died during boot")
      } catch (err) {
        // Init failed (timeout / spawn error): stop the spawned child so it
        // doesn't orphan. Without this, repeated half-open trials would
        // accumulate zombie server processes.
        await this.stop(client, err)
        throw err
      } finally {
        this.starting = null
      }
      this.client = client
      return client
    })()

    try {
      return await this.booting
    } finally {
      this.booting = null
    }
  }

  /** Sample `client` every `checkIntervalMs`, one sample at a time, until it closes. */
  private watchMemory(client: LspClient): void {
    if (this.session.limitMb(this.id) === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = (): void => {
      if (client.dead) return
      timer = setTimeout(
        () => void this.measure(client).then(next),
        this.session.memory.checkIntervalMs,
      )
      timer.unref()
    }
    client.onClose(() => clearTimeout(timer))
    next()
  }

  /**
   * Memory of `client` in MB, or null when it is not known. Above the limit,
   * the server stops and stays off, also when the value comes after the end of
   * the server. A second call joins a sample in progress.
   */
  private measure(client: LspClient): Promise<number | null> {
    const current = this.sampling.get(client)
    if (current) return current
    const sample = this.sampleOnce(client).finally(() => this.sampling.delete(client))
    this.sampling.set(client, sample)
    return sample
  }

  private async sampleOnce(client: LspClient): Promise<number | null> {
    const limitMb = this.session.limitMb(this.id)
    if (limitMb === 0 || client.pid === undefined) return null
    let rssMb: number | null
    try {
      rssMb = await this.session.sample(client.pid)
    } catch {
      return null
    }
    if (rssMb !== null && rssMb > limitMb) {
      const { checks, memoryHint } = this.server
      this.session.turnOff(
        this,
        this.report(
          "lsp-memory",
          `${this.id} used ${rssMb} MB (limit ${limitMb} MB) for ${this.root} and was stopped. ` +
            `${checks} checks are off for this root until Minimal Agent restarts. ` +
            (memoryHint ? `${memoryHint} ` : "") +
            `To change the limit, set ${this.session.limitSetting(this.id)}.`,
          { reason: "memory-limit", rssMb, limitMb },
        ),
      )
      // After a late value, a newer server can boot or run here: stop it too.
      for (const c of new Set([client, this.starting, this.client])) c?.kill()
    }
    return rssMb
  }

  /**
   * Stop `client` after `error`. After a timeout: a memory sample, a warning and
   * SIGKILL, because a server in a long project load ignores SIGTERM.
   */
  private async stop(client: LspClient, error: unknown): Promise<void> {
    if (error instanceof LspTimeoutError && !client.dead) {
      const { reason, timeoutMs } = error
      const rssMb = await Promise.race([
        this.measure(client),
        new Promise<null>((resolve) => setTimeout(resolve, LAST_SAMPLE_MS, null)),
      ])
      // Not dead: the sample did not turn the server off.
      if (!client.dead) {
        const limitMb = this.session.limitMb(this.id)
        const memory = rssMb === null ? "" : ` at ${rssMb} MB (limit ${limitMb} MB)`
        this.session.warnOnce(
          this,
          this.report(
            "lsp-timeout",
            `${this.id} did not answer in ${timeoutMs} ms for ${this.root} and was stopped${memory}. ` +
              `It starts again after a later edit. Until it answers, ${this.server.checks} checks are missing.`,
            { reason, timeoutMs, ...(rssMb === null ? {} : { rssMb, limitMb }) },
          ),
        )
      }
      client.kill()
    }
    client.dispose()
  }

  private report(source: string, message: string, data: LspReport["data"]): LspReport {
    return { source, message, data: { server: this.id, root: this.root, ...data } }
  }

  /** Count a failure, and warn when the breaker gives up. */
  private recordFailure(): void {
    if (this.disposed || this.session.isOff(this)) return
    this.breaker.recordFailure()
    if (this.breaker.state() !== "dead") return
    this.session.warnOnce(
      this,
      this.report(
        "lsp-off",
        `${this.id} failed too many times for ${this.root}. ` +
          `${this.server.checks} checks are off for this root. ` +
          "A restart of Minimal Agent starts them again.",
        { reason: "too-many-failures" },
      ),
    )
  }

  async check(path: string, text: string): Promise<Finding[]> {
    let client: LspClient | null
    try {
      client = await this.ensureClient()
    } catch {
      this.recordFailure()
      return []
    }
    if (!client) return [] // off, or breaker open → degrade

    try {
      client.sync(path, text)
      // Bound the pull so a wedged-but-alive server records a breaker
      // failure instead of leaving the promise pending past the runner's
      // own timeout (which can't reach in here to cancel us).
      const items = await withTimeout(client.pullDiagnostics(path), this.server.pullTimeoutMs)
      this.breaker.recordSuccess()
      const recovered = `${this.id} answers again for ${this.root}. ${this.server.checks} checks are on.`
      for (const source of ["lsp-timeout", "lsp-off"]) {
        this.session.recover(this, this.report(source, recovered, {}))
      }
      return adaptLspDiagnostics(items, this.id)
    } catch (err) {
      // Drop a possibly-wedged client so the next call reboots.
      await this.stop(client, err)
      this.recordFailure()
      return []
    }
  }

  dispose(): void {
    this.disposed = true
    this.starting?.dispose()
    this.client?.dispose()
  }

  isActive(): boolean {
    return this.client !== null && !this.client.dead
  }
}
