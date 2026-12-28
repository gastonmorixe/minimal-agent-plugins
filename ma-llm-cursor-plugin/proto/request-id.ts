/**
 * The id of a KV request and of an interaction query. The client writes it back
 * in its reply, so a wrong id would answer a different request.
 *
 * @module llm/providers/cursor/proto/request-id
 */

import { fieldBytes, fieldVarint, readFields } from "./wire.ts"

/** AgentServerMessage fields of these requests: kv_server_message and interaction_query. */
const REQUEST_FIELDS: ReadonlySet<number> = new Set([4, 7])

/** The same, and exec_server_message: the server waits for a reply to each one. */
const WAITING_FIELDS: ReadonlySet<number> = new Set([2, ...REQUEST_FIELDS])

const MAX_UINT32 = 0xffffffff

/**
 * The uint32 id (field 1) of a request body, or `undefined` when it is damaged.
 * An absent id is 0, because protobuf does not send a default value: the first
 * KV request of a reply has none. When bytes are lost, an absent id is damaged.
 *
 * @param body - The request body.
 * @param cut - The body ends too early.
 */
export function readRequestId(body: Uint8Array, cut = false): number | undefined {
  const { fields, damage } = readFields(body)
  const [field, second] = fields.filter((f) => f.no === 1)
  if (!field) return cut || damage ? undefined : 0
  const id = field.cut || second ? null : fieldVarint(field)
  return id !== null && id <= MAX_UINT32 ? id : undefined
}

/**
 * True when a payload has a KV request or an interaction query with a damaged
 * id. One that is not a message has lost its id too. Damage outside the request
 * is for the exec reader: see `readEnvelope`.
 */
export function hasDamagedRequestId(payload: Uint8Array): boolean {
  return readFields(payload).fields.some((f) => {
    if (!REQUEST_FIELDS.has(f.no)) return false
    const body = fieldBytes(f)
    return body === null || readRequestId(body, f.cut) === undefined
  })
}

/**
 * True when a payload has a request with lost bytes. When no reader can answer
 * it, the reply must stop: the server waits for an answer that never comes.
 */
export function hasCutRequest(payload: Uint8Array): boolean {
  return readFields(payload).fields.some((f) => {
    const body = WAITING_FIELDS.has(f.no) ? fieldBytes(f) : null
    return body !== null && (f.cut === true || readFields(body).damage !== undefined)
  })
}
