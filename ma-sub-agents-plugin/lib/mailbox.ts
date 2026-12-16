/**
 * The sibling mailbox — an opt-in, durable, append-only coordination channel
 * shared by a lead and its workers at `<sessionsDir>/<leadSid>.mailbox.jsonl`.
 *
 * This is the typed successor to the old bash-swarm's broadcast/inbox files.
 * A worker and the lead get their unread mail by push (a turn-attachment
 * block, or a lead wake) and can also pull it with the `Mailbox` tool. The
 * push stays bounded: one block per seam, and only urgent kinds wake the
 * lead. Opt-in and bounded so a fleet does not "distract each other with
 * excessive updates" (Anthropic's failure mode).
 *
 * Pure parse/filter + a thin append/read shell.
 *
 * @module sub-agents/lib/mailbox
 */

import { randomBytes } from "node:crypto"
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

/** One mailbox message. `to: "*"` is a broadcast. */
/**
 * The message kinds that the SubAgentsMailbox `kind` param names. The field
 * stays free-form (the handler keeps any string); these are the documented
 * values, and `DEFAULT_MAIL_KIND` is the one the handler sets. The tool text
 * names exactly these (S3 M4, review J6): `steer`, `resume` and `interrupt`
 * are accepted by the code, for an old caller, and the tool text does not
 * show them. `resumed` is reserved for the audit record of a `continue`.
 */
export const MAIL_KINDS = ["note", "claim", "blocker", "handoff", "continue"] as const

/** Kinds that start a terminal sub-agent again (`resume` is the old alias). */
export const CONTINUE_KINDS: ReadonlySet<string> = new Set(["continue", "resume"])

/**
 * Reserved audit kind: the lead resumed a terminal worker with a continue
 * (S1 F11). Only the handler writes it. It is not in {@link MAIL_KINDS}, a
 * tool post with it is refused, and {@link incomingFor} skips it.
 */
export const RESUMED_KIND = "resumed"

/** The kind of a message posted with no `kind`. */
export const DEFAULT_MAIL_KIND = "note"

export interface MailMessage {
  /** Optional unique message id (added on post for deduplication). */
  readonly id?: string
  readonly ts: string
  /** Sender handle: a worker id (`"A2"`) or `"lead"`. */
  readonly from: string
  /** Recipient handle, or `"*"` for broadcast. */
  readonly to: string
  /** Free-form category. The tool text names the {@link MAIL_KINDS}; any other string is kept as it is. */
  readonly kind: string
  readonly body: string
}

/** Generate a short unique mailbox message id. */
export function makeMailId(): string {
  return `m-${randomBytes(4).toString("hex")}`
}

/** Shared durable mailbox path for one lead fleet. */
export function mailboxPathFor(sessionsDir: string, leadSid: string): string {
  return join(sessionsDir, `${leadSid}.mailbox.jsonl`)
}

/** Tolerant JSONL parse (skips blank/corrupt lines). */
export function parseMailbox(text: string): MailMessage[] {
  const out: MailMessage[] = []
  for (const line of text.split("\n")) {
    const t = line.trim()
    if (!t) continue
    try {
      const o = JSON.parse(t)
      if (
        o &&
        typeof o.from === "string" &&
        typeof o.to === "string" &&
        typeof o.body === "string"
      ) {
        out.push({
          ...(typeof o.id === "string" && o.id.length > 0 ? { id: o.id } : {}),
          ts: String(o.ts ?? ""),
          from: o.from,
          to: o.to,
          kind: String(o.kind ?? DEFAULT_MAIL_KIND),
          body: o.body,
        })
      }
    } catch {
      // skip
    }
  }
  return out
}

const SINCE_ZONE = /T\d\d:\d\d(:\d\d(\.\d+)?)?([Zz]|[+-]\d\d:\d\d)$/

/**
 * Parse the `since` of a `read` (S3 M6). Only a full ISO time with a zone is
 * valid: `Date.parse` reads a value with no zone as local time, and reads
 * some text that is not a time (`m-1`) as a date. The result is epoch ms, or
 * `undefined` for a value that is not valid. Pure.
 */
export function parseSince(value: string): number | undefined {
  if (!SINCE_ZONE.test(value)) return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * Messages visible to `me`: broadcasts, messages addressed to `me`, and `me`'s
 * own posts (so a reader sees its own thread). Optionally only those strictly
 * after `sinceMs` (epoch ms, see {@link parseSince}). The compare is numeric.
 * A message with a `ts` that does not parse is kept, not hidden. Pure.
 */
export function visibleTo(
  messages: readonly MailMessage[],
  me: string,
  sinceMs?: number,
): MailMessage[] {
  return messages.filter((m) => {
    if (sinceMs !== undefined) {
      const t = Date.parse(m.ts)
      if (!Number.isNaN(t) && t <= sinceMs) return false
    }
    return m.to === "*" || m.to === me || m.from === me
  })
}

/**
 * Incoming messages addressed to `me` (or broadcast `"*"`), excluding `me`'s own
 * posts so push notifications never echo the sender's own messages. An audit
 * record ({@link RESUMED_KIND}) is never incoming: its text is already the
 * prompt of the resumed run.
 */
export function incomingFor(messages: readonly MailMessage[], me: string): MailMessage[] {
  return messages.filter(
    (m) => (m.to === "*" || m.to === me) && m.from !== me && m.kind !== RESUMED_KIND,
  )
}

/** The fields of a fleet record that the recipient check reads. */
export interface RecipientRecord {
  readonly id: string
  /** The status kind: `queued`, `running`, `done`, `incomplete`, `failed` or `stopped`. */
  readonly status: string
}

/** The result of {@link resolveRecipient}: the stored `to`, or the error text. */
export type RecipientCheck =
  | { readonly ok: true; readonly to: string }
  | { readonly ok: false; readonly error: string }

const ACTIVE_KINDS: ReadonlySet<string> = new Set(["queued", "running"])

function unknownRecipientText(
  raw: string,
  me: string,
  records: readonly RecipientRecord[],
): string {
  const valid = ["lead", "* (each sub-agent that runs now)"].filter((v) => v.split(" ")[0] !== me)
  const others = records.filter((r) => r.id !== me)
  const active = others.filter((r) => ACTIVE_KINDS.has(r.status))
  for (const r of active) valid.push(`${r.id} (${r.status})`)
  const ended = others.length - active.length
  const more = ended > 0 ? ` ${ended} more ${ended === 1 ? "is" : "are"} done or stopped.` : ""
  const hint = /^all$/i.test(raw)
    ? " Use * for all."
    : /[,\s]/.test(raw)
      ? " One recipient per post."
      : ""
  return `Mailbox post: no recipient "${raw}". Valid: ${valid.join(", ")}.${more}${hint} Use "lead" for the lead, not its name. Nothing was posted.`
}

/**
 * Check the `to` of a post before any write (S3 M9). The valid set is `lead`,
 * `*` and each id in the fleet store, matched with no regard to case. The
 * result is the canonical form (`a3` gives `A3`, `LEAD` gives `lead`). A post
 * to the caller itself is an error. A worker post to a peer that has ended is
 * an error, because no reader gets it (a worker cannot send `continue`). The
 * lead can post to an ended worker, because it can start it again. Pure.
 */
export function resolveRecipient(
  raw: string,
  me: string,
  records: readonly RecipientRecord[],
): RecipientCheck {
  const lower = raw.toLowerCase()
  const rec = records.find((r) => r.id.toLowerCase() === lower)
  const to = lower === "lead" || lower === "*" ? lower : rec?.id
  if (to === undefined) return { ok: false, error: unknownRecipientText(raw, me, records) }
  if (to === me) {
    return {
      ok: false,
      error: `Mailbox post: you are ${me}, and you cannot post to yourself. Nothing was posted.`,
    }
  }
  if (me !== "lead" && rec && !ACTIVE_KINDS.has(rec.status)) {
    return {
      ok: false,
      error: `Mailbox post: ${rec.id} is ${rec.status} and gets no mail. Nothing was posted. To reach the lead, post to lead.`,
    }
  }
  return { ok: true, to }
}

/** Append one message (creates the file/dir as needed). */
export function postMessage(path: string, msg: MailMessage): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(msg)}\n`)
}

/** Read + parse the whole mailbox (empty when absent). */
export function readMailbox(path: string): MailMessage[] {
  if (!existsSync(path)) return []
  return parseMailbox(readFileSync(path, "utf-8"))
}

/**
 * The one identity of a message for the delivery state: the push drain, the
 * report gate, `read` and its `(new)` flag (25-delivery-state.md 4.1). An old
 * line with no id gets `ts\0from\0to`. Pure.
 */
export function mailKey(m: MailMessage): string {
  return m.id ?? `${m.ts}\0${m.from}\0${m.to}`
}

const MAX_DRAIN_BYTES = 1024 * 1024
/** Above this count of `shown` keys a drain uses the overflow rule (25 4.6). */
export const SHOWN_MAX = 256

/**
 * The delivery state of one reader of one mailbox, in memory only (W3). A line
 * is DONE when it is not for the reader, it ends at or before `offset`, or its
 * key is in `shown`. `offset` is always the start of a line.
 */
interface DeliveryState {
  offset: number
  shown: Set<string>
  broadcastFloor: number
}

const deliveryStates = new Map<string, DeliveryState>()
/** The serialized state that this process wrote last, per (path, reader). */
const lastWritten = new Map<string, string>()

function cursorKey(path: string, me: string): string {
  return `${path}\0${me}`
}

/** A reader name that can name a state file ([A-Za-z0-9_-]+, S2 4.3). */
const READER_NAME = /^[A-Za-z0-9_-]+$/

/**
 * The state file of one reader: `<sessionsDir>/<leadSid>.mailbox.cursor.<reader>.json`
 * (S2 4.3). `undefined` when the reader name cannot name a file.
 */
export function cursorFileFor(path: string, reader: string): string | undefined {
  if (!READER_NAME.test(reader)) return undefined
  const base = basename(path).replace(/\.jsonl$/i, "")
  return join(dirname(path), `${base}.cursor.${reader}.json`)
}

function emptyState(): DeliveryState {
  return { offset: 0, shown: new Set(), broadcastFloor: 0 }
}

/** Load one state from the state file. A missing, corrupt or unknown-v file is empty. */
function loadState(path: string, reader: string): DeliveryState {
  const state = emptyState()
  const file = cursorFileFor(path, reader)
  if (!file || !existsSync(file)) return state
  try {
    const o = JSON.parse(readFileSync(file, "utf-8"))
    if (!o || typeof o !== "object" || o.v !== 1) return emptyState()
    if (Number.isInteger(o.offset) && o.offset >= 0) state.offset = o.offset
    if (Number.isInteger(o.broadcastFloor) && o.broadcastFloor >= 0) {
      state.broadcastFloor = o.broadcastFloor
    }
    if (Array.isArray(o.shown)) {
      for (const k of o.shown) if (typeof k === "string") state.shown.add(k)
    }
  } catch {
    return emptyState()
  }
  return state
}

function serializeState(state: DeliveryState): string {
  const shown = state.shown.size === 0 ? [] : [...state.shown]
  const out: { v: number; offset: number; shown: string[]; broadcastFloor?: number } = {
    v: 1,
    offset: state.offset,
    shown,
  }
  if (state.broadcastFloor > 0) out.broadcastFloor = state.broadcastFloor
  return `${JSON.stringify(out)}\n`
}

function stateFor(path: string, me: string): DeliveryState {
  const key = cursorKey(path, me)
  let state = deliveryStates.get(key)
  if (!state) {
    state = loadState(path, me)
    deliveryStates.set(key, state)
  }
  return state
}

/** Reset the in-memory delivery states (for tests or cleanup). Memory only. */
export function resetMailboxCursor(path?: string, me?: string): void {
  if (!path) {
    deliveryStates.clear()
    lastWritten.clear()
    return
  }
  if (me) {
    deliveryStates.delete(cursorKey(path, me))
    lastWritten.delete(cursorKey(path, me))
    return
  }
  const prefix = `${path}\0`
  for (const key of [...deliveryStates.keys(), ...lastWritten.keys()]) {
    if (key.startsWith(prefix)) {
      deliveryStates.delete(key)
      lastWritten.delete(key)
    }
  }
}

/** One complete line of the pass range, with its byte positions. */
interface PassLine {
  readonly start: number
  readonly end: number
  readonly key: string | undefined
  /** The parsed message when the line is FOR the reader, else `undefined`. */
  readonly msg: MailMessage | undefined
}

interface Pass {
  readonly state: DeliveryState
  readonly lines: readonly PassLine[]
  /** The position after the last complete line of the range. */
  readonly endOffset: number
  /** True when the range stopped at `MAX_DRAIN_BYTES` before the file end. */
  readonly clipped: boolean
}

function readRange(path: string, offset: number, length: number): Buffer | undefined {
  try {
    const fd = openSync(path, "r")
    try {
      const raw = Buffer.alloc(length)
      const n = readSync(fd, raw, 0, length, offset)
      return raw.subarray(0, n)
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/**
 * Read the range from the state offset to the last newline (at most
 * `limit` bytes) and split it at each `0x0a`, with the byte positions of each
 * line. Changes nothing, except an offset past the file end goes to 0 (E9).
 */
function passOf(path: string, me: string, limit = MAX_DRAIN_BYTES): Pass | undefined {
  let size: number
  try {
    size = statSync(path).size
  } catch {
    return undefined
  }
  const state = stateFor(path, me)
  if (size < state.offset) {
    // The mailbox was replaced by a smaller file (E9): both go to 0, or new
    // broadcasts below the old floor would be skipped with no show.
    state.offset = 0
    state.broadcastFloor = 0
  }
  const offset = state.offset
  if (size === offset) return { state, lines: [], endOffset: offset, clipped: false }
  const length = Math.min(size - offset, limit)
  const buf = readRange(path, offset, length)
  if (!buf) return undefined
  const lines: PassLine[] = []
  let from = 0
  for (;;) {
    const nl = buf.indexOf(0x0a, from)
    if (nl < 0) break
    const [m] = parseMailbox(buf.subarray(from, nl).toString("utf-8"))
    const forMe = m !== undefined && isForReader(m, me, offset + from, state.broadcastFloor)
    lines.push({
      start: offset + from,
      end: offset + nl + 1,
      key: m ? mailKey(m) : undefined,
      msg: forMe ? m : undefined,
    })
    from = nl + 1
  }
  return { state, lines, endOffset: offset + from, clipped: size - offset > length }
}

function isUnread(line: PassLine, shown: ReadonlySet<string>): boolean {
  return line.msg !== undefined && !shown.has(line.key ?? "")
}

/**
 * True when a line is FOR the reader: `incomingFor` keeps it, and it is not a
 * `*` line that starts below `broadcastFloor` (S2 4.5, E13).
 */
function isForReader(m: MailMessage, me: string, lineStart: number, floor: number): boolean {
  if (m.to === "*" && lineStart < floor) return false
  return incomingFor([m], me).length > 0
}

/**
 * Apply the marks of `keys` to the state of a pass: `shown` gets the keys,
 * cut to the keys of the range (I3). Then `offset` moves over the leading done
 * lines (I2) and their keys leave `shown`.
 */
function applyMarks(pass: Pass, keys: Iterable<string>): void {
  const inRange = new Set<string>()
  for (const l of pass.lines) if (l.key !== undefined) inRange.add(l.key)
  const shown = new Set<string>()
  for (const k of pass.state.shown) if (inRange.has(k)) shown.add(k)
  for (const k of keys) if (inRange.has(k)) shown.add(k)
  let offset = pass.state.offset
  for (const l of pass.lines) {
    if (isUnread(l, shown)) break
    if (l.key !== undefined) shown.delete(l.key)
    offset = l.end
  }
  pass.state.offset = offset
  pass.state.shown = shown
}

/** The result of {@link peekUnreadMessages}. */
export interface UnreadPeek {
  readonly messages: MailMessage[]
  /** The position after the last complete line that the peek read. */
  readonly endOffset: number
}

/**
 * The unread messages for `me`: FOR `me` and not done (25-delivery-state.md
 * 4.1). Reads from the state offset to the last newline. Changes no state.
 */
export function peekUnreadMessages(path: string, me: string): UnreadPeek {
  const pass = passOf(path, me)
  if (!pass) return { messages: [], endOffset: 0 }
  const messages: MailMessage[] = []
  for (const l of pass.lines) if (l.msg && isUnread(l, pass.state.shown)) messages.push(l.msg)
  return { messages, endOffset: pass.endOffset }
}

/**
 * The keys of all unread messages for `me` up to the file end, with no byte
 * limit. For the `(new)` flag of `read`, which reads the whole file anyway.
 */
export function unreadMailKeys(path: string, me: string): Set<string> {
  const out = new Set<string>()
  const pass = passOf(path, me, Number.MAX_SAFE_INTEGER)
  if (!pass) return out
  for (const l of pass.lines) if (l.msg && isUnread(l, pass.state.shown)) out.add(mailKey(l.msg))
  return out
}

/**
 * Record that a model of `me` got `msgs` (rule R0: only a caller that puts the
 * text in a model input calls it, with exactly what it shows). Memory only. A
 * message outside the pass range has no effect (E11).
 */
export function markShown(path: string, me: string, msgs: readonly MailMessage[]): void {
  if (msgs.length === 0) return
  const pass = passOf(path, me)
  if (pass) applyMarks(pass, msgs.map(mailKey))
}

/** The result of {@link drainUnreadBatch}. */
export interface DrainBatch {
  readonly messages: MailMessage[]
  /** Unread messages that the overflow rule moved over with no show (25 4.6). */
  readonly passedOver: number
}

/**
 * Peek, keep the messages that `keep` accepts (default: all), mark them, and
 * return them. The filter runs before the mark, so the offset stops at the
 * first unread message that `keep` rejects. Overflow rule (25 4.6): when
 * `shown` has more than {@link SHOWN_MAX} keys, or the range was cut at the
 * byte limit, the offset moves to the end of the range and `passedOver` counts
 * the unread messages that it did not show.
 */
export function drainUnreadBatch(
  path: string,
  me: string,
  keep?: (m: MailMessage) => boolean,
): DrainBatch {
  const pass = passOf(path, me)
  if (!pass || pass.lines.length === 0) return { messages: [], passedOver: 0 }
  const unread: MailMessage[] = []
  for (const l of pass.lines) if (l.msg && isUnread(l, pass.state.shown)) unread.push(l.msg)
  const messages = keep ? unread.filter(keep) : unread
  applyMarks(pass, messages.map(mailKey))
  let passedOver = 0
  if (pass.state.shown.size > SHOWN_MAX || pass.clipped) {
    for (const l of pass.lines) if (isUnread(l, pass.state.shown)) passedOver++
    pass.state.offset = pass.endOffset
    pass.state.shown = new Set()
  }
  return { messages, passedOver }
}

/**
 * Drain the unread incoming messages for `me` (see {@link drainUnreadBatch}).
 * Fast path when idle: one `statSync` and zero file reads. Never echoes `me`'s
 * own posts. The consumers are the worker push drain, the lead urgent alert
 * (with `keep`), the report gate and `read` (by {@link markShown}). They share
 * one delivery state, so no message is shown two times or missed.
 */
export function drainUnreadMessages(
  path: string,
  me: string,
  keep?: (m: MailMessage) => boolean,
): MailMessage[] {
  return drainUnreadBatch(path, me, keep).messages
}

/** The position after the last newline of the mailbox file (0 when absent or empty). */
function endAfterLastNewline(path: string): number {
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return 0
  }
  const CHUNK = 65536
  let last = -1
  for (let pos = 0; pos < size; pos += CHUNK) {
    const buf = readRange(path, pos, Math.min(CHUNK, size - pos))
    if (!buf) break
    const idx = buf.lastIndexOf(0x0a)
    if (idx >= 0) last = pos + idx
  }
  return last + 1
}

function writeStateFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // best-effort cleanup
    }
    throw err
  }
}

/**
 * The keys of the complete lines from `from` on, up to the byte limit. Used to
 * keep `shown` to keys of lines at or after the offset (invariant I3) after a
 * merge with a state file from another process.
 */
function keysFrom(path: string, from: number): Set<string> {
  const out = new Set<string>()
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return out
  }
  if (size <= from) return out
  // The whole range is scanned, chunk by chunk: a `shown` key past one read
  // window would be dropped on commit and that mail pushed again (review
  // R3). A chunk ends at a newline, so no line is cut in two.
  const chunkBytes = 65536
  let pos = from
  while (pos < size) {
    const chunk = readRange(path, pos, Math.min(chunkBytes, size - pos))
    if (!chunk || chunk.length === 0) break
    const lastNl = chunk.lastIndexOf(0x0a)
    if (lastNl < 0) break
    let at = 0
    for (;;) {
      const nl = chunk.indexOf(0x0a, at)
      if (nl < 0 || nl > lastNl) break
      const [m] = parseMailbox(chunk.subarray(at, nl).toString("utf-8"))
      if (m) out.add(mailKey(m))
      at = nl + 1
    }
    pos += lastNl + 1
  }
  return out
}

/** True when the memory state must win over the disk state (mailbox got smaller, E9). */
function memoryWins(path: string, mem: DeliveryState, disk: DeliveryState): boolean {
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return true
  }
  return size < Math.max(mem.offset, disk.offset)
}

/**
 * Write the memory state of one reader to its state file (25-delivery-state.md
 * 4.4). It does nothing when the memory state equals the last state that this
 * process wrote. It reads the file and merges: `offset` and `broadcastFloor`
 * take the larger value, `shown` the union. When the mailbox got smaller, the
 * memory state wins. The file is a temp file and a rename. Best-effort: a
 * write error changes no state in memory.
 */
export function commitMailboxCursor(path: string, me: string): void {
  const file = cursorFileFor(path, me)
  if (!file) return
  const key = cursorKey(path, me)
  const state = deliveryStates.get(key)
  if (!state) return
  const memText = serializeState(state)
  if (lastWritten.get(key) === memText) return
  try {
    const disk = loadState(path, me)
    const merged: DeliveryState = memoryWins(path, state, disk)
      ? state
      : {
          offset: Math.max(state.offset, disk.offset),
          broadcastFloor: Math.max(state.broadcastFloor, disk.broadcastFloor),
          shown: new Set([...state.shown, ...disk.shown]),
        }
    // Invariant I3: `shown` holds only keys of lines at or after the offset.
    const inRange = keysFrom(path, merged.offset)
    for (const k of [...merged.shown]) if (!inRange.has(k)) merged.shown.delete(k)
    const text = serializeState(merged)
    writeStateFile(file, text)
    deliveryStates.set(key, merged)
    lastWritten.set(key, text)
  } catch {
    // best-effort: the next seam commits again
  }
}

/** The mode of {@link initReaderCursor}: a new worker, or a continued one. */
export interface ReaderCursorInit {
  readonly mode: "spawn" | "continue"
}

/**
 * The lead writes the state file of a reader that has no process yet (S2 4.5,
 * 25-delivery-state.md 4.3). Spawn: `offset` = the position after the last
 * newline, `shown` empty: no old mail. Continue: keep `offset` and `shown`,
 * and set `broadcastFloor` = that position. A continue with no state file
 * starts at the end, as a spawn. "End" is never the raw size: a value in the
 * middle of a line would lose that line. Best-effort.
 */
export function initReaderCursor(path: string, reader: string, opts: ReaderCursorInit): void {
  const file = cursorFileFor(path, reader)
  if (!file) return
  try {
    const end = endAfterLastNewline(path)
    const key = cursorKey(path, reader)
    const next: DeliveryState =
      opts.mode === "continue" && existsSync(file)
        ? { ...loadState(path, reader), broadcastFloor: end }
        : { offset: end, shown: new Set(), broadcastFloor: 0 }
    const text = serializeState(next)
    writeStateFile(file, text)
    // No process of `reader` runs here, so memory of this process is dropped
    // and the next caller loads the file.
    deliveryStates.delete(key)
    lastWritten.delete(key)
  } catch {
    // best-effort: no state file means the reader starts from the offset 0 rule
  }
}

/** True when a message is a steering or interrupt update that must be applied before exit. */
export function isSteeringMessage(m: MailMessage): boolean {
  return m.from === "lead" || m.kind === "steer" || m.kind === "interrupt"
}

/** The numbered lines of a mail block: `1. [NOTE from A2 (m-1)] body`. Pure. */
export function formatMailLines(messages: readonly MailMessage[]): string {
  return messages
    .map((m, i) => {
      const idPart = m.id ? ` (${m.id})` : ""
      return `${i + 1}. [${m.kind.toUpperCase()} from ${m.from}${idPart}] ${m.body}`
    })
    .join("\n")
}

/** Render pushed mailbox messages as a compact numbered block (zero bullets, zero semicolons). */
export function formatMailboxPush(me: string, messages: readonly MailMessage[]): string {
  return (
    `Mailbox update for ${me}:\n` +
    `${formatMailLines(messages)}\n` +
    `Apply these updates before continuing or calling SubAgentsReportResult.`
  )
}

/** Text block shape structurally matching core's `ContentBlock`. */
export interface MailboxTextBlock {
  readonly type: "text"
  readonly text: string
  /** Harness text mark (S2 4.2). Core keeps it and the restore does not read the text as a draft. */
  readonly sideband?: { readonly kind: string }
}

/** The sideband mark of a pushed mailbox block (S2 4.2). */
export const MAILBOX_BLOCK_SIDEBAND = { kind: "mailbox" } as const

/**
 * Create a `TurnContentDrain` that pushes unread mailbox updates into a running
 * worker between tool rounds (via core's `nextRoundContent` saveEcho drain).
 * `commit` (core `TurnContentDrain.commit`, S2 4.4) writes the delivery state
 * file after the block is in the session log.
 */
export function createWorkerMailboxDrain(
  path: string,
  me: string,
): { consumeAll: () => MailboxTextBlock[]; commit: () => void } {
  return {
    consumeAll: () => {
      // Shows all unread mail, so `drainUnreadMessages` marks all of it (R0).
      const msgs = drainUnreadMessages(path, me)
      if (msgs.length === 0) return []
      return [
        {
          type: "text",
          text: formatMailboxPush(me, msgs),
          sideband: MAILBOX_BLOCK_SIDEBAND,
        },
      ]
    },
    commit: () => commitMailboxCursor(path, me),
  }
}
