/**
 * Encoders. Each one gives the payload of a sequence: the text after
 * `ESC ] <code> ;`. The host adds the frame and examines the payload again.
 *
 * @module lib/encode
 */

import { cleanLine, cutBytes } from "./text.ts"
import type { BlockedKind, StatusState } from "./types.ts"

/** The program name in each status record. Never `minimal`. */
export const APP_ID = "minimal-agent"

/** The limit of `msg` in OSC 7501, in UTF-8 bytes before base64. */
export const MSG_MAX_BYTES = 2_048

/** The limit of an OSC 2 title, in UTF-8 bytes. */
export const TITLE_MAX_BYTES = 256

/** A status record. A `StatusView` is one. */
export interface StatusRecord {
  readonly state: StatusState
  readonly kind?: BlockedKind
  readonly msg?: string
}

/** Encode an OSC 7501 record. The key order is `state`, `kind`, `app`, `msg`. */
export function encodeStatus(record: StatusRecord): string {
  const keys = [`state=${record.state}`]
  if (record.state === "blocked" && record.kind !== undefined) keys.push(`kind=${record.kind}`)
  keys.push(`app=${APP_ID}`)
  const msg = cutBytes(cleanLine(record.msg ?? ""), MSG_MAX_BYTES)
  if (msg !== "") keys.push(`msg=${Buffer.from(msg, "utf8").toString("base64")}`)
  return keys.join(":")
}

/** The OSC 7501 record that stays after a crash. */
export const CRASH_STATUS = encodeStatus({ state: "error", msg: "Closed unexpectedly" })

/**
 * Encode an OSC 9 progress payload. `alternate` is true for each second repeat
 * in tmux, which forwards nothing when the values are equal to the last ones.
 */
export function encodeProgress(state: StatusState, alternate = false): string {
  switch (state) {
    case "working":
      return alternate ? "4;3;1" : "4;3;0"
    case "blocked":
      return alternate ? "4;4;99" : "4;4;100"
    case "error":
      return "4;2;100"
    case "idle":
    case "done":
      return "4;0;0"
  }
}

/** Encode an OSC 2 title. Null: nothing stays after the cleanup, so send nothing. */
export function encodeTitle(title: string): string | null {
  const text = cutBytes(cleanLine(title), TITLE_MAX_BYTES)
  return text === "" ? null : text
}
