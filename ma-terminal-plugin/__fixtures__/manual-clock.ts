/** A clock that moves only when a test moves it. */

import type { Clock } from "../lib/runtime.ts"

interface Timer {
  readonly due: number
  readonly fn: () => void
}

/** The manual clock. `lateMs` makes each timer fire after its time. */
export class ManualClock implements Clock {
  lateMs = 0
  private time = 0
  private readonly timers = new Set<Timer>()

  /** The number of timers that wait. */
  get active(): number {
    return this.timers.size
  }

  now(): number {
    return this.time
  }

  after(ms: number, fn: () => void): () => void {
    const timer = { due: this.time + ms + this.lateMs, fn }
    this.timers.add(timer)
    return () => this.timers.delete(timer)
  }

  /** Move the time, and fire each timer at its own time. */
  advance(ms: number): void {
    const end = this.time + ms
    for (;;) {
      const [next] = [...this.timers].filter((t) => t.due <= end).sort((a, b) => a.due - b.due)
      if (next === undefined) break
      this.timers.delete(next)
      this.time = next.due
      next.fn()
    }
    this.time = end
  }
}
