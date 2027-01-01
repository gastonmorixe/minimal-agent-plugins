/**
 * The rules of the notifications (SPEC 7.5): which terminal gets which form,
 * how long the status must stay, what counts as one result, and the encoders.
 *
 * A terminal that supports OSC 7501 makes its own notification. It gets none
 * from this plugin, so that one event never gives two.
 *
 * @module lib/notify
 */

import type { BarProbe } from "./bar.ts"
import { view } from "./machine.ts"
import type { TerminalSettings } from "./settings.ts"
import { cellWidth, cleanLine, cutBytes } from "./text.ts"
import type { Facts, StatusView } from "./types.ts"

/** The limits of the texts, in UTF-8 bytes. */
export const NOTIFICATION_MAX_BYTES = Object.freeze({ title: 192, body: 256 })

const PRODUCT = "Minimal Agent"

/** The OSC codes that carry a notification. */
export type NotificationCode = 9 | 99 | 777

/** How one terminal gets its notifications. */
export interface NotificationRule {
  /** The start of the XTVERSION text. */
  readonly name: string
  readonly code: NotificationCode
  /** The time that `blocked` or `error` must stay. */
  readonly attentionMs: number
  /** The time that `done` must stay. */
  readonly doneMs: number
}

/**
 * kitty and Ghostty show no notification while the user looks at the tab. The
 * other two can show one, so there `done` waits longer.
 */
const RULES: readonly NotificationRule[] = [
  { name: "kitty", code: 99, attentionMs: 6_000, doneMs: 6_000 },
  { name: "ghostty", code: 777, attentionMs: 6_000, doneMs: 6_000 },
  { name: "WezTerm", code: 777, attentionMs: 6_000, doneMs: 60_000 },
  { name: "iTerm2", code: 9, attentionMs: 6_000, doneMs: 60_000 },
]

/** True if the settings permit notifications. `signal: "status"` sends no probe. */
export function wantsNotifications(
  settings: Pick<TerminalSettings, "notifications" | "signal">,
): boolean {
  return settings.notifications === "auto" && settings.signal !== "status"
}

/** Find the rule of a terminal. Null: it gets no notification. */
export function notificationRule(probe: BarProbe): NotificationRule | null {
  const { settled, name, status } = probe
  if (!settled || name === null || status !== null) return null
  return RULES.find((rule) => name.startsWith(rule.name)) ?? null
}

/** A status that the user must know about. */
export interface Alert {
  /**
   * The identity of the result. For `done` and `error` it is the view object:
   * `step` keeps this object while the same result returns after other work.
   * For `blocked` it is the id of the first wait.
   */
  readonly key: StatusView | string
  readonly view: StatusView
}

/** The alert for these facts, or null. */
export function alertOf(facts: Facts): Alert | null {
  const shown = view(facts)
  switch (shown.state) {
    case "done":
    case "error":
      return { key: shown, view: shown }
    case "blocked": {
      const [waitId] = facts.waits.keys()
      return waitId === undefined ? null : { key: waitId, view: shown }
    }
    default:
      return null
  }
}

/** The time that an alert must stay before its notification. */
export function alertDelay(rule: NotificationRule, alert: Alert): number {
  return alert.view.state === "done" ? rule.doneMs : rule.attentionMs
}

/** The two texts of a notification. */
export interface NotificationText {
  readonly title: string
  readonly body: string
}

/** Clean and cut one text. A `;` separates fields, so it becomes a `,`. */
function field(text: string, max: number): string {
  return cutBytes(cleanLine(text).replaceAll(";", ","), max)
}

/** Make the texts. The agent name is the only text that is not fixed. */
export function notificationText(agentName: string | undefined, msg: string): NotificationText {
  const agent = cleanLine(agentName ?? "")
  const title = cellWidth(agent) === 0 ? PRODUCT : `${PRODUCT}, ${agent}`
  return {
    title: field(title, NOTIFICATION_MAX_BYTES.title),
    body: field(msg, NOTIFICATION_MAX_BYTES.body),
  }
}

/** The OSC 99 id of a session. A new notification replaces the old one. */
export function notificationId(sid: string | null | undefined): string {
  const short = (sid ?? "").slice(0, 8).replace(/[^A-Za-z0-9_+.-]/g, "")
  return short === "" ? "ma" : `ma-${short}`
}

/**
 * Encode a notification. Each item is the payload of one sequence.
 *
 * The title always starts with `Minimal Agent`. So an OSC 9 text starts with a
 * letter, and no terminal can read it as the progress sequence `9;4`.
 */
export function encodeNotification(
  code: NotificationCode,
  { title, body }: NotificationText,
  id: string,
): readonly string[] {
  const base64 = (text: string): string => Buffer.from(text, "utf8").toString("base64")
  switch (code) {
    case 9:
      return [`${title}: ${body}`]
    case 99:
      return [
        `i=${id}:d=0:e=1:o=unfocused:p=title;${base64(title)}`,
        `i=${id}:d=1:e=1:o=unfocused:p=body;${base64(body)}`,
      ]
    case 777:
      return [`notify;${title.replaceAll(";", ",")};${body.replaceAll(";", ",")}`]
  }
}
