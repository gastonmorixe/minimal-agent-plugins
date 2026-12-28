/**
 * The adapters of the four Responses copies, each with one model of the
 * Responses surface. Tests only.
 *
 * @module tests/responses-copies/adapters
 */

import { bootstrapGrok, grokAdapter } from "../../ma-llm-grok-plugin/adapter.ts"
import { makeTestRegistry as grokRegistry } from "../../ma-llm-grok-plugin/lib/test-registry.ts"
import { bootstrapMeta, metaAdapter } from "../../ma-llm-meta-plugin/adapter.ts"
import { makeTestRegistry as metaRegistry } from "../../ma-llm-meta-plugin/lib/test-registry.ts"
import { bootstrapOpencode, opencodeAdapter } from "../../ma-llm-opencode-go-plugin/adapter.ts"
import { makeTestRegistry as goRegistry } from "../../ma-llm-opencode-go-plugin/lib/test-registry.ts"
import {
  bootstrapOpencodeZen,
  opencodeZenAdapter,
} from "../../ma-llm-opencode-zen-plugin/adapter.ts"
import { makeTestRegistry as zenRegistry } from "../../ma-llm-opencode-zen-plugin/lib/test-registry.ts"
import type { TurnOptions } from "../support/open-reply.ts"

type Spec = { id: string; surfaceId: string }

/** The first Responses model that a bootstrap registers. */
function responsesModel(register: (add: (spec: Spec) => void) => void): Spec {
  const specs: Spec[] = []
  register((spec) => void specs.push(spec))
  const model = specs.find((m) => m.surfaceId === "openai-responses")
  if (!model) throw new Error("no Responses model")
  return model
}

const grok = grokRegistry()
const meta = metaRegistry()
const go = goRegistry()
const zen = zenRegistry()

export const ADAPTERS: ReadonlyArray<
  readonly [provider: string, adapter: TurnOptions["adapter"], model: Spec]
> = [
  [
    "grok",
    grokAdapter,
    responsesModel((register) => bootstrapGrok({ ...grok, models: { ...grok.models, register } })),
  ],
  [
    "meta",
    metaAdapter,
    responsesModel((register) => bootstrapMeta({ ...meta, models: { ...meta.models, register } })),
  ],
  [
    "opencode-go",
    opencodeAdapter,
    responsesModel((register) => bootstrapOpencode({ ...go, models: { ...go.models, register } })),
  ],
  [
    "opencode-zen",
    opencodeZenAdapter,
    responsesModel((register) =>
      bootstrapOpencodeZen({ ...zen, models: { ...zen.models, register } }),
    ),
  ],
]
