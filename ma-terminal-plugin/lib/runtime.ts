/**
 * Connects the state machine to the terminal and to the clock.
 *
 * Each event goes through {@link TerminalRuntime.send}, which calls `step` at
 * once. Then each output gets the new view and decides if it must write:
 *
 * - The status record (OSC 7501): only when it changes.
 * - The progress bar (OSC 9;4): when the state changes, and again each 5 s
 *   while the agent works or waits. Only the state controls this timer, so
 *   the bar stays also when the model sends nothing for minutes.
 * - The title (OSC 0) and the directory (OSC 7): only when they change.
 * - A notification (OSC 9, 99 or 777): one time for each result or question
 *   that the user did not see, and only in a terminal with no OSC 7501.
 *
 * At rest no timer runs. The host does the cleanup at exit, not this file.
 *
 * @module lib/runtime
 */

import { hostname } from "node:os"

import { BAR_REPEAT_MS, type BarMode, barMode, barRepeats, isWindowsTerminal } from "./bar.ts"
import { encodeDirectory } from "./directory.ts"
import { CRASH_STATUS, encodeProgress, encodeStatus, encodeTitle } from "./encode.ts"
import type { TerminalProbe, TerminalSignals, TerminalSlot } from "./host-types.ts"
import { initialFacts, step, view } from "./machine.ts"
import {
  type Alert,
  alertDelay,
  alertOf,
  encodeNotification,
  type NotificationCode,
  type NotificationRule,
  notificationId,
  notificationRule,
  notificationText,
  wantsNotifications,
} from "./notify.ts"
import type { TerminalSettings } from "./settings.ts"
import { composeTitle, folderLabel } from "./title.ts"
import type { Facts, MachineEvent, StatusState, StatusView } from "./types.ts"

/** The OSC codes that the plugin claims. */
const OSC = Object.freeze({
  /** The tab and the window. Code 2 changes only the window in iTerm2. */
  title: 0,
  directory: 7,
  /** The progress bar, and the notification text of iTerm2. */
  progress: 9,
  kittyNotification: 99,
  titledNotification: 777,
  status: 7501,
})

const NO_BAR = encodeProgress("idle")

/** The time source. Tests give a manual one. */
export interface Clock {
  /** Milliseconds from a clock that does not go back. */
  now(): number
  /** Run `fn` one time after `ms`. The result cancels it. */
  after(ms: number, fn: () => void): () => void
}

/** The real clock. Its timers do not keep the process alive. */
export const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

/** What the runtime needs. */
export interface RuntimeDeps {
  readonly terminal: TerminalSignals
  readonly settings: TerminalSettings
  readonly env: Readonly<Record<string, string | undefined>>
  /** The directory at the start of the agent. */
  readonly directory: string
  /** The home directory of the user. */
  readonly home: string
  /** The name of this computer, for OSC 7. The default is the real name. */
  readonly hostName?: string
  readonly clock?: Clock
}

/** Run a call into the host. A terminal error must never reach the agent. */
function safely<T>(call: () => T, fallback: T): T {
  try {
    return call()
  } catch {
    return fallback
  }
}

/** One OSC code. With no slot it does nothing. */
class Output {
  private last: string | null = null

  constructor(private readonly slot: TerminalSlot | null) {}

  get exists(): boolean {
    return this.slot !== null
  }

  /** True if the host accepted the payload. */
  send(payload: string): boolean {
    return safely(() => this.slot?.write(payload) === true, false)
  }

  /** Send the payload if it is not equal to the last accepted one. */
  sendChange(payload: string): void {
    if (payload !== this.last && this.send(payload)) this.last = payload
  }

  release(): void {
    safely(() => this.slot?.release(), undefined)
  }
}

/** The progress bar and its repeat timer. */
class ProgressBar {
  private mode: BarMode = "off"
  private state: StatusState = "idle"
  private sent = NO_BAR
  private cancelRepeat: (() => void) | null = null

  constructor(
    private readonly output: Output,
    private readonly clock: Clock,
  ) {}

  /** A bar that is not permitted is the same as an idle one. */
  update(mode: BarMode, state: StatusState): void {
    this.mode = mode
    const next = mode === "off" ? "idle" : state
    if (next === this.state) return
    this.state = next
    this.draw()
  }

  private draw(): void {
    this.stop()
    const payload = this.payload()
    const isEmpty = payload === NO_BAR && this.sent === NO_BAR
    if (!isEmpty && this.output.send(payload)) this.sent = payload
    if (barRepeats(this.state)) {
      this.cancelRepeat = this.clock.after(BAR_REPEAT_MS, () => this.draw())
    }
  }

  private payload(): string {
    const payload = encodeProgress(this.state)
    const mustDiffer = this.mode === "alternate" && payload === this.sent
    return mustDiffer ? encodeProgress(this.state, true) : payload
  }

  stop(): void {
    this.cancelRepeat?.()
    this.cancelRepeat = null
  }
}

/** Sends one notification for each alert that stays and that the user did not see. */
class Notifier {
  private rule: NotificationRule | null = null
  private alert: Alert | null = null
  /** The time at which the present alert started. */
  private since = 0
  /**
   * The last result and the last wait that need no notification now. An older
   * one cannot return, so one of each kind is sufficient.
   */
  private handledResult: Alert["key"] | null = null
  private handledWait: Alert["key"] | null = null
  private cancelTimer: (() => void) | null = null

  constructor(
    private readonly clock: Clock,
    private readonly notify: (rule: NotificationRule, alert: Alert) => void,
  ) {}

  /** With no rule or no alert, nothing waits. */
  update(rule: NotificationRule | null, alert: Alert | null): void {
    if (alert?.key !== this.alert?.key) this.since = this.clock.now()
    this.rule = rule
    this.alert = alert
    this.arm()
  }

  /**
   * The user is at the keyboard, so the present alert needs no notification.
   * `upcoming` is a result that shows at the end of the hold, or null.
   */
  seen(upcoming: StatusView | null): void {
    if (this.alert !== null) this.markHandled(this.alert.key)
    if (upcoming !== null) this.markHandled(upcoming)
    this.stop()
  }

  stop(): void {
    this.cancelTimer?.()
    this.cancelTimer = null
  }

  private arm(): void {
    this.stop()
    const { rule, alert } = this
    if (rule === null || alert === null || this.isHandled(alert)) return
    const due = this.since + alertDelay(rule, alert)
    const wait = Math.max(1, Math.ceil(due - this.clock.now()))
    this.cancelTimer = this.clock.after(wait, () => {
      // A timer can fire too early.
      if (this.clock.now() < due) return this.arm()
      this.cancelTimer = null
      this.markHandled(alert.key)
      this.notify(rule, alert)
    })
  }

  private isHandled({ key }: Alert): boolean {
    return key === this.handledResult || key === this.handledWait
  }

  private markHandled(key: Alert["key"]): void {
    if (typeof key === "string") this.handledWait = key
    else this.handledResult = key
  }
}

/** The status of the agent in one terminal. */
export class TerminalRuntime {
  private readonly clock: Clock
  private readonly status: Output
  private readonly progress: Output
  private readonly title: Output
  private readonly directory: Output
  /** The slot for each form of a notification. */
  private readonly notifications: Readonly<Record<NotificationCode, Output>>
  private readonly bar: ProgressBar
  private readonly notifier: Notifier
  private readonly hostName: string
  private readonly windowsTerminal: boolean
  private readonly stopProbe: () => void
  private facts: Facts = initialFacts()
  private probe: TerminalProbe = { settled: false, name: null, status: null }
  private cancelHold: (() => void) | null = null
  private sid: string | null = null
  private sessionTitle: string | null = null

  constructor(private readonly deps: RuntimeDeps) {
    const { terminal, settings, env } = deps
    const claim = (code: number, opts?: { crash: string }): TerminalSlot | null =>
      safely(() => terminal.claim(code, opts), null)
    const { signal } = settings

    this.clock = deps.clock ?? REAL_CLOCK
    this.windowsTerminal = isWindowsTerminal(env)
    this.status = new Output(
      signal === "progress" ? null : claim(OSC.status, { crash: CRASH_STATUS }),
    )
    this.progress = new Output(signal === "status" ? null : claim(OSC.progress))
    this.title = new Output(settings.title ? claim(OSC.title) : null)
    this.bar = new ProgressBar(this.progress, this.clock)

    const notifies = wantsNotifications(settings)
    this.notifications = {
      9: this.progress,
      99: new Output(notifies ? claim(OSC.kittyNotification) : null),
      777: new Output(notifies ? claim(OSC.titledNotification) : null),
    }
    this.notifier = new Notifier(this.clock, (rule, alert) => this.notify(rule, alert))

    this.hostName = deps.hostName ?? safely(hostname, "")
    // At exit the host sends the first directory again. So with no correct
    // start directory, a later one must not go out: it would stay after exit.
    const start = encodeDirectory(deps.directory, this.hostName)
    this.directory = new Output(start === null ? null : claim(OSC.directory))

    this.changeDirectory(deps.directory)
    this.showTitle()
    this.showStatus()
    // `status` must send no probe. Only the bar and the notifications need the result.
    this.stopProbe =
      signal === "status"
        ? () => {}
        : safely(
            () =>
              terminal.onProbe((probe) => {
                this.probe = probe
                this.showBar()
                this.showAlert()
              }),
            () => {},
          )
  }

  /** Apply one event. Call it synchronously: a late call can lose a result. */
  send(event: MachineEvent): void {
    if (event.type === "edit" || event.type === "submit") {
      const { holdUntil, pending } = this.facts
      this.notifier.seen(holdUntil === null ? null : (pending?.view ?? null))
    }
    const next = step(this.facts, event, this.clock.now())
    if (next === this.facts) return
    this.facts = next
    this.armHold()
    this.showStatus()
  }

  /** A session starts. Its saved title replaces the title of the old session. */
  startSession(sid: string, savedTitle: string | null): void {
    this.sid = sid
    this.sessionTitle = savedTitle
    this.showTitle()
  }

  /** A title was saved. `ownSid` is the session id while no session start came. */
  saveTitle(sid: string, title: string, ownSid: string | undefined): void {
    if (sid !== (this.sid ?? ownSid)) return
    this.sessionTitle = title
    this.showTitle()
  }

  /** The directory of the agent changed. */
  changeDirectory(path: string): void {
    const payload = encodeDirectory(path, this.hostName)
    if (payload !== null) this.directory.sendChange(payload)
  }

  /** Stop the timers and free the codes. */
  dispose(): void {
    this.cancelHold?.()
    this.cancelHold = null
    this.bar.stop()
    this.notifier.stop()
    safely(this.stopProbe, undefined)
    const { 99: kitty, 777: titled } = this.notifications
    const outputs = [this.progress, this.status, this.directory, this.title, kitty, titled]
    for (const output of outputs) output.release()
  }

  /** Send a `tick` at the end of the hold. */
  private armHold(): void {
    this.cancelHold?.()
    this.cancelHold = null
    const { holdUntil } = this.facts
    if (holdUntil === null) return
    const wait = Math.max(1, Math.ceil(holdUntil - this.clock.now()))
    this.cancelHold = this.clock.after(wait, () => {
      this.send({ type: "tick" })
      // A timer can fire too early. The tick then changed nothing.
      if (this.facts.holdUntil === holdUntil) this.armHold()
    })
  }

  private showStatus(): void {
    this.status.sendChange(encodeStatus(view(this.facts)))
    this.showBar()
    this.showAlert()
  }

  private showBar(): void {
    if (!this.progress.exists) return
    const mode = barMode(this.deps.settings.signal, this.probe, this.windowsTerminal)
    this.bar.update(mode, view(this.facts).state)
  }

  private showAlert(): void {
    const rule = wantsNotifications(this.deps.settings) ? notificationRule(this.probe) : null
    const canSend = rule !== null && this.notifications[rule.code].exists
    this.notifier.update(canSend ? rule : null, alertOf(this.facts))
  }

  private notify({ code }: NotificationRule, alert: Alert): void {
    const { env } = this.deps
    const text = notificationText(env.MINIMAL_AGENT_AGENT_NAME, alert.view.msg)
    const id = notificationId(this.sid ?? env.MINIMAL_AGENT_SESSION_ID)
    for (const payload of encodeNotification(code, text, id)) {
      // With no title frame, a body alone would show a notification with no title.
      if (!this.notifications[code].send(payload)) return
    }
  }

  private showTitle(): void {
    const { env, directory, home } = this.deps
    const title = encodeTitle(
      composeTitle({
        sessionTitle: this.sessionTitle,
        agentName: env.MINIMAL_AGENT_AGENT_NAME,
        folder: folderLabel(directory, home),
      }),
    )
    if (title !== null) this.title.sendChange(title)
  }
}
