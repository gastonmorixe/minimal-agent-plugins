/**
 * Decode InteractionUpdate tool_call_* payloads into MA-friendly shapes.
 *
 * @module llm/providers/cursor/proto/tool-call-decode
 */

import { decodeMcpArgs, inputString } from "./value-decode.ts"
import { fieldBytes, type ProtoField, readFields } from "./wire.ts"

/** MCP tool call extracted from a ToolCallStarted/Completed update. */
export type DecodedCursorMcpToolCall = {
  callId: string
  providerIdentifier?: string
  toolName?: string
  /** MA registry tool name when mappable. */
  maToolName?: string
  input?: Record<string, unknown>
  /** Built-in oneof case when not MCP (should be excluded on wire). */
  builtinOneof?: string
}

const MCP_TOOL_CALL_FIELD = 15

/** Map MCP provider+tool back to MA canonical tool name. */
export function mapMcpToolToMaName(
  providerIdentifier: string | undefined,
  toolName: string | undefined,
  providerId = "minimal-agent",
): string | undefined {
  if (!toolName) return undefined
  if (providerIdentifier && providerIdentifier !== providerId) return toolName
  return toolName
}

/** A decoded call, or why it cannot be decoded. With neither, its kind is unknown. */
type ToolCallRead = { call?: DecodedCursorMcpToolCall; fault?: string }

/**
 * Why a call with these fields is not clear. Protobuf merges a message field
 * that comes two times. No sender does that here, and after damage the bytes of
 * an argument can look like a second call. So a second one is a fault.
 */
const REPEATED = "a field that comes two times"

function decodeMcpToolCall(field: ProtoField): ToolCallRead {
  const inner = fieldBytes(field)
  if (!inner) return { fault: "a bad tool call" }
  const { fields, damage } = readFields(inner)
  const [argsField, second] = fields.filter((f) => f.no === 1)
  const argsBody = argsField && fieldBytes(argsField)
  if (damage) return { fault: damage.reason }
  if (second) return { fault: REPEATED }
  if (argsField && !argsBody) return { fault: "bad arguments" }
  if (!argsBody) return {}
  const { fault, ...args } = decodeMcpArgs(argsBody)
  if (fault) return { fault }
  return {
    call: {
      callId: "",
      providerIdentifier: args.providerIdentifier,
      toolName: args.toolName,
      maToolName: mapMcpToolToMaName(args.providerIdentifier, args.toolName),
      input: args.input,
      builtinOneof: "mcpToolCall",
    },
  }
}

function decodeToolCallMessage(body: Uint8Array): ToolCallRead {
  const { fields, damage } = readFields(body)
  const mcp = fields.find((f) => f.no === MCP_TOOL_CALL_FIELD)
  const native = fields.find((f) => f.wire === 2 && CURSOR_ONEOF_BY_FIELD.has(f.no))
  if (!mcp) {
    // Any other oneof = native Cursor built-in (grep, shell, …). The host does
    // not run it, so damage in it does not matter.
    const entry = native && CURSOR_ONEOF_BY_FIELD.get(native.no)
    if (entry) {
      return { call: { callId: "", builtinOneof: entry, toolName: entry, maToolName: entry } }
    }
    return damage ? { fault: damage.reason } : {}
  }
  if (damage) return { fault: damage.reason }
  const kinds = fields.filter((f) => f.no === mcp.no || CURSOR_ONEOF_BY_FIELD.has(f.no))
  return kinds.length > 1 ? { fault: REPEATED } : decodeMcpToolCall(mcp)
}

/** field no → oneof case for quick native-tool detection. */
const CURSOR_ONEOF_BY_FIELD = new Map<number, string>([
  [1, "shellToolCall"],
  [3, "deleteToolCall"],
  [4, "globToolCall"],
  [5, "grepToolCall"],
  [8, "readToolCall"],
  [9, "updateTodosToolCall"],
  [10, "readTodosToolCall"],
  [12, "editToolCall"],
  [13, "lsToolCall"],
  [14, "readLintsToolCall"],
  [16, "semSearchToolCall"],
  [17, "createPlanToolCall"],
  [18, "webSearchToolCall"],
  [19, "taskToolCall"],
  [24, "fetchToolCall"],
])

/**
 * Decode ToolCallStartedUpdate (InteractionUpdate field 2) or
 * ToolCallCompletedUpdate (field 3).
 */
export function decodeToolCallUpdate(body: Uint8Array): ToolCallRead {
  const { fields, damage } = readFields(body)
  const ids = fields.filter((f) => f.no === 1)
  const callId = ids[0] && inputString(ids[0])
  const reads = fields
    .filter((f) => f.no === 2)
    .map((f): ToolCallRead => {
      const message = fieldBytes(f)
      return message ? decodeToolCallMessage(message) : { fault: "a bad tool call" }
    })
  const isNative = ({ call }: ToolCallRead) => call && call.builtinOneof !== "mcpToolCall"
  if (reads.length === 0 || !reads.every(isNative)) {
    const fault =
      reads.find((read) => read.fault)?.fault ??
      damage?.reason ??
      (ids.length > 1 || reads.length > 1 ? REPEATED : undefined) ??
      (ids[0] && callId === undefined ? "a bad call id" : undefined)
    if (fault) return { fault }
  }
  const call = reads[0]?.call
  return call ? { call: { ...call, callId: callId ?? crypto.randomUUID() } } : {}
}
