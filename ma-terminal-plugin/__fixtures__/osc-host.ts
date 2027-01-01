/**
 * A host for `ctx.terminal` with all codes of SPEC 6.1, for the tests of the
 * notifications and the directory. The plugin cannot import the CLI, so the
 * patterns are a copy of `src/ui/terminal/terminal-signals.ts`.
 *
 * `FakeTerminal` has only the codes of the status, the bar and the title.
 */

import type { TerminalProbe, TerminalSignals, TerminalSlot } from "../lib/host-types.ts"

const HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?"
const DIRECTORY = new RegExp(`^file://(?:${HOST})?/(?:[A-Za-z0-9._~/-]|%[0-9A-F]{2})*$`)
/** The progress form of code 9. A notification must never match it. */
export const PROGRESS = /^4;[0-4];(?:100|[1-9]?[0-9])$/
const KITTY =
  /^i=[A-Za-z0-9_+.-]{1,32}:d=[01]:e=1:o=unfocused:p=(?:title|body);([A-Za-z0-9+/]+={0,2})$/
const STATUS =
  /^state=(?:idle|working|blocked|done|error|clear)(?::[a-z]{1,16}=[A-Za-z0-9_.,+/=-]*)*$/
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

/** True for text that the host permits. */
export function isPlain(text: string): boolean {
  return text.isWellFormed() && !UNSAFE.test(text)
}

/** `state`, `event`, or null for a payload that the host does not accept. */
export function classify(code: number, payload: string): "state" | "event" | null {
  const size = Buffer.byteLength(`\x1b]${code};${payload}\x1b\\`, "utf8")
  if (size > 4_096 || !isPlain(payload)) return null
  switch (code) {
    case 2:
      return payload === "" ? null : "state"
    case 7:
      return DIRECTORY.test(payload) && isPlain(decodeURIComponent(payload)) ? "state" : null
    case 9:
      if (PROGRESS.test(payload)) return "state"
      return /^\p{L}/u.test(payload) ? "event" : null
    case 99: {
      const base64 = KITTY.exec(payload)?.[1]
      if (base64 === undefined) return null
      const bytes = Buffer.from(base64, "base64")
      return bytes.toString("base64") === base64 && isPlain(bytes.toString("utf8")) ? "event" : null
    }
    case 777:
      return /^notify;[^;]+;[^;]+$/.test(payload) ? "event" : null
    case 7501:
      return STATUS.test(payload) ? "state" : null
    default:
      return null
  }
}

/** One payload that went to the terminal. */
export interface Sent {
  readonly code: number
  readonly payload: string
}

/** The host. It is attached from the start, so an event goes out at once. */
export class OscHost implements TerminalSignals {
  readonly sent: Sent[] = []
  readonly rejected: Sent[] = []
  readonly claimed = new Set<number>()
  /** Payloads that the host cannot send, for example because the terminal is gone. */
  fails: (code: number, payload: string) => boolean = () => false
  private readonly listeners = new Set<(probe: TerminalProbe) => void>()
  private probe: TerminalProbe = { settled: false, name: null, status: null }

  /** `refused`: codes that a different plugin owns. */
  constructor(private readonly refused: readonly number[] = []) {}

  claim(code: number): TerminalSlot | null {
    if (this.refused.includes(code) || this.claimed.has(code)) return null
    this.claimed.add(code)
    return {
      write: (payload) => {
        if (this.fails(code, payload)) return false
        const type = this.claimed.has(code) ? classify(code, payload) : null
        ;(type === null ? this.rejected : this.sent).push({ code, payload })
        return type !== null
      },
      release: () => this.claimed.delete(code),
    }
  }

  onProbe(listener: (probe: TerminalProbe) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** The terminal answered a part of the probe. */
  reply(change: Partial<TerminalProbe>): void {
    this.probe = { ...this.probe, ...change }
    for (const listener of [...this.listeners]) listener({ ...this.probe })
  }

  payloads(code: number): string[] {
    return this.sent.filter((item) => item.code === code).map((item) => item.payload)
  }

  /** All notifications, in all forms. */
  get notifications(): Sent[] {
    return this.sent.filter(
      ({ code, payload }) => code === 99 || code === 777 || (code === 9 && !PROGRESS.test(payload)),
    )
  }
}
