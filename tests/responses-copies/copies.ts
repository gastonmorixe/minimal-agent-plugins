/**
 * The four copies of the OpenAI Responses adapter code. Each test of this
 * folder runs the same cases on all of them. Tests only.
 *
 * @module tests/responses-copies/copies
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"

import { buildOpenAIResponsesBody as buildGrok } from "../../ma-llm-grok-plugin/responses/request-body.ts"
import { translateOpenAIResponsesStream as translateGrok } from "../../ma-llm-grok-plugin/responses/response-stream.ts"
import { buildOpenAIResponsesBody as buildMeta } from "../../ma-llm-meta-plugin/responses/request-body.ts"
import { translateOpenAIResponsesStream as translateMeta } from "../../ma-llm-meta-plugin/responses/response-stream.ts"
import { buildOpenAIResponsesBody as buildGo } from "../../ma-llm-opencode-go-plugin/responses/request-body.ts"
import { translateOpenAIResponsesStream as translateGo } from "../../ma-llm-opencode-go-plugin/responses/response-stream.ts"
import { buildOpenAIResponsesBody as buildZen } from "../../ma-llm-opencode-zen-plugin/responses/request-body.ts"
import { translateOpenAIResponsesStream as translateZen } from "../../ma-llm-opencode-zen-plugin/responses/response-stream.ts"

type Translate = (events: AsyncIterable<{ type: string }>) => AsyncIterable<CanonicalEvent>

export const TRANSLATORS: ReadonlyArray<readonly [provider: string, translate: Translate]> = [
  ["grok", translateGrok],
  ["meta", translateMeta],
  ["opencode-go", translateGo],
  ["opencode-zen", translateZen],
]

export const BUILDERS = [
  ["grok", buildGrok],
  ["meta", buildMeta],
  ["opencode-go", buildGo],
  ["opencode-zen", buildZen],
] as const

/** The canonical events of a list of wire events. */
export async function replay(
  translate: Translate,
  events: ReadonlyArray<{ type: string }>,
): Promise<CanonicalEvent[]> {
  async function* source() {
    yield* events
  }
  const out: CanonicalEvent[] = []
  for await (const ev of translate(source())) out.push(ev)
  return out
}
