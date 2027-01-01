/**
 * The comparison that decides if a WebSocket request can be a delta.
 *
 * A delta has `previous_response_id` and only the new input items. It is
 * correct only when the server holds the same conversation that our history
 * describes. An incorrect context is worse than a slow request. Thus each
 * doubt gives a full request.
 *
 * All functions here are pure. `ws-session.ts` holds the state.
 *
 * @module llm/providers/openai/responses/ws-continuation
 */

import { createHash } from "node:crypto"

import { stripCitationMarkersFromText } from "./citation-markers.ts"
import type { OpenAIResponsesInputItem, OpenAIResponsesRequestBody } from "./request-body.ts"

/** One visible part of the assistant output, in a form that can be compared. */
export type OutputAtom =
  | { kind: "text"; text: string }
  /** `args` is canonical JSON: sorted keys and no whitespace. */
  | { kind: "call"; callId: string; name: string; args: string }

/** What {@link planDelta} must know about one request body. */
export interface BodyFingerprint {
  /** Hash of each body property that must stay equal in a chain. */
  propsKey: string
  /** One hash for each item of the FULL input. */
  inputHashes: string[]
  /** Names of the strict function tools. The model sends `null` for their unused properties. */
  strictTools: ReadonlySet<string>
}

/** What the server holds after one completed response. */
export interface ContinuationRecord {
  connectionId: string
  responseId: string
  propsKey: string
  inputHashes: string[]
  output: OutputAtom[]
}

/** The decision for one request. */
export type Plan =
  | { kind: "delta"; previousResponseId: string; input: OpenAIResponsesInputItem[] }
  | { kind: "full"; reason: string }

type Json = Record<string, unknown>

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/**
 * Hash a request body. Do this at the send, because the caller can change the
 * body later. The result is undefined for an input that is not an item list.
 *
 * All properties are compared, except these: `input` has its own hashes,
 * `max_output_tokens` changes in each send, and `stream` and
 * `previous_response_id` are not part of the conversation. Thus a new body
 * property is compared automatically.
 */
export function fingerprintBody(body: OpenAIResponsesRequestBody): BodyFingerprint | undefined {
  const {
    input,
    max_output_tokens: _max,
    stream: _stream,
    previous_response_id: _id,
    ...props
  } = body
  if (!Array.isArray(input)) return undefined
  const strict = new Set<string>()
  const loose = new Set<string>()
  for (const tool of body.tools ?? []) {
    if (tool.type === "function") (tool.strict === true ? strict : loose).add(tool.name)
  }
  // Two tools with one name and different rules: do not guess.
  for (const name of loose) strict.delete(name)
  const sorted = Object.entries(props).sort(([a], [b]) => (a < b ? -1 : 1))
  return {
    propsKey: sha256(JSON.stringify(sorted)),
    inputHashes: input.map((item) => sha256(JSON.stringify(item))),
    strictTools: strict,
  }
}

/** Serialize with sorted keys. With `dropNulls`, skip each object key with a null value. */
function canonicalJson(value: unknown, dropNulls: boolean): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item, dropNulls)).join(",")}]`
  }
  if (!isObject(value)) return JSON.stringify(value)
  // Write text, not a new object: a key such as `__proto__` must not get lost.
  const parts = Object.keys(value)
    .filter((key) => !(dropNulls && value[key] === null))
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], dropNulls)}`)
  return `{${parts.join(",")}}`
}

function countKeys(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0
  const children = Object.values(value)
  const own = Array.isArray(value) ? 0 : children.length
  return children.reduce<number>((sum, child) => sum + countKeys(child), own)
}

/** A JSON string, with the colon that follows it when it is a key. */
const JSON_STRING = /"(?:[^"\\]|\\.)*"(\s*:)?/g

/**
 * True when `JSON.parse` lost data of `raw`: a repeated key, or a number that
 * a double cannot hold exactly. A double keeps 15 decimal digits. Without this
 * check, two different numbers can look equal.
 */
function parseLostData(raw: string, parsed: unknown): boolean {
  let keys = 0
  const rest = raw.replace(JSON_STRING, (_match, colon?: string) => {
    if (colon) keys++
    return " "
  })
  if (keys !== countKeys(parsed)) return true
  return (rest.match(/-?\d[\d.eE+-]*/g) ?? []).some((number) => {
    const [mantissa = "", exponent = ""] = number.split(/e/i)
    return mantissa.replace(/\D/g, "").length > 15 || exponent.replace(/\D/g, "").length > 2
  })
}

/**
 * The arguments of a call as canonical JSON, or undefined when they are not an
 * exact JSON object.
 *
 * - Whitespace and key order are ignored. Core parses the arguments and
 *   serializes them again.
 * - `1.0` and `1` are equal, because they are the same number. Core sends `1`.
 * - A null key is ignored only for a strict tool. We remove the null of an
 *   unused property before the tool runs, and `historyArguments` does not
 *   always put it back. For other tools, null and absent are different.
 * - A null in an array stays, because it is a value.
 */
function canonicalArguments(raw: unknown, strict: boolean): string | undefined {
  if (raw === "") return "{}"
  if (typeof raw !== "string") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObject(parsed) || parseLostData(raw, parsed)) return undefined
    return canonicalJson(parsed, strict)
  } catch {
    // Not JSON, or a depth that is too much for the stack.
    return undefined
  }
}

/**
 * Project assistant items to {@link OutputAtom}s. The items come from the
 * server (`server`) or from our rebuilt input (`history`).
 *
 * The server text gets the same changes as our stored text: no citation
 * markers, and no blank part. The history text gets no change. Adjacent text
 * is joined, because core can split or join messages.
 *
 * @returns The atoms, or undefined for an item that we cannot compare.
 */
export function projectOutput(
  items: readonly unknown[],
  strictTools: ReadonlySet<string>,
  source: "server" | "history",
): OutputAtom[] | undefined {
  const atoms: OutputAtom[] = []
  for (const item of items) {
    if (!isObject(item)) return undefined
    // Our body never has reasoning items.
    if (item.type === "reasoning") continue
    if ((item.status ?? "completed") !== "completed") return undefined
    if (item.type === "function_call") {
      const { call_id: callId, name } = item
      if (typeof callId !== "string" || !callId || typeof name !== "string") return undefined
      const args = canonicalArguments(item.arguments, strictTools.has(name))
      if (args === undefined) return undefined
      atoms.push({ kind: "call", callId, name, args })
      continue
    }
    if (item.type !== "message" || !Array.isArray(item.content)) return undefined
    if ((item.role ?? "assistant") !== "assistant") return undefined
    for (const part of item.content as unknown[]) {
      if (!isObject(part) || part.type !== "output_text" || typeof part.text !== "string") {
        return undefined
      }
      const text = source === "server" ? stripCitationMarkersFromText(part.text) : part.text
      if (source === "server" && text.trim() === "") continue
      const last = atoms.at(-1)
      if (last?.kind === "text") last.text += text
      else atoms.push({ kind: "text", text })
    }
  }
  return atoms
}

/**
 * Make the record of a completed response.
 *
 * @param sent - The fingerprint of the FULL body, also when a delta was sent.
 * @param connectionId - The socket that holds the response.
 * @param responseId - The id of the response.
 * @param items - The output items of the server, in sequence.
 * @returns The record, or undefined when the output cannot be compared.
 */
export function createRecord(
  sent: BodyFingerprint,
  connectionId: string,
  responseId: string,
  items: readonly unknown[],
): ContinuationRecord | undefined {
  const output = projectOutput(items, sent.strictTools, "server")
  if (!output || !connectionId || !responseId) return undefined
  const { propsKey, inputHashes } = sent
  return { connectionId, responseId, propsKey, inputHashes, output }
}

function isAssistantItem(item: OpenAIResponsesInputItem): boolean {
  return item.type === "function_call" || (item.type === "message" && item.role === "assistant")
}

/**
 * Decide if `body` can be a delta after `record`. It can when the full input
 * is: the old input, then the output of the old response, then new items that
 * are not from the assistant.
 */
export function planDelta(
  record: ContinuationRecord | undefined,
  body: OpenAIResponsesRequestBody,
  print: BodyFingerprint | undefined = fingerprintBody(body),
): Plan {
  const full = (reason: string): Plan => ({ kind: "full", reason })
  const { input } = body
  if (!record) return full("no record")
  if (!print || !Array.isArray(input)) return full("input is not a list")
  if (record.propsKey !== print.propsKey) return full("properties changed")
  const oldLength = record.inputHashes.length
  if (input.length < oldLength) return full("input is shorter")
  if (record.inputHashes.some((hash, i) => hash !== print.inputHashes[i])) {
    return full("old input changed")
  }

  let start = oldLength
  while (start < input.length && isAssistantItem(input[start]!)) start++
  const output = projectOutput(input.slice(oldLength, start), print.strictTools, "history")
  if (!output || JSON.stringify(output) !== JSON.stringify(record.output)) {
    return full("assistant output differs")
  }

  const delta = input.slice(start)
  if (delta.length === 0) return full("no new items")
  if (delta.some(isAssistantItem)) return full("new assistant items")
  const answered = new Set(
    delta.map((item) => (item.type === "function_call_output" ? item.call_id : undefined)),
  )
  if (record.output.some((atom) => atom.kind === "call" && !answered.has(atom.callId))) {
    return full("missing tool output")
  }
  return { kind: "delta", previousResponseId: record.responseId, input: delta }
}
