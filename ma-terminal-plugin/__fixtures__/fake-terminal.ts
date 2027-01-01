/**
 * A host for `ctx.terminal` that follows the rules of the CLI module
 * `src/ui/terminal/terminal-signals.ts`, for the codes of this plugin. The
 * plugin cannot import the CLI, so the patterns are a copy.
 *
 * It records each frame with its time. It makes no escape sequence.
 */

import type { TerminalProbe, TerminalSignals, TerminalSlot } from "../lib/host-types.ts"

const PATTERNS: ReadonlyMap<number, RegExp> = new Map([
  [0, /^[^\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/],
  [9, /^4;[0-4];(?:100|[1-9]?[0-9])$/],
  [7501, /^state=(?:idle|working|blocked|done|error|clear)(?::[a-z]{1,16}=[A-Za-z0-9_.,+/=-]*)*$/],
])
const RESETS: ReadonlyMap<number, string> = new Map([
  [9, "4;0;0"],
  [7501, "state=clear"],
  [0, ""],
])

/** One sequence that went to the terminal. */
export interface Frame {
  readonly at: number
  readonly code: number
  readonly payload: string
}

interface Slot {
  last: string | null
  written: boolean
  readonly crash: string | undefined
}

/** The fake host. */
export class FakeTerminal implements TerminalSignals {
  readonly frames: Frame[] = []
  /** Payloads that the host did not accept because of their form. */
  readonly rejected: string[] = []
  private readonly slots = new Map<number, Slot>()
  private readonly listeners = new Set<(probe: TerminalProbe) => void>()
  private attached = false
  private detached = false
  private probe: TerminalProbe | null = null

  constructor(
    private readonly now: () => number = () => 0,
    private readonly permissions: readonly number[] = [0, 9, 7501],
  ) {}

  /** True if `attach` must send a probe. */
  get wantsProbe(): boolean {
    return this.listeners.size > 0
  }

  claim(code: number, opts?: { crash?: string }): TerminalSlot | null {
    if (!this.permissions.includes(code) || this.slots.has(code)) return null
    const slot: Slot = { last: null, written: false, crash: opts?.crash }
    this.slots.set(code, slot)
    const isOwner = (): boolean => this.slots.get(code) === slot
    return {
      write: (payload) => {
        if (this.detached || !isOwner()) return false
        if (PATTERNS.get(code)?.test(payload) !== true) {
          this.rejected.push(payload)
          return false
        }
        slot.last = payload
        if (this.attached) this.push(code, slot, payload)
        return true
      },
      release: () => {
        if (!isOwner()) return
        this.reset(code, slot)
        this.slots.delete(code)
      },
    }
  }

  onProbe(listener: (probe: TerminalProbe) => void): () => void {
    this.listeners.add(listener)
    if (this.probe !== null) {
      queueMicrotask(() => {
        if (this.probe !== null && this.listeners.has(listener)) listener({ ...this.probe })
      })
    }
    return () => this.listeners.delete(listener)
  }

  /** The editor started: send the last payload of each code, then the probe. */
  attach(): void {
    this.attached = true
    for (const [code, slot] of this.slots) {
      if (slot.last !== null) this.push(code, slot, slot.last)
    }
    if (this.wantsProbe) this.probe = { settled: false, name: null, status: null }
  }

  /** The terminal answered a part of the probe. With no probe, nothing occurs. */
  reply(change: Partial<TerminalProbe>): void {
    if (this.probe === null) return
    this.probe = { ...this.probe, ...change }
    for (const listener of [...this.listeners]) listener({ ...this.probe })
  }

  /** The program ends. */
  detach(opts: { crash?: boolean } = {}): void {
    for (const code of [9, 7501, 0]) {
      const slot = this.slots.get(code)
      if (slot === undefined) continue
      const { written } = slot
      this.reset(code, slot)
      if (opts.crash === true && written && slot.crash !== undefined) {
        this.frames.push({ at: this.now(), code, payload: slot.crash })
      }
    }
    this.attached = false
    this.detached = true
  }

  /** The payloads of one code. */
  payloads(code: number): string[] {
    return this.frames.filter((frame) => frame.code === code).map((frame) => frame.payload)
  }

  private push(code: number, slot: Slot, payload: string): void {
    slot.written = true
    this.frames.push({ at: this.now(), code, payload })
  }

  private reset(code: number, slot: Slot): void {
    if (!slot.written) return
    slot.written = false
    this.frames.push({ at: this.now(), code, payload: RESETS.get(code) ?? "" })
  }
}

/** Read a status record as `<state>: <text>`, for example `done: Finished`. */
export function readStatus(payload: string): string {
  const fields = new Map(
    payload.split(":").map((field): [string, string] => {
      const at = field.indexOf("=")
      return [field.slice(0, at), field.slice(at + 1)]
    }),
  )
  const text = Buffer.from(fields.get("msg") ?? "", "base64").toString("utf8")
  return `${fields.get("state")}: ${text}`
}
