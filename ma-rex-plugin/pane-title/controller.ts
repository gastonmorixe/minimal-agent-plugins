/**
 * Decides when the pane gets a name.
 *
 * The rule: read the label before each write, and write only if the label is a
 * default of Rex or a name that we wrote. Each other label belongs to the
 * user. Calls go one after the other, and only the newest waiting value stays.
 *
 * @module rex/pane-title/controller
 */

import type { RexCli, RexFailure } from "../lib/rex-cli.ts"

import { restoreAtExit } from "./exit-restore.ts"
import { isDefaultLabel } from "./label.ts"
import type { PaneNames, RecordStore } from "./record.ts"

/** The wait before the one retry when no server answered. */
const RETRY_MS = 5000

/** How many times a sync starts again because another process made the record. */
const MAX_RACES = 3

/** What the controller needs. */
export interface ControllerDeps {
  readonly cli: RexCli
  readonly store: RecordStore
  /** The block id of the pane. */
  readonly block: string
  readonly debug: (message: string) => void
  /** Add an exit listener. Default: `process.on("exit")`. */
  readonly onExit?: (listener: () => void) => void
  readonly retryMs?: number
}

interface Request {
  /** The title, or `null` for the name before our first change. */
  readonly wanted: string | null
  /** True if a retry is permitted. */
  readonly mayRetry: boolean
}

/** What we know about the pane before a call. */
interface Claim {
  readonly names: PaneNames | undefined
  /** True if a file is there, so a write must replace it. */
  readonly onDisk: boolean
}

/** Controls the name of one pane. */
export class PaneTitleController {
  private pending: Request | undefined
  private running: Promise<void> | undefined
  private names: PaneNames | undefined
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private exitArmed = false

  constructor(private readonly deps: ControllerDeps) {}

  /**
   * Give the pane this title, or its previous name with `null`. The promise
   * settles when no work is left. It never rejects.
   */
  request(wanted: string | null): Promise<void> {
    return this.enqueue({ wanted, mayRetry: true })
  }

  /** Settles when no call runs. */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  private enqueue(request: Request): Promise<void> {
    if (this.stopped) return Promise.resolve()
    clearTimeout(this.retryTimer)
    this.pending = request
    this.running ??= this.drain()
    return this.running
  }

  private async drain(): Promise<void> {
    while (this.pending !== undefined && !this.stopped) {
      const request = this.pending
      this.pending = undefined
      try {
        await this.sync(request)
      } catch (error) {
        this.deps.debug(`sync failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // In the same step as the last check of `pending`, so no request is lost.
    this.running = undefined
  }

  private async sync(request: Request): Promise<void> {
    for (let race = 0; race < MAX_RACES; race++) {
      if ((await this.syncOnce(request)) === "done") return
    }
  }

  private async syncOnce(request: Request): Promise<"done" | "raced"> {
    const { cli, store, block, debug } = this.deps
    const { wanted } = request
    const claim = this.claim()
    if (claim === null) {
      debug("another agent in this pane owns the name")
      return "done"
    }
    const { names } = claim
    if (wanted === null && names === undefined) return "done"

    const view = await cli.inspect()
    if (!view.ok) return this.failed(request, view.failure, `inspect: ${view.detail}`)
    const { label, flavor } = view.value
    const ours = names?.written.includes(label) ? names : undefined

    if (wanted === null) {
      if (ours && label !== ours.before) {
        const restored = await cli.rename(ours.before)
        if (!restored.ok)
          return this.failed(request, restored.failure, `restore: ${restored.detail}`)
      }
      this.forget()
      return "done"
    }
    if (!ours && !isDefaultLabel(label, flavor, block)) {
      debug("the user gave the pane a name")
      this.forget()
      return "done"
    }
    if (label === wanted) return "done"

    // Save the old and the new name first: after a crash between the two
    // steps, the next start still knows both.
    const before = ours ? ours.before : label
    const written = [...new Set([...(ours?.written ?? []), wanted])]
    const saved = this.save({ before, written }, claim.onDisk)
    if (saved === "exists") return "raced"
    if (saved === "failed") debug("the record cannot be written")

    const renamed = await cli.rename(wanted)
    if (!renamed.ok) return this.failed(request, renamed.failure, `rename: ${renamed.detail}`)
    this.names = { before, written: [wanted] }
    if (saved === "ok") store.replace(this.names)
    return "done"
  }

  /** Read the record, and take it from a dead owner. `null`: a live process owns it. */
  private claim(): Claim | null {
    const { store } = this.deps
    const disk = store.read()
    if (disk.kind !== "found") return { names: this.names, onDisk: disk.kind === "bad" }
    if (!store.isSelf(disk.owner)) {
      if (store.isAlive(disk.owner)) return null
      store.replace(disk.names)
    }
    this.names = disk.names
    this.armExit()
    return { names: disk.names, onDisk: true }
  }

  private save(names: PaneNames, onDisk: boolean): "ok" | "exists" | "failed" {
    const { store } = this.deps
    if (onDisk) {
      // Another process can take the record of a dead owner during our read.
      const disk = store.read()
      if (disk.kind === "found" && !store.isSelf(disk.owner)) return "exists"
    }
    const result = onDisk ? (store.replace(names) ? "ok" : "failed") : store.create(names)
    if (result === "exists") return result
    this.names = names
    this.armExit()
    return result
  }

  private forget(): void {
    if (this.names === undefined) return
    this.names = undefined
    this.deps.store.remove()
  }

  private failed(request: Request, failure: RexFailure, detail: string): "done" {
    this.deps.debug(detail)
    if (failure === "gone") {
      // Keep the record: the block can be there again at the exit or the next start.
      this.stopped = true
    } else if (failure !== "failed" && request.mayRetry && this.pending === undefined) {
      this.retryTimer = setTimeout(() => {
        void this.enqueue({ wanted: request.wanted, mayRetry: false })
      }, this.deps.retryMs ?? RETRY_MS)
      this.retryTimer.unref()
    }
    return "done"
  }

  /** From the time that we own a record, the exit must restore the name. */
  private armExit(): void {
    if (this.exitArmed) return
    this.exitArmed = true
    const onExit = this.deps.onExit ?? ((listener) => void process.on("exit", listener))
    onExit(() => {
      this.stopped = true
      try {
        restoreAtExit(this.deps.cli, this.deps.store, this.names)
      } catch {
        // An exit must not fail because of a pane name.
      }
    })
  }
}
