/**
 * Decode AgentServerMessage.exec_server_message (MCP tool execution requests).
 *
 * @module llm/providers/cursor/proto/exec-server-decode
 */

import { mapMcpToolToMaName } from "./tool-call-decode.ts"
import { decodeMcpArgs, inputString } from "./value-decode.ts"
import { fieldBytes, fieldString, type ProtoField, readFields, type WireDamage } from "./wire.ts"

/** Why an exec request cannot run. */
export type ExecFault = {
  reason: string
  /**
   * The exec number or the call id is damaged too. A reply could answer a
   * different call, so the caller must stop the turn.
   */
  noReply?: true
}

/** The error result for a call with a fault. */
export const execFaultText = (fault: ExecFault): string =>
  `The arguments of this tool call are damaged (${fault.reason}). The call did not run. Send it again.`

/** Parsed ExecServerMessage.mcp_args row. */
export type DecodedExecMcpArgs = {
  /** ExecServerMessage.id (field 1, uint64). */
  id: number
  /** ExecServerMessage.exec_id (field 15, string). */
  execId: string
  toolCallId: string
  /** Canonical host id, separate from the original wire correlation. */
  hostToolCallId?: string
  providerIdentifier?: string
  toolName?: string
  maToolName?: string
  input?: Record<string, unknown>
  /** ExecServerMessage oneof field number (11=mcp, 2=shell, 5=grep, 7=read, 8=ls, …). */
  nativeExecFieldNo?: number
  /** The request is damaged: do not run it. It then has no tool name and no input. */
  fault?: ExecFault
}

/**
 * ExecServerMessage native exec oneof field numbers → MA tool name.
 *
 * Proto reference (agent.v1.ExecServerMessage):
 *   2=shell_args, 3=write_args, 4=delete_args, 5=grep_args,
 *   7=read_args, 8=ls_args, 9=diagnostics_args, 10=request_context_args,
 *   11=mcp_args, 14=shell_stream_args, 16=bg_shell_spawn_args,
 *   17=list_mcp_resources, 18=read_mcp_resource, 20=fetch_args,
 *   21=record_screen_args, 22=computer_use_args, 23=write_shell_stdin_args,
 *   27=execute_hook_args
 *
 * Most native args carry \{ tool_call_id: field 3 (string) \} and type-specific
 * payload fields. We extract the tool_call_id and map to the closest MA tool.
 */
const NATIVE_EXEC_FIELD_TO_MA_TOOL: ReadonlyMap<number, string> = new Map([
  [2, "Bash"], // shell_args
  [3, "Write"], // write_args
  [4, "Bash"], // delete_args (MA has no Delete; route to Bash)
  [5, "Grep"], // grep_args
  [7, "Read"], // read_args
  [8, "Glob"], // ls_args
  [9, "Bash"], // diagnostics_args
  [14, "Bash"], // shell_stream_args
  [20, "Fetch"], // fetch_args
])

/**
 * tool_call_id field number per native exec type.
 * ShellArgs=4, ReadArgs=2, LsArgs=3, GrepArgs=none, WriteArgs=?, DeleteArgs=?
 */
const TOOL_CALL_ID_FIELD: ReadonlyMap<number, number> = new Map([
  [2, 4], // shell_args → field 4
  [7, 2], // read_args → field 2
  [8, 3], // ls_args → field 3
  [14, 4], // shell_stream_args → field 4 (same layout as shell_args)
])

/** The call id of a native exec: "" when it has none, `undefined` when it is not certain. */
function nativeToolCallId(execFieldNo: number, args: ProtoField[]): string | undefined {
  const idField = TOOL_CALL_ID_FIELD.get(execFieldNo)
  const [field, second] = args.filter((f) => f.no === idField)
  if (second) return undefined
  return field ? inputString(field) : ""
}

/** The argument fields that {@link decodeNativeExecInput} reads. Each one is a string. */
const NATIVE_INPUT_FIELDS: ReadonlyMap<number, readonly number[]> = new Map([
  [2, [1, 2]],
  [3, [1, 2]],
  [5, [1, 2, 3]],
  [7, [1]],
  [8, [1]],
  [14, [1, 2]],
  [20, [1]],
])

/** Decode native exec args into a simplified input object for the MA tool. */
function decodeNativeExecInput(fieldNo: number, args: ProtoField[]): Record<string, unknown> {
  const input: Record<string, unknown> = {}
  switch (fieldNo) {
    case 2: // shell_args: field 1 = command (agent.v1.ShellArgs)
    case 14: // shell_stream_args: SAME ShellArgs type in Cursor proto (not a different shape)
      for (const f of args) {
        if (f.no === 1) input.command = fieldString(f) ?? ""
        if (f.no === 2) input.working_directory = fieldString(f) ?? undefined
      }
      break
    case 5: // grep_args: 1=pattern, 2=path, 3=glob, 4=output_mode, 8=case_insensitive
      for (const f of args) {
        if (f.no === 1) input.pattern = fieldString(f) ?? ""
        if (f.no === 2) input.path = fieldString(f) ?? undefined
        if (f.no === 3) input.glob = fieldString(f) ?? undefined
      }
      break
    case 7: // read_args: 1=path, 4=offset, 5=limit
      for (const f of args) {
        if (f.no === 1) input.file_path = fieldString(f) ?? ""
      }
      break
    case 8: {
      // ls_args: field 1 = path
      let path = "."
      for (const f of args) {
        if (f.no === 1) path = fieldString(f) ?? "."
      }
      const p = path === "." || path === "" ? "**/*" : `${path.replace(/\/$/, "")}/**/*`
      input.pattern = p
      input.path = path || "."
      break
    }
    case 3: // write_args: field 1 = path, field 2 = content
      for (const f of args) {
        if (f.no === 1) input.file_path = fieldString(f) ?? ""
        if (f.no === 2) input.content = fieldString(f) ?? ""
      }
      break
    case 20: // fetch_args: field 1 = url
      for (const f of args) {
        if (f.no === 1) input.url = fieldString(f) ?? ""
      }
      break
  }
  return input
}

/** The arguments of an exec request: the MCP ones, or those of a native kind. */
type ExecArgs = Omit<DecodedExecMcpArgs, "id" | "execId" | "toolCallId" | "fault"> & {
  /** "" when the request has none, and `undefined` when it is not certain. */
  toolCallId?: string
  fault?: string
}

function decodeMcpExecArgs(field: ProtoField): ExecArgs {
  const body = fieldBytes(field)
  if (!body) return { toolCallId: field.cut ? undefined : "", fault: "a field with a wrong type" }
  const { toolCallId, providerIdentifier, toolName, input, fault } = decodeMcpArgs(body)
  const maToolName = mapMcpToolToMaName(providerIdentifier, toolName)
  const id = toolCallId || undefined
  return { toolCallId: id, providerIdentifier, toolName, maToolName, input, fault }
}

/** `undefined` for a shell request with no command. */
function decodeNativeExecArgs(field: ProtoField, maToolName: string): ExecArgs | undefined {
  const nativeExecFieldNo = field.no
  const body = fieldBytes(field)
  if (!body) {
    const toolCallId = field.cut ? undefined : ""
    return { toolCallId, nativeExecFieldNo, fault: "a field with a wrong type" }
  }
  const { fields, damage } = readFields(body)
  const id = nativeToolCallId(field.no, fields)
  const isLost = damage !== undefined || field.cut === true
  const isBad = (NATIVE_INPUT_FIELDS.get(field.no) ?? []).some((no) => {
    const [value, second] = fields.filter((f) => f.no === no)
    return second !== undefined || (value && inputString(value) === undefined)
  })
  if (isLost || id === undefined || isBad) {
    // The id can be in the bytes that are lost.
    const toolCallId = isLost && TOOL_CALL_ID_FIELD.has(field.no) ? id || undefined : id
    return { toolCallId, nativeExecFieldNo, fault: damage?.reason ?? "a bad string" }
  }
  const input = decodeNativeExecInput(field.no, fields)
  // ShellArgs (fields 2 and 14 share agent.v1.ShellArgs): refuse empty command
  // so Bash never sees undefined and crashes on command.match.
  if ((field.no === 2 || field.no === 14) && !String(input.command ?? "").trim()) return undefined
  return { toolCallId: id, toolName: maToolName, maToolName, input, nativeExecFieldNo }
}

/** `undefined` when the request has no kind that MA can run. */
function decodeExecArgs(fields: ProtoField[]): ExecArgs | undefined {
  // The arguments are a oneof, so a sender writes one kind, one time.
  const kinds = fields.filter((f) => EXEC_ARGS_ONEOF_NAMES.has(f.no))
  const reads = kinds.map((f) => {
    const maToolName = NATIVE_EXEC_FIELD_TO_MA_TOOL.get(f.no)
    if (f.no === 11) return decodeMcpExecArgs(f)
    return maToolName ? decodeNativeExecArgs(f, maToolName) : undefined
  })
  const [first] = reads
  if (reads.length < 2 || reads.every((read) => !read)) return first
  const isOneId = reads.every((read) => read && read.toolCallId === first?.toolCallId)
  const isOneKind = kinds.every((f) => f.no === kinds[0]?.no)
  return {
    toolCallId: isOneId ? first?.toolCallId : undefined,
    ...(isOneKind ? { nativeExecFieldNo: first?.nativeExecFieldNo } : {}),
    fault: reads.find((read) => read?.fault)?.fault ?? "two requests in one",
  }
}

/**
 * Decode ExecServerMessage inner body (field 2 of AgentServerMessage).
 * `envelope` is damage in the message around it: bytes after `body` are lost.
 */
export function decodeExecServerMessageBody(
  body: Uint8Array,
  envelope?: WireDamage,
): DecodedExecMcpArgs | undefined {
  const { fields, damage } = readFields(body)
  const lost = damage ?? (envelope && { reason: envelope.reason })
  // After a wrong length, argument bytes can look like a second number.
  const [number, secondNumber] = fields.filter((f) => f.no === 1)
  const [session, secondSession] = fields.filter((f) => f.no === 15)
  const execId = session ? inputString(session) : ""
  // Damage in a kind that MA does not run is not damaged tool input.
  const isOther = lost?.no !== undefined && ![1, 11, 15].includes(lost.no)
  // The server leaves the number 0 out. After damage, no number means unknown.
  const id = number ? number.value : lost && !isOther ? undefined : 0
  const args = decodeExecArgs(fields)
  const hasBadIds =
    typeof id !== "number" ||
    secondNumber !== undefined ||
    secondSession !== undefined ||
    execId === undefined
  const reason =
    args?.fault ??
    (args || !isOther ? lost?.reason : undefined) ??
    (hasBadIds ? "a bad exec id" : undefined)
  const native = args?.nativeExecFieldNo
  // A native request can have no call id. An MCP one must have one.
  const toolCallId = args?.toolCallId || (native === undefined ? "" : crypto.randomUUID())
  if (reason === undefined) {
    if (!args || !toolCallId || typeof id !== "number") return undefined
    const { fault: _none, ...rest } = args
    return { id, execId: execId ?? "", ...rest, toolCallId }
  }
  return {
    id: typeof id === "number" ? id : 0,
    execId: execId ?? "",
    toolCallId,
    ...(native === undefined ? {} : { nativeExecFieldNo: native }),
    fault: { reason, ...(hasBadIds || args?.toolCallId === undefined ? { noReply: true } : {}) },
  }
}

/** Decode top-level AgentServerMessage payload. */
export function decodeAgentServerMessage(payload: Uint8Array): {
  kind: "interaction_update" | "exec_server_mcp" | "other"
  interactionBody?: Uint8Array
  execMcp?: DecodedExecMcpArgs
} {
  const update = readFields(payload).fields.find((f) => f.no === 1 && f.wire === 2)
  const body = update && fieldBytes(update)
  if (body) return { kind: "interaction_update", interactionBody: body }
  const exec = decodeAgentServerExec(payload)
  return exec ? { kind: "exec_server_mcp", execMcp: exec } : { kind: "other" }
}

/**
 * ExecServerMessage args oneof, field number to proto name (CLI 2026.09.28-64d2043
 * descriptor). Used only to name exec kinds that MA cannot answer.
 */
const EXEC_ARGS_ONEOF_NAMES: ReadonlyMap<number, string> = new Map([
  [2, "shell_args"],
  [3, "write_args"],
  [4, "delete_args"],
  [5, "grep_args"],
  [7, "read_args"],
  [8, "ls_args"],
  [9, "diagnostics_args"],
  [10, "request_context_args"],
  [11, "mcp_args"],
  [14, "shell_stream_args"],
  [16, "background_shell_spawn_args"],
  [17, "list_mcp_resources_exec_args"],
  [18, "read_mcp_resource_exec_args"],
  [20, "fetch_args"],
  [21, "record_screen_args"],
  [22, "computer_use_args"],
  [23, "write_shell_stdin_args"],
  [27, "execute_hook_args"],
  [28, "subagent_args"],
  [29, "redacted_read_args"],
  [30, "force_background_shell_args"],
  [31, "force_background_subagent_args"],
  [36, "mcp_state_exec_args"],
  [37, "subagent_await_args"],
  [38, "smart_mode_classifier_args"],
  [40, "canvas_diagnostics_args"],
  [41, "shell_allowlist_precheck_args"],
  [42, "mcp_allowlist_precheck_args"],
  [43, "web_fetch_allowlist_precheck_args"],
  [44, "git_diff_request"],
  [45, "pi_read_args"],
  [46, "pi_bash_args"],
  [47, "pi_edit_args"],
  [48, "pi_write_args"],
  [49, "pi_grep_args"],
  [50, "pi_find_args"],
  [51, "pi_ls_args"],
  [52, "mini_swe_agent_bash_args"],
  [53, "conversation_search_args"],
  [54, "agent_store_conflict_args"],
  [56, "adopt_args"],
])

/** ExecServerMessage.id (#1) of an AgentServerMessage exec frame, or 0. */
export function decodeAgentServerExecId(payload: Uint8Array): number {
  for (const f of readFields(payload).fields) {
    if (f.no !== 2 || f.wire !== 2) continue
    const body = fieldBytes(f)
    if (!body) return 0
    for (const g of readFields(body).fields) {
      if (g.no === 1 && g.wire === 0) return Number(g.value ?? 0)
    }
    return 0
  }
  return 0
}

/** Exec field numbers MA answers outside the native mapper (mcp_state has its own reply). */
const EXEC_HANDLED_ELSEWHERE: ReadonlySet<number> = new Set([36])

/** An exec request MA has no handler for. */
export type UnsupportedExec = { fieldNo: number; name: string }

/**
 * Return the exec kind when an AgentServerMessage carries an exec request that
 * MA cannot answer. That covers kinds with no MA mapping, and mapped kinds that
 * the decoder refuses (for example a shell exec with an empty command). The
 * caller must reply, or the server waits forever.
 */
export function findUnsupportedExec(payload: Uint8Array): UnsupportedExec | undefined {
  if (decodeAgentServerExec(payload)) return undefined
  for (const f of readFields(payload).fields) {
    if (f.no !== 2 || f.wire !== 2) continue
    const body = fieldBytes(f)
    if (!body) return undefined
    for (const g of readFields(body).fields) {
      if (g.wire === 2 && EXEC_HANDLED_ELSEWHERE.has(g.no)) continue
      const name = EXEC_ARGS_ONEOF_NAMES.get(g.no)
      if (name) return { fieldNo: g.no, name }
    }
    return undefined
  }
  return undefined
}

/** The kind of an exec request, and the call that it is for when it says so. */
export type ServerExecKind = { name: string; toolCallId?: string }

/** Name the kind of an ExecServerMessage body, also a kind that MA does not decode. */
export function describeServerExec(body: Uint8Array): ServerExecKind {
  // Fields 1 and 15 are the ids of the request, not its arguments.
  const messages = readFields(body).fields.filter((f) => f.wire === 2 && f.no !== 1 && f.no !== 15)
  const args = messages.find((f) => EXEC_ARGS_ONEOF_NAMES.has(f.no))
  const argsBody = args && fieldBytes(args)
  if (!args || !argsBody) return { name: `exec_field_${messages[0]?.no ?? "unknown"}` }
  const id =
    args.no === 11
      ? decodeMcpArgs(argsBody).toolCallId
      : nativeToolCallId(args.no, readFields(argsBody).fields)
  return {
    name: EXEC_ARGS_ONEOF_NAMES.get(args.no) ?? `exec_field_${args.no}`,
    ...(id ? { toolCallId: id } : {}),
  }
}

/** Find exec_server_message on an AgentServerMessage payload (any exec oneof). */
export function decodeAgentServerExec(payload: Uint8Array): DecodedExecMcpArgs | undefined {
  const { fields, damage } = readFields(payload)
  const [field, second] = fields.filter((f) => f.no === 2)
  const body = field && fieldBytes(field)
  if (body && !second) return decodeExecServerMessageBody(body, damage)
  // With no field number, the lost bytes can be an exec that the server waits for.
  const isLost = field !== undefined || (damage && damage.no === undefined)
  if (!isLost) return undefined
  const reason = damage?.reason ?? (second ? "two requests in one" : "a bad exec request")
  return { id: 0, execId: "", toolCallId: "", fault: { reason, noReply: true } }
}
