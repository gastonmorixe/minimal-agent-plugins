/**
 * Encodes the directory signal OSC 7. The result is the payload: the text
 * after `ESC ] 7 ;`.
 *
 * @module lib/directory
 */

import { byteLength } from "./text.ts"

/** The host permits 4,096 bytes for the full frame: `ESC ] 7 ;`, payload, `ESC \`. */
const PAYLOAD_MAX_BYTES = 4_096 - 6

const HOST_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/

/**
 * C0, DEL, C1 and direction characters. U+FFFD shows that the real name of
 * the directory was lost, so the path is false.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufffd]/

/** `%` and two uppercase digits for each UTF-8 byte. */
function percentEncode(text: string): string {
  return Buffer.from(text, "utf8").toString("hex").toUpperCase().replace(/../g, "%$&")
}

/**
 * Encode a directory as `file://HOST/PATH`. A host name that is not correct
 * becomes empty. Null: send nothing, because the path is not absolute, is too
 * long, or has a character that is not safe. A path is never cut or cleaned:
 * the result would be a different directory.
 */
export function encodeDirectory(path: string, hostName: string): string | null {
  if (!path.startsWith("/") || !path.isWellFormed() || UNSAFE.test(path)) return null
  const host = HOST_NAME.test(hostName) ? hostName : ""
  const payload = `file://${host}${path.replace(/[^A-Za-z0-9._~/-]+/g, percentEncode)}`
  return byteLength(payload) <= PAYLOAD_MAX_BYTES ? payload : null
}
