/**
 * A fixed-size byte ring: it keeps the last `capacity` bytes of a stream.
 *
 * Used for the in-memory tail of a job log (PROPOSAL 9.2 step 3c and 6.5).
 * Pure, no IO.
 *
 * @module lib/ring
 */

/** Keeps the last `capacity` bytes that were pushed. */
export class ByteRing {
  /** The most bytes the ring keeps. */
  readonly capacity: number
  private readonly buf: Uint8Array
  private start = 0
  private len = 0
  private dropped = 0

  /**
   * Make a ring.
   *
   * @param capacity - The most bytes to keep. At least 1.
   */
  constructor(capacity: number) {
    this.capacity = Math.max(1, Math.floor(capacity))
    this.buf = new Uint8Array(this.capacity)
  }

  /** The bytes in the ring. */
  get size(): number {
    return this.len
  }

  /** True when older bytes were dropped. */
  get wrapped(): boolean {
    return this.dropped > 0
  }

  /** How many bytes were dropped in total. */
  get droppedBytes(): number {
    return this.dropped
  }

  /** Add bytes at the end. The oldest bytes go when the ring is full. */
  push(data: Uint8Array): void {
    let src = data
    if (src.byteLength >= this.capacity) {
      this.dropped += this.len + src.byteLength - this.capacity
      src = src.subarray(src.byteLength - this.capacity)
      this.buf.set(src, 0)
      this.start = 0
      this.len = this.capacity
      return
    }
    const over = this.len + src.byteLength - this.capacity
    if (over > 0) {
      this.start = (this.start + over) % this.capacity
      this.len -= over
      this.dropped += over
    }
    const end = (this.start + this.len) % this.capacity
    const first = Math.min(src.byteLength, this.capacity - end)
    this.buf.set(src.subarray(0, first), end)
    if (first < src.byteLength) this.buf.set(src.subarray(first), 0)
    this.len += src.byteLength
  }

  /** A copy of the bytes in order, oldest first. */
  snapshot(): Uint8Array {
    const out = new Uint8Array(this.len)
    const first = Math.min(this.len, this.capacity - this.start)
    out.set(this.buf.subarray(this.start, this.start + first), 0)
    if (first < this.len) out.set(this.buf.subarray(0, this.len - first), first)
    return out
  }
}
