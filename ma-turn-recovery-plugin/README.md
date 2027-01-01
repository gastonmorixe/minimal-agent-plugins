# ma-turn-recovery-plugin

The plugin id is `turn-recovery`. Owns the model-facing text of 4 synthetic tool results. Core asks this plugin
through the manifest key `syntheticText`.

## Kinds and facts

- `tool_result.handler_error`: facts `{detail: string}`. Text: `Handler error: <detail>`.
- `tool_result.interrupted_by_stop`: facts `{}`.
- `tool_result.aborted`: facts `{site: "orphan" | "runtime"}`. Two sites, two texts.
- `tool_result.policy_denied`: facts `{hook: string}`. Only `tool.willInvoke` has text today.
- `tool_result.non_tool_result`: facts `{tool: string}`. Text: `Plugin tool "<tool>" returned a non-tool_result value`.
- `tool_result.invalid_input`: facts `{tool: string, count: number}` plus, for each schema error `i` (0-based),
  `path.i` (`""` is the root), `rule.i` (`enum`, `type`, `required`, `additional`), `key.i` (required,
  additional), `expected.i` (type tokens joined with `,`) and `got.i` (type). Text: `<tool> error: <errors>`. The
  plugin renders each error and joins them with `. ` (15e.1b: byte-equal to the old core validator text).
  Optional fact `malformed: true`: the arguments of a call of any tool were not a JSON object. The text then says
  what they were (`got.0`), that the tool did not run, and to send the call again. `got.0` is `conflicting values`
  when the arguments arrived two times and were not equal.

An unknown `site`, an unknown `hook`, a missing `detail` or a kind this plugin
does not own throws an Error. The core resolver catches it, uses its own text
and records a diagnostic.

`detail` is a plain string fact (the foreign handler message) until S11.2.

Core still holds the same texts as a warn-mode fallback until S3.3. Removing
this plugin changes nothing visible.

Tests pin the text bytes.

## Status

Today core asks this plugin for `tool_result.handler_error` only. The other three kinds (`interrupted_by_stop`, `aborted`, `policy_denied`) answer the same way when asked. Core will ask for them in the next core commits. Until then core uses its own text for those three, so nothing changes visibly.

## Compaction text

The plugin also owns the 3 `compact.*` kinds (15d.2): `compact.summary_system` `{focus?}`,
`compact.tail_checkpoint` `{retained}` and `compact.local_checkpoint`
`{focus?, summary?, omittedMessages?, missingChars?, transcriptPath?}`. The last three facts say what the
summary does not have, and add one paragraph before the summary. The texts are in
`prompts/compact-*.md`. They are a byte-equal move of the old core text, pinned by
`provider.compact.parity.test.ts` against `tests/text-parity/fixtures/compact.json`. Core keeps the
`<ma::context::compaction kind="..." />` tag line and does not call these kinds yet (15d.3b).
