/**
 * Surface codecs exported by the OpenAI provider.
 *
 * These codecs expose reusable wire logic for the generic endpoint provider
 * without coupling that provider to OpenAI plugin internals or fixed endpoints.
 *
 * @module llm/providers/openai/surface-codecs
 */

import { classifyUpstreamError, tagUpstreamError } from "@minimal-agent/core/plugin-api/llm/errors"
import type { SurfaceCodec } from "@minimal-agent/core/plugin-api/llm/surface-codec"
import {
  CHAT_REPLY_GRACE_MS,
  CHAT_USAGE_GRACE_MS,
  chatHasUsage,
  chatReplyComplete,
  parseSse,
} from "@minimal-agent/core/plugin-api/utils/sse-parser"

import { CAPS_GPT_4O_CHAT } from "./capabilities.ts"
import { buildOpenAIChatBody } from "./chat/request-body.ts"
import { type OpenAIChatChunk, translateOpenAIChatStream } from "./chat/response-stream.ts"
import { buildOpenAIHeaders } from "./headers.ts"
import { PRICING_GPT_4O } from "./pricing.ts"
import { setOpenAIRateLimits } from "./session-info.ts"
import { validateOpenAIRequest } from "./validate.ts"

function parseOpenAIErrorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; type?: string } }
    return parsed?.error?.code ?? parsed?.error?.type ?? undefined
  } catch {
    return undefined
  }
}

export const openAIChatCompletionsCodec: SurfaceCodec = {
  surfaceId: "openai-chat-completions",
  displayName: "OpenAI Chat Completions",
  defaultPath: "/v1/chat/completions",
  defaultCapabilities: CAPS_GPT_4O_CHAT,
  defaultPricing: PRICING_GPT_4O,
  defaultTags: ["generic", "openai-compatible"],
  validate: validateOpenAIRequest,
  buildRequest({ req, model, auth, endpoint }) {
    const body = buildOpenAIChatBody(req, model)
    return {
      label: "generic.openai.chat.completions",
      method: "POST",
      url: endpoint,
      headers: buildOpenAIHeaders({ auth }),
      body: JSON.stringify(body),
      signal: req.signal,
    }
  },
  async *translateStream({ body, req }) {
    yield* translateOpenAIChatStream(
      parseSse<OpenAIChatChunk>(body, {
        signal: req.signal,
        stopAfter: chatReplyComplete,
        stopGraceMs: CHAT_REPLY_GRACE_MS,
        usageGraceMs: CHAT_USAGE_GRACE_MS,
        hasUsage: chatHasUsage,
      }),
    )
  },
  classifyError(status, body) {
    const upstreamCode = parseOpenAIErrorCode(body)
    return tagUpstreamError(
      new Error(`OpenAI-compatible Chat API ${status}: ${body}`),
      classifyUpstreamError({ httpStatus: status, upstreamCode }),
    )
  },
  onResponseHeaders: setOpenAIRateLimits,
}
