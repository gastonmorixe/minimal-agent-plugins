/**
 * Real Anthropic HTTP 400 fixtures captured from live API probes, plus the
 * doc-sourced thinking-binding 400 body.
 *
 * Probe provenance:
 * - UTC date: `2026-12-23T21:05:08Z`
 * - Model: `claude-opus-5-6`
 *
 * Companion HTTP 200 observations from the same probe run:
 * - Probe (a): modified thinking text with an intact signature returns HTTP 200
 *   on `claude-opus-5-6`.
 * - Probe (c): removed thinking before `tool_use` returns HTTP 200 on both
 *   `claude-opus-5-5` and `claude-opus-5-6` with adaptive thinking.
 *
 * @module llm/providers/anthropic/real-thinking-400-fixtures
 */

/** Metadata for the live `claude-opus-5-6` HTTP 400 probe capture. */
export const REAL_THINKING_400_PROBE_META = {
  utcDate: "2026-12-23T21:05:08Z",
  modelId: "claude-opus-5-6",
} as const

/** One captured HTTP 400 fixture entry. */
export interface Thinking400Fixture {
  readonly probe: string
  readonly modelId: string
  readonly utcDate?: string
  readonly requestId?: string
  readonly source: "live-probe" | "anthropic-docs"
  readonly body: string
}

/**
 * Probe (b): original thinking text with corrupted signature (8 chars flipped),
 * `thinking: { type: "adaptive" }`.
 */
export const REAL_400_BAD_SIGNATURE: Thinking400Fixture = {
  probe: "probe_b_bad_signature",
  modelId: "claude-opus-5-6",
  utcDate: "2026-12-23T21:05:08Z",
  requestId: "req_011CiKLXGRbNfEiyw82gfs8H",
  source: "live-probe",
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"},"request_id":"req_011CiKLXGRbNfEiyw82gfs8H"}',
}

/**
 * Probe (b): thinking block with the `signature` field omitted completely,
 * `thinking: { type: "adaptive" }`.
 */
export const REAL_400_MISSING_SIGNATURE_FIELD: Thinking400Fixture = {
  probe: "probe_b_missing_signature_field",
  modelId: "claude-opus-5-6",
  utcDate: "2026-12-23T21:05:08Z",
  requestId: "req_011CiKLXHY4kodPtoroXT1NH",
  source: "live-probe",
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_011CiKLXHY4kodPtoroXT1NH"}',
}

/**
 * Probe (b): corrupted `redacted_thinking` `data` field,
 * `thinking: { type: "adaptive" }`.
 */
export const REAL_400_CORRUPT_REDACTED_THINKING: Thinking400Fixture = {
  probe: "probe_b_corrupt_redacted_thinking",
  modelId: "claude-opus-5-6",
  utcDate: "2026-12-23T21:05:08Z",
  requestId: "req_011CiKLXJXqwSeCQBUzTkuD5",
  source: "live-probe",
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `data` in `redacted_thinking` block"},"request_id":"req_011CiKLXJXqwSeCQBUzTkuD5"}',
}

/**
 * Probe (c2): assistant message with only `tool_use` (thinking removed) and
 * `thinking: { type: "disabled" }`.
 */
export const REAL_400_THINKING_DISABLED_UNSUPPORTED: Thinking400Fixture = {
  probe: "probe_c2_missing_thinking_disabled",
  modelId: "claude-opus-5-6",
  utcDate: "2026-12-23T21:05:08Z",
  requestId: "req_011CiKLYJSfeMy1FfUQeaSq2",
  source: "live-probe",
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"\\"thinking.type.disabled\\" is not supported for this model. Use \\"thinking.type.adaptive\\" and to minimize thinking, set \\"output_config.effort\\" to \\"low\\"."},"request_id":"req_011CiKLYJSfeMy1FfUQeaSq2"}',
}

/**
 * Doc-sourced HTTP 400 body for a thinking signature bound to a different
 * conversation:
 * https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation.md
 */
export const DOC_400_BOUND_TO_DIFFERENT_CONVERSATION: Thinking400Fixture = {
  probe: "doc_bound_to_different_conversation",
  modelId: "claude-opus-5-6",
  source: "anthropic-docs",
  body: '{"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \\"drop_block\\"."}}',
}
