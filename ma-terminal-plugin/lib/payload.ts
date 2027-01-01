/**
 * Reads event payloads. They come from other code, so each one is `unknown`.
 *
 * @module lib/payload
 */

/** The fields of a payload. A payload that is not an object has no fields. */
export function fieldsOf(payload: unknown): Readonly<Record<string, unknown>> {
  return typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {}
}
