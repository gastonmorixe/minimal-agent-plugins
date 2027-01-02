/** A fake host, a fake editor and a fake clock for the tests of `flow.ts`. */
import { createFlow } from "./flow.ts"
import type { EditorKeyPayload, HistoryEditHost } from "./host-types.ts"
import { at, type Raw, reply, shortSession, typed } from "./index.fixture.ts"
import type { RewindPanelView } from "./panel-types.ts"
import type { RemovedChatInfo, RewindFailureCode, RewindResult } from "./rewind-types.ts"

type Write = NonNullable<HistoryEditHost["sessionsWrite"]>
type RewindInput = Parameters<NonNullable<Write["rewind"]>>[0]
type UndoInput = Parameters<NonNullable<Write["restoreRemovedChat"]>>[0]
type Window = Awaited<ReturnType<NonNullable<HistoryEditHost["sessions"]>["window"]>>

const SID = "3f9a1c2e"
const notUsed = (): Promise<never> => Promise.reject(new Error("the old call was used"))

/** What `rewind` and `restoreRemovedChat` do in place of the act. */
type Refusal = RewindFailureCode | "throws" | "strange" | null

/** A session, its host and its editor. `press`, `type` and `command` are the user. */
export class World {
  records: Raw[]
  removed: RemovedChatInfo[] = []
  /** Each host call and each emit, in order. */
  readonly log: string[] = []
  readonly emitted: [channel: string, payload: unknown][] = []
  readonly rewinds: RewindInput[] = []
  readonly undos: UndoInput[] = []
  readonly warnings: string[] = []
  /** The results of the act lines. */
  readonly results: unknown[] = []
  refuse: Refusal = null
  failRead = false
  /** The CLI drops the next command lines. */
  dropLines = false
  /** It runs in the stop of a turn, before the act line gets to the plugin. */
  beforeAct: (() => void) | null = null
  wish: string | undefined = "1"
  commands: string[] | null = null
  now = new Date(at("11:20")).getTime()
  facts: Partial<EditorKeyPayload> = { panel: 1, termColumns: 120, termRows: 40 }
  buffer = ""
  /** Who gets the keys of the open panel. Null with no panel. */
  keysMode: "panel" | "editor" | "none" | null = null
  /** The time between the last key and an `Enter`. Under 250 ms, an `Enter` runs no act. */
  pause = 300
  view: RewindPanelView | null = null
  hint = ""
  private running: Promise<unknown>[] = []
  private timers = new Set<{ due: number; run: () => void }>()

  readonly flow = createFlow({
    now: () => this.now,
    after: (ms, run) => {
      const timer = { due: this.now + ms, run }
      this.timers.add(timer)
      return () => this.timers.delete(timer)
    },
    env: () => ({ MINIMAL_AGENT_REWIND_UX: this.wish }),
  })

  readonly host: HistoryEditHost & { sessionsWrite: Write } = {
    sessions: {
      window: (): Promise<Window> => notUsed(),
      records: (sid: string) => {
        this.log.push("records")
        if (this.failRead) return Promise.reject(new Error("no file"))
        const meta = { model: "sample", provider: "test" }
        return Promise.resolve({ sid, meta, records: [...this.records], messages: [] } as never)
      },
    },
    sessionsWrite: {
      beginHistoryEdit: notUsed,
      commitHistoryEdit: notUsed,
      removedChats: () => Promise.resolve([...this.removed]),
      rewind: (input) => {
        this.log.push("rewind")
        this.rewinds.push(input)
        return this.act(() => this.cut(input))
      },
      restoreRemovedChat: (input) => {
        this.log.push("undo")
        this.undos.push(input)
        return this.act(() => input.removedChatId)
      },
    },
  }

  constructor(records: Raw[] = shortSession()) {
    this.records = records
  }

  private act(run: () => string): Promise<RewindResult> {
    const { refuse } = this
    if (refuse === "throws") return Promise.reject(new Error("the host broke"))
    if (refuse === "strange") return Promise.resolve({ ok: false, code: "new_code" } as never)
    if (refuse) return Promise.resolve({ ok: false, code: refuse, message: refuse })
    return Promise.resolve({ ok: true, removedChatId: run(), removedRecords: 1, liveCut: false })
  }

  private cut(input: RewindInput): string {
    const id = `${SID}-backup-0${this.removed.length + 1}`
    const from = this.records.findIndex((record) => record.id === input.targetUserId)
    const ts = new Date(this.now).toISOString()
    this.records = [
      ...this.records.slice(0, from),
      { kind: "history_edit", ts, targetUserId: input.targetUserId, backupSid: id },
    ]
    if (input.removed) {
      const { counts, ...texts } = input.removed
      const info = { removedChatId: id, backupSid: id, backupOfSid: SID, at: ts }
      this.removed.unshift({ ...info, by: "rewind", ...counts, ...texts })
    }
    return id
  }

  private readonly emit = (channel: string, payload?: unknown): void => {
    this.emitted.push([channel, payload])
    this.log.push(channel)
    const fields = payload as Raw
    if (channel === "editor.buffer.set") this.setBuffer(String(fields.text))
    if (channel === "editor.picker.set") this.view = fields.panel as RewindPanelView
    if (channel === "editor.overlay.open") this.setKeys(fields.keys as World["keysMode"])
    if (channel === "editor.overlay.close") {
      this.view = null
      this.keysMode = null
    }
    if (channel === "editor.footer.set" && fields.escHint === undefined) {
      this.hint = (fields.lines as string[]).join("\n")
    }
    if (channel === "command.run" && !this.dropLines) this.running.push(this.line(fields.line))
  }

  /** The CLI runs an act line: first the stop of the turn, then the command. */
  private async line(line: unknown): Promise<void> {
    await Promise.resolve()
    this.beforeAct?.()
    const argv = String(line).replace("/history-edit ", "")
    this.results.push(await this.flow.onCommand({ ...this.ctx, argv }, "history-edit"))
  }

  get ctx() {
    const { emit, host, commands } = this
    return {
      emit,
      host,
      agent: { sessionId: SID },
      log: { warn: (_source: string, message: string) => void this.warnings.push(message) },
      ...(commands && { listCommands: () => commands.map((name) => ({ name })) }),
    }
  }

  /** The CLI clears the editor when the panel takes the keys from it. */
  private setKeys(keys: World["keysMode"]): void {
    const before = this.keysMode
    this.keysMode = keys
    if (keys === "panel" && before === "editor") this.setBuffer("")
  }

  private setBuffer(text: string): void {
    this.buffer = text
    // The CLI tells each new text a moment later.
    this.running.push(Promise.resolve().then(() => this.flow.onBufferChanged(this.ctx, text)))
  }

  /** Press one key. The result tells if the plugin took it. */
  async press(key: string, text?: string): Promise<boolean> {
    if (key === "Enter") this.now += this.pause
    const payload: EditorKeyPayload = {
      key,
      buffer: this.buffer,
      result: {},
      ...this.facts,
      ...(text !== undefined && { text }),
    }
    this.flow.noteKey(payload)
    if (this.flow.flowOn(this.ctx)) this.flow.onKey({ ...this.ctx, payload })
    await this.settle()
    return payload.result.halt === true
  }

  async keys(...keys: string[]): Promise<void> {
    for (const key of keys) await this.press(key)
  }

  /** Open the list with a draft in the editor, after the 250 ms guard. */
  async open(draft = "my draft"): Promise<void> {
    this.buffer = draft
    await this.press("EscapeEscape")
    await this.pass(300)
  }

  /** Type in the editor. The CLI sends no key for it, only the new text. */
  async type(text: string): Promise<void> {
    this.setBuffer(text)
    await this.settle()
  }

  async command(name: "rewind" | "undo"): Promise<unknown> {
    const result = await this.flow.onCommand({ ...this.ctx, argv: "" }, name)
    await this.settle()
    return result
  }

  async turnEnd(): Promise<void> {
    await this.flow.onTurnEnd(this.ctx)
    await this.settle()
  }

  /** A new prompt with its reply, as a send does it. */
  addPrompt(id: string, text: string, time = "11:21"): void {
    this.records.push(typed(id, text, { ts: at(time) }), reply(`Done: ${text}`, { ts: at(time) }))
  }

  /** Move the clock and run each timer that is due. */
  async pass(ms: number): Promise<void> {
    this.now += ms
    for (const timer of [...this.timers]) {
      if (timer.due > this.now) continue
      this.timers.delete(timer)
      timer.run()
    }
    await this.settle()
  }

  /** Wait until no act line and no read runs. */
  async settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const waits = this.running
      this.running = []
      await Promise.all(waits)
      await Promise.resolve()
    }
  }

  channels(): string[] {
    return this.emitted.map(([channel]) => channel)
  }

  count(name: string): number {
    return this.log.filter((item) => item === name).length
  }
}
