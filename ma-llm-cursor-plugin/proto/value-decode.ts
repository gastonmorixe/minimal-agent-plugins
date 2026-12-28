/**
 * Strict decode of tool input: agent.v1.McpArgs and google.protobuf.Value.
 *
 * A tool must not run with input that is not complete. So bytes that cannot be
 * decoded are a fault, and never an absent argument or a null. An unknown field
 * is not a fault: a newer server can send it.
 *
 * @module llm/providers/cursor/proto/value-decode
 */

import { fieldBytes, type ProtoField, readFields } from "./wire.ts"

/** Input that cannot be decoded. Only {@link decodeMcpArgs} catches it. */
class InputFault extends Error {}

/** Deepest nesting of one argument. A deeper one could overflow the stack. */
const MAX_DEPTH = 500

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** The string of a field, or `undefined` when it is cut or not a string in UTF-8. */
export function inputString(f: ProtoField): string | undefined {
  const body = fieldBytes(f)
  if (!body || f.cut) return undefined
  try {
    return UTF8.decode(body)
  } catch {
    return undefined
  }
}

function mustString(f: ProtoField): string {
  const text = inputString(f)
  if (text === undefined) throw new InputFault("a bad string")
  return text
}

function mustMessage(f: ProtoField): Uint8Array {
  const body = fieldBytes(f)
  if (!body) throw new InputFault("a field with a wrong type")
  return body
}

function mustFields(body: Uint8Array): ProtoField[] {
  const { fields, damage } = readFields(body)
  if (damage) throw new InputFault(damage.reason)
  return fields
}

/** Field `no`, which a sender writes exactly one time. */
function onlyField(fields: ProtoField[], no: number, what: string): ProtoField {
  const [field, second] = fields.filter((f) => f.no === no)
  if (!field || second) {
    throw new InputFault(`an argument with ${field ? "more than one" : "no"} ${what}`)
  }
  return field
}

/** Decode one map\<string, Value\> entry (key=field 1, value=field 2). */
function decodeMapEntry(entry: ProtoField, depth: number): [string, unknown] {
  const fields = mustFields(mustMessage(entry))
  const key = mustString(onlyField(fields, 1, "key"))
  return [key, decodeValue(mustMessage(onlyField(fields, 2, "value")), depth)]
}

function decodeNumber(f: ProtoField): number {
  if (f.wire !== 1 || !(f.value instanceof Uint8Array)) throw new InputFault("a bad number")
  const n = new DataView(f.value.buffer, f.value.byteOffset, 8).getFloat64(0, true)
  // JSON has no NaN and no infinity: the host would get null.
  if (!Number.isFinite(n)) throw new InputFault("a bad number")
  return n
}

/**
 * Decode one google.protobuf.Value message.
 *
 * google.protobuf.Value oneof kind:
 *   field 1: null_value   (enum NullValue, wire 0)
 *   field 2: number_value (double, wire 1 — fixed 64-bit)
 *   field 3: string_value (string, wire 2)
 *   field 4: bool_value   (bool, wire 0)
 *   field 5: struct_value (Struct message, wire 2)
 *   field 6: list_value   (ListValue message, wire 2)
 */
function decodeValue(body: Uint8Array, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new InputFault("too many levels")
  const [kind, second] = mustFields(body).filter((f) => f.no <= 6)
  // A real null has field 1. A value with no kind that we know is not a null.
  if (!kind || second) throw new InputFault(`a value with ${kind ? "two kinds" : "no known kind"}`)
  if (kind.no === 2) return decodeNumber(kind)
  if (kind.no === 3) return mustString(kind)
  if (kind.no === 1 || kind.no === 4) {
    // NullValue has only the number 0, and a bool has only 0 and 1.
    const isValid = kind.value === 0 || (kind.no === 4 && kind.value === 1)
    if (kind.wire !== 0 || !isValid) throw new InputFault("a bad null or bool")
    return kind.no === 1 ? null : kind.value === 1
  }
  const items = mustFields(mustMessage(kind)).filter((f) => f.no === 1)
  if (kind.no === 6) return items.map((f) => decodeValue(mustMessage(f), depth + 1))
  // `fromEntries` also keeps the key `__proto__`.
  return Object.fromEntries(items.map((f) => decodeMapEntry(f, depth + 1)))
}

/** agent.v1.McpArgs. A field that is absent is `undefined`. */
export type McpArgs = {
  toolCallId?: string
  providerIdentifier?: string
  toolName?: string
  /** Absent when the server sent no arguments, and when there is a fault. */
  input?: Record<string, unknown>
  /** Why the call cannot run. The other fields then have what is still certain. */
  fault?: string
}

/**
 * Decode agent.v1.McpArgs: the arguments (2), the call id (3), the provider (4)
 * and the tool (5). Each argument is its own field 2. The other fields come one
 * time: a second one is a fault. After a fault, the decode goes on, because the
 * ids come after the arguments.
 */
export function decodeMcpArgs(body: Uint8Array): McpArgs {
  const { fields, damage } = readFields(body)
  const out: McpArgs = {}
  const input: Array<[string, unknown]> = []
  let fault = damage?.reason
  const attempt = (read: () => void) => {
    try {
      read()
    } catch (err) {
      if (!(err instanceof InputFault)) throw err
      fault ??= err.message
    }
  }
  const once = (no: number) => {
    const found = fields.filter((f) => f.no === no)
    return found.length > 0 ? mustString(onlyField(found, no, "id or name")) : undefined
  }
  for (const f of fields) if (f.no === 2) attempt(() => input.push(decodeMapEntry(f, 1)))
  attempt(() => (out.toolCallId = once(3)))
  attempt(() => (out.providerIdentifier = once(4)))
  attempt(() => (out.toolName = once(5)))
  if (fault) return { toolCallId: out.toolCallId, fault }
  return input.length > 0 ? { ...out, input: Object.fromEntries(input) } : out
}
