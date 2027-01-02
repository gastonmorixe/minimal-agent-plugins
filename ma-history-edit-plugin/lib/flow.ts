/**
 * The new rewind flow: the only place with host calls and emits.
 *
 * It keeps the state, turns each key, command and hook into an event, runs
 * `step`, and does each effect. The handlers call the one flow of the process,
 * at the end of this file. A test makes its own flow with {@link createFlow}.
 */
import { copy } from "./copy.ts"
import { rewindUxOn, rewindUxWish } from "./flag.ts"
import type {
  CommandContext,
  EditorKeyPayload,
  HistoryEditHost,
  HookContext,
} from "./host-types.ts"
import { buildIndex, expectFor, stripFor, summaryFor } from "./index.ts"
import { step } from "./machine.ts"
import { HINT_MS } from "./machine-parts.ts"
import {
  closePanel,
  openPanel,
  paintHint,
  paintPanel,
  runLine,
  setEditorText,
  setEscHint,
} from "./paint.ts"
import type { RewindMarkerData } from "./panel-types.ts"
import type {
  CommittingState,
  Effect,
  Event,
  Facts,
  KeptEdits,
  RemovedChatInfo,
  RewindFailureCode,
  RewindResult,
  SessionIndex,
  State,
} from "./rewind-types.ts"
import { buildMarker, buildView } from "./view.ts"

/** The context of one `editor.key` event, with its payload. */
export interface KeyContext extends HookContext {
  payload: EditorKeyPayload
}

/** The result of a command handler. */
export type Result =
  | { kind: "none" }
  | { kind: "error"; message: string }
  | { kind: "expand"; prompt: string }

/** The clock, the timers and the environment. A test gives its own. */
export interface FlowDeps {
  now(): number
  /** Run `run` one time after `ms`. The result stops it. */
  after(ms: number, run: () => void): () => void
  env(): Record<string, string | undefined>
}

/** The load text shows when the read takes longer than this. */
const LOADING_MS = 150
/** The time between 2 reads while a turn runs and the panel is open. */
const POLL_MS = 1000
/** A read that took longer than this is too slow for the poll. */
const SLOW_READ_MS = 250
/** With no answer in this time, the list opens without the removed chats. */
const REMOVED_LIMIT_MS = 2000
/** The CLI waits 10 s at most for the end of a turn. After this time the act did not start. */
const START_LIMIT_MS = 15_000

const UNREADABLE = "The chat could not be read."
const NONE: Result = { kind: "none" }
/** A text that is only a command, or the start of its name. */
const ONE_COMMAND = /^\/\S*\s*$/
/** `commit <token> [stop] [stop-turn]` and `undo <token> [<removedChatId>] [stop-turn]`. */
const ACT_LINE =
  /^(commit|undo)\s+(\d+)(?:\s+([A-Za-z0-9-]+-backup-\d+))?((?:\s+(?:stop|stop-turn))*)$/

/** One act, from the `Enter` to the result. */
interface Act {
  /** The state at the `Enter`, with the index that the user saw. */
  state: CommittingState
  /** The typed prompts that the user saw. */
  seen: ReadonlySet<string>
  /** The CLI prints it, and the note in it goes to the model. */
  marker: RewindMarkerData
  started: boolean
}

const failure = (code: RewindFailureCode): RewindResult => ({ ok: false, code, message: code })

/** The prompt id or the `removedChatId` of an act. */
function targetOf({ from }: CommittingState): string {
  if (from.kind === "staged") return from.targetId
  return from.kind === "actions" ? from.from.selectedId : from.selectedId
}
const indexOf = ({ from }: CommittingState): SessionIndex =>
  from.kind === "list" ? from.index : from.from.index

/** The kept edits of each state. */
function keptOf(state: State): KeptEdits {
  return "kept" in state ? state.kept : keptOf(state.from)
}

/** True when the index still has the row of the act. */
function hasTarget(index: SessionIndex, act: CommittingState["act"], id: string): boolean {
  return act === "undo"
    ? index.removed.some((chat) => chat.removedChatId === id)
    : index.entries.some((entry) => entry.id === id)
}

/** The context window of the model that the session uses now, when the host knows it. */
function windowOf(
  host: HistoryEditHost,
  view: { meta: { model: string; provider?: string } | null; records: readonly unknown[] },
): number | undefined {
  const last = view.records.findLast(
    (record): record is { kind: "target_switch"; model: string; providerId?: string } =>
      (record as { kind?: unknown } | null)?.kind === "target_switch",
  )
  const model = last?.model ?? view.meta?.model
  const provider = last?.providerId ?? view.meta?.provider
  if (!model || !host.models) return undefined
  try {
    // Another provider can have another window for the same name.
    const entry = provider ? host.models.findForProvider(model, provider) : host.models.find(model)
    return entry?.capabilities.contextWindow
  } catch {
    return undefined
  }
}

class Flow {
  private state: State = { kind: "closed", kept: new Map() }
  private facts: Facts = { turnRunning: false, compacting: false, queued: 0, columns: 80, rows: 24 }
  /** The fact `panel` of the last key: 1 when the CLI draws the panel. */
  private panel: number | undefined
  private ctx: HookContext = { emit: () => {} }
  private act: Act | null = null
  /** The last text of the staged editor that the machine knows. */
  private stagedText = ""
  /** The editor text, as the last key or the last change gave it. */
  private editorText = ""
  /** The number of the newest read, and of the oldest read that is still good. */
  private reads = 0
  private oldest = 0
  private lastReadMs = 0
  private reading: Promise<void> = Promise.resolve()
  private stopPoll: (() => void) | null = null
  private stopHint: (() => void) | null = null
  private stopWatch: (() => void) | null = null
  private hasEscHint = false

  constructor(private readonly deps: FlowDeps) {}

  /** Tell if the new flow runs: the wish, the last `panel` fact, and a core with `rewind`. */
  flowOn(ctx: { host?: unknown }): boolean {
    const host = ctx.host as HistoryEditHost | undefined
    const hasRewind = typeof host?.sessionsWrite?.rewind === "function"
    return rewindUxOn({ panel: this.panel, hasRewind }, this.deps.env())
  }

  /** Keep the facts of one key. Call it for each key, before `flowOn`. */
  noteKey(key: EditorKeyPayload): void {
    this.editorText = key.buffer
    this.panel = key.panel
    this.facts = {
      ...this.facts,
      turnRunning: key.turnRunning === true,
      compacting: key.compacting === true,
      queued: key.queued ?? 0,
      columns: key.termColumns ?? this.facts.columns,
      rows: key.termRows ?? this.facts.rows,
    }
  }

  onKey(ctx: KeyContext): void {
    const { payload } = ctx
    this.use(ctx)
    if (this.state.kind === "staged" && payload.key === "Enter") {
      // The machine must know a command from a prompt that starts with `/`.
      const commands = ctx.listCommands?.().map((command) => command.name)
      if (commands) this.facts = { ...this.facts, commands }
    }
    this.giveEscHint(ctx)
    if (payload.result.halt) return
    // With no session there is no chat to go back in.
    if (this.state.kind === "closed" && !this.sid()) return
    const { key, buffer, text } = payload
    // A late `editor.buffer.changed` with this text must not clear a question.
    if (this.state.kind === "staged") this.stagedText = buffer
    this.dispatch({ type: "key", key, buffer, ...(text !== undefined && { text }) }, payload.result)
  }

  /** Give the CLI the text that it shows after the first `Esc`, one time. */
  private giveEscHint({ emit }: HookContext): void {
    if (this.hasEscHint) return
    this.hasEscHint = true
    setEscHint(emit, copy.escAgain)
  }

  /**
   * The editor text changed. In the staged editor the CLI sends no text keys,
   * so this is how the machine gets the text. In `waiting`, an empty editor
   * brings the draft back.
   */
  onBufferChanged(ctx: HookContext, text: string): void {
    this.editorText = text
    // The CLI sends no key for a letter. So the text comes before the first key.
    if (rewindUxWish(this.deps.env())) this.giveEscHint(ctx)
    const { state } = this
    if (state.kind === "staged") {
      if (text === this.stagedText) return
      this.use(ctx)
      this.stagedText = text
      this.dispatch({ type: "key", key: "Text", buffer: text })
    } else if (state.kind === "waiting" && text === "") {
      this.use(ctx)
      this.dispatch({ type: "bufferEmpty" })
      // The next command can come before the CLI tells this text.
      this.editorText = state.draft.text
    }
  }

  /** A turn ended or stopped: the file has new records. */
  async onTurnEnd(ctx: HookContext): Promise<void> {
    if (this.state.kind === "closed") return
    this.use(ctx)
    this.facts = { ...this.facts, turnRunning: false }
    await this.refresh()
  }

  async onCommand(ctx: CommandContext, name: "rewind" | "undo" | "history-edit"): Promise<Result> {
    this.use(ctx)
    const argv = ctx.argv.trim()
    if (name === "history-edit" && argv !== "") return this.runAct(argv)
    if (!this.sid()) return { kind: "error", message: "rewind needs an active session" }
    const before = this.state
    if (before.kind !== "closed" && before.kind !== "waiting") return NONE
    if (ONE_COMMAND.test(this.editorText)) {
      // The slash menu runs a command and leaves its text in the editor. The panel
      // would save that text as the draft.
      this.editorText = ""
      setEditorText(ctx.emit, "")
    }
    // The text of the command itself is not a draft. Another text is: a draft that came
    // back just before the command, or a text that the user typed after it.
    const text = ONE_COMMAND.test(this.editorText) ? "" : this.editorText
    this.dispatch({ type: "command", name: name === "undo" ? "undo" : "rewind" })
    if (before.kind === "closed" && text && this.state.kind === "loading") {
      this.state = { ...this.state, draft: { text, cursor: text.length } }
    }
    await this.reading
    return NONE
  }

  // The context

  /** Keep what this call gives. Not each handler gets the host. */
  private use(ctx: HookContext): void {
    const { emit } = ctx
    const agent = ctx.agent ?? this.ctx.agent
    const host = ctx.host ?? this.ctx.host
    const sideband = ctx.sideband ?? this.ctx.sideband
    const log = ctx.log ?? this.ctx.log
    this.ctx = {
      emit,
      ...(agent && { agent }),
      ...(host && { host }),
      ...(sideband && { sideband }),
      ...(log && { log }),
    }
  }

  private sid(): string | undefined {
    return this.ctx.agent?.sessionId || undefined
  }

  // The machine

  private dispatch(event: Event, result?: EditorKeyPayload["result"]): void {
    const before = this.state
    try {
      const done = step(before, event, this.facts, this.deps.now())
      this.state = done.state
      this.trackAct(before)
      for (const effect of done.effects) this.run(effect, result)
    } catch (error) {
      // A bug must not keep the keys. The panel closes and the draft comes back.
      this.warn("step", error)
      if (result) result.halt = true
      this.recover(before)
    }
    this.poll()
  }

  /** Start the data of an act when the state goes to `committing`, and drop it after the act. */
  private trackAct(before: State): void {
    const { state } = this
    if (state.kind !== "committing") {
      this.act = null
      this.stopWatch?.()
      this.stopWatch = null
      return
    }
    if (before.kind === "committing") return
    const typed = indexOf(state).entries.filter((entry) => entry.typed)
    this.act = {
      state,
      seen: new Set(typed.map((entry) => entry.id)),
      marker: this.marker(state),
      started: false,
    }
    const { act } = this
    // The CLI can drop the command line. Then no result comes, and the keys must work again.
    this.stopWatch = this.deps.after(START_LIMIT_MS, () => {
      if (this.act === act && !act.started) this.dispatch({ type: "result", result: null })
    })
  }

  private marker(state: CommittingState): RewindMarkerData {
    return buildMarker(state, new Date(this.deps.now()))
  }

  private warn(what: string, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error)
    this.ctx.log?.warn("rewind", `${what} failed: ${reason}`)
  }

  private recover(before: State): void {
    this.state = { kind: "closed", kept: keptOf(before) }
    this.act = null
    this.stopWatch?.()
    this.stopWatch = null
    closePanel(this.ctx.emit, "restore")
  }

  private run(effect: Effect, result?: EditorKeyPayload["result"]): void {
    const { emit } = this.ctx
    switch (effect.do) {
      case "halt":
        if (result) result.halt = true
        return
      case "overlay":
        if (effect.keys === "panel") this.clearHint()
        openPanel(emit, effect.keys)
        return
      case "close":
        closePanel(emit, effect.draft)
        return
      case "paint":
        this.paint()
        return
      case "buffer":
        this.stagedText = effect.text
        setEditorText(emit, effect.text)
        return
      case "read":
        this.reading = this.open()
        return
      case "run":
        runLine(emit, effect.line)
        return
      case "hint":
        this.hint(effect.text, effect.ms)
        return
      default:
        effect satisfies never
    }
  }

  /** Send the view. During an act, each view has the marker. */
  private paint(): void {
    const view = buildView(this.state, this.facts)
    paintPanel(this.ctx.emit, this.act ? { ...view, marker: this.act.marker } : view)
  }

  private hint(text: string, ms: number): void {
    this.clearHint()
    paintHint(this.ctx.emit, text)
    this.stopHint = this.deps.after(ms, () => this.clearHint())
  }

  private clearHint(): void {
    if (!this.stopHint) return
    this.stopHint()
    this.stopHint = null
    paintHint(this.ctx.emit, "")
  }

  // The read

  /** The removed chats, or null when the host gives an error or no answer in time. */
  private async removedChats(host: HistoryEditHost): Promise<readonly RemovedChatInfo[] | null> {
    const late = Promise.withResolvers<never>()
    const stop = this.deps.after(REMOVED_LIMIT_MS, () => late.reject(new Error("no answer")))
    try {
      const chats = host.sessionsWrite?.removedChats?.() ?? []
      return (await Promise.race([chats, late.promise])) ?? []
    } catch (error) {
      this.warn("removedChats", error)
      return null
    } finally {
      stop()
    }
  }

  /** The removed chats that the open list shows. A later read that fails must not hide them. */
  private knownRemoved(): readonly RemovedChatInfo[] | null {
    const { state } = this
    if (state.kind === "committing") return indexOf(state).removed
    if (state.kind === "list") return state.index.removed
    return "from" in state ? state.from.index.removed : null
  }

  /** Read the session one time. Null when the host cannot read it. */
  private async read(): Promise<SessionIndex | null> {
    const { host } = this.ctx
    const sid = this.sid()
    if (!host?.sessions?.records || !sid) return null
    const start = this.deps.now()
    try {
      const [view, removed] = await Promise.all([
        host.sessions.records(sid),
        // The prompts are still good when the list of the removed chats is not.
        this.removedChats(host),
      ])
      if (!view) return null
      const contextWindow = windowOf(host, view)
      const index = buildIndex(view.records, removed ?? this.knownRemoved() ?? [], {
        ...(contextWindow !== undefined && { contextWindow }),
        ...(this.ctx.sideband && { sideband: this.ctx.sideband }),
      })
      return removed ? index : { ...index, removedUnread: true }
    } catch (error) {
      this.warn("records", error)
      return null
    } finally {
      this.lastReadMs = this.deps.now() - start
    }
  }

  /** The read of the load state. */
  private async open(): Promise<void> {
    const id = ++this.reads
    // A read from before this open can have the chat from before an act.
    this.oldest = id
    const stop = this.deps.after(LOADING_MS, () => {
      if (id === this.oldest) this.dispatch({ type: "timer150" })
    })
    const index = await this.read()
    stop()
    if (this.state.kind !== "loading" || id < this.oldest) return
    if (index) {
      this.deliver(id, index)
      return
    }
    // With no chat to show, the machine closes the panel. Then the hint gets the true reason.
    this.dispatch({ type: "loaded", index: buildIndex([], []) })
    this.hint(UNREADABLE, HINT_MS)
  }

  /** Read again, and show the new counts. */
  private async refresh(): Promise<void> {
    const id = ++this.reads
    const index = await this.read()
    if (index) this.deliver(id, index)
    this.poll()
  }

  /** Give an index to the machine, but never an older one after a newer one. */
  private deliver(id: number, index: SessionIndex): void {
    if (id < this.oldest) return
    this.oldest = id + 1
    this.dispatch({ type: this.state.kind === "loading" ? "loaded" : "refresh", index })
  }

  /** While a turn runs and the panel is open, read again each second. */
  private poll(): void {
    const { kind } = this.state
    const isShown = kind === "list" || kind === "actions" || kind === "staged"
    if (!isShown || !this.facts.turnRunning) {
      this.stopPoll?.()
      this.stopPoll = null
      return
    }
    if (this.stopPoll || this.lastReadMs > SLOW_READ_MS) return
    this.stopPoll = this.deps.after(POLL_MS, () => {
      this.stopPoll = null
      void this.refresh()
    })
  }

  // The act

  /** The command line of an act. A line with an old token does nothing. */
  private async runAct(argv: string): Promise<Result> {
    const line = ACT_LINE.exec(argv)
    const { state, act } = this
    if (!line || state.kind !== "committing" || !act || act.started) return NONE
    if (Number(line[2]) !== state.token || (line[1] === "undo") !== (state.act === "undo")) {
      return NONE
    }
    if (line[3] !== undefined && line[3] !== targetOf(state)) return NONE
    act.started = true
    let result: RewindResult | null = null
    try {
      result = await this.write(act)
    } catch (error) {
      // A throw is a result with no known code. The machine shows E4.
      this.warn("the act", error)
    }
    const isDone = result?.ok === true
    // A read from before the cut must not come back into the list.
    if (isDone) this.oldest = this.reads + 1
    if (result?.ok === false && result.code === "compacting") {
      // The key row tells it. The next key gives the true fact again.
      this.facts = { ...this.facts, compacting: true }
    }
    if (this.act === act) this.dispatch({ type: "result", result })
    if (!isDone) {
      // The next `Enter` must send the counts of now.
      await this.refresh()
      return NONE
    }
    return state.act === "send" ? { kind: "expand", prompt: act.state.text } : NONE
  }

  /** The host calls of one act. Null when the host cannot do it. */
  private async write(act: Act): Promise<RewindResult | null> {
    const write = this.ctx.host?.sessionsWrite
    if (!write?.rewind || !write.restoreRemovedChat || !this.sid()) return null
    const isUndo = act.state.act === "undo"
    const id = targetOf(act.state)

    if (act.state.stopping) {
      // The turn wrote records until it stopped. The user said yes to that, but not to a new prompt.
      const readId = ++this.reads
      const index = await this.read()
      if (!index) return null
      this.deliver(readId, index)
      const { state } = this
      if (state.kind !== "committing") return null
      // A turn hook can have given a newer index than this read.
      const now = indexOf(state)
      if (!hasTarget(now, state.act, id)) return failure(isUndo ? "not_found" : "target_not_found")
      if (now.entries.some((entry) => entry.typed && !act.seen.has(entry.id))) {
        return failure("changed")
      }
      act.state = state
      act.marker = this.marker(state)
      // The CLI prints the marker in the write call, so it must have the new counts before.
      this.paint()
    } else if (isUndo) {
      const chats = (await write.removedChats?.()) ?? []
      if (!chats.some((chat) => chat.removedChatId === id)) return failure("not_found")
    }

    const index = indexOf(act.state)
    const removed = summaryFor(index, id)
    const input = {
      expect: expectFor(index, id),
      removed,
      note: {
        firstRemoved: removed.counts.firstNumber,
        lastRemoved: removed.counts.lastNumber,
        filesThatStay: stripFor(index, id).files,
        // The same text as in the marker. With no text, a resume sends no note to the model.
        ...(act.marker.note !== undefined && { text: act.marker.note }),
      },
    }
    if (isUndo) return write.restoreRemovedChat({ removedChatId: id, ...input })
    const mode = act.state.act === "stop" ? "stop" : "send"
    return write.rewind({ targetUserId: id, mode, ...input })
  }
}

/** Make a flow with its own state. */
export function createFlow(deps: FlowDeps): Flow {
  return new Flow(deps)
}

/** The one flow of the process. Each handler of this plugin uses it. */
const flow = createFlow({
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
  env: () => process.env,
})

/** Tell if the new flow runs. */
export const flowOn = (ctx: { host?: unknown }): boolean => flow.flowOn(ctx)

/** Keep the facts of one key. Call it for each key, before {@link flowOn}. */
export const noteKey = (key: EditorKeyPayload): void => flow.noteKey(key)

/** Act on one key. */
export const onKey = (ctx: KeyContext): void => flow.onKey(ctx)

/** Act on a new editor text. */
export const onBufferChanged = (ctx: HookContext, text: string): void =>
  flow.onBufferChanged(ctx, text)

/** Read the chat again after a turn. */
export const onTurnEnd = (ctx: HookContext): Promise<void> => flow.onTurnEnd(ctx)

/** Run one command of this plugin. */
export const onCommand = (
  ctx: CommandContext,
  name: "rewind" | "undo" | "history-edit",
): Promise<Result> => flow.onCommand(ctx, name)
