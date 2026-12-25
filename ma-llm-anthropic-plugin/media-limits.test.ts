/**
 * Per-model input formats: `Capabilities.inputMimeTypes` per model and the
 * adapter `mediaLimits(model)` hook that reads it.
 */

import { beforeEach, describe, expect, it } from "bun:test"

import { anthropicAdapter, bootstrapAnthropic } from "./adapter.ts"
import {
  ANTHROPIC_DOCUMENT_INPUT_MIME_TYPES,
  ANTHROPIC_IMAGE_INPUT_MIME_TYPES,
  CAPS_HAIKU_45,
  CAPS_OPUS_48,
} from "./capabilities.ts"
import type { ModelEntry } from "./lib/host-types.ts"
import { makeTestRegistry } from "./lib/test-registry.ts"
import { anthropicInputMimeTypes, anthropicMediaLimits } from "./media-limits.ts"
import { registerAnthropicAdHocModelInto, registerAnthropicModels } from "./models.ts"

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
const NEVER = [DOCX, XLSX, PPTX, "audio/mpeg", "audio/wav", "video/mp4", "image/bmp"]

let resolveModel: (id: string) => ModelEntry
let modelIds: string[]

beforeEach(() => {
  const reg = makeTestRegistry()
  bootstrapAnthropic(reg.ctx)
  resolveModel = reg.resolveModel
  modelIds = registerAnthropicModels(reg.ctx.models as never)
})

describe("capabilities: inputMimeTypes", () => {
  it("a PDF model takes images, PDF and text docs; no Office, audio or video", () => {
    const list = CAPS_OPUS_48.inputMimeTypes ?? []
    for (const m of [
      "image/jpeg",
      "image/png",
      "image/gif",
      "image/webp",
      "application/pdf",
      "text/plain",
      "text/markdown",
      "text/csv",
      "application/json",
    ]) {
      expect(list).toContain(m)
    }
    for (const m of NEVER) expect(list).not.toContain(m)
  })

  it("the image-only model (Haiku 4.5) takes images only", () => {
    expect(CAPS_HAIKU_45.inputMimeTypes).toEqual([...ANTHROPIC_IMAGE_INPUT_MIME_TYPES])
  })

  it("every registered model declares a list that agrees with its modality flags", () => {
    expect(modelIds.length).toBeGreaterThan(0)
    for (const m of modelIds.map((id) => resolveModel(id))) {
      const list = m.capabilities.inputMimeTypes
      expect(list, m.id).toBeDefined()
      const hasDocs = ANTHROPIC_DOCUMENT_INPUT_MIME_TYPES.every((d) => list?.includes(d))
      expect(hasDocs, m.id).toBe(m.capabilities.modalities.pdf)
      expect(
        list?.some((x) => x.startsWith("audio/") || x.startsWith("video/")),
        m.id,
      ).toBe(false)
    }
  })
})

describe("mediaLimits(model)", () => {
  it("acceptedMimeTypes is the model's resolved input list", () => {
    const opus = anthropicAdapter.mediaLimits!(resolveModel("claude-opus-4-8"))
    expect([...opus.acceptedMimeTypes].sort()).toEqual(
      [...(CAPS_OPUS_48.inputMimeTypes ?? [])].sort(),
    )
    const haiku = anthropicAdapter.mediaLimits!(resolveModel("claude-haiku-4-5"))
    expect([...haiku.acceptedMimeTypes].sort()).toEqual(
      [...ANTHROPIC_IMAGE_INPUT_MIME_TYPES].sort(),
    )
    expect(haiku.acceptedMimeTypes.has("application/pdf")).toBe(false)
  })

  it("keeps the size and count limits", () => {
    const l = anthropicAdapter.mediaLimits!(resolveModel("claude-opus-4-8"))
    expect(l.maxBytesPerItem).toBe(5 * 1024 * 1024)
    expect(l.maxRequestBytes).toBe(32 * 1024 * 1024)
    expect(l.maxItemsPerRequest).toBe(100)
    expect(l.maxDimension).toBe(8000)
    expect(l.manyImages).toEqual({ threshold: 20, maxDimension: 3000 })
    expect(anthropicMediaLimits({ contextWindow: 100_000 }).maxItemsPerRequest).toBe(600)
  })

  // https://platform.claude.com/docs/en/build-with-claude/vision (resolution tiers)
  const STANDARD = { maxSide: 1568, patches: { size: 28, max: 1568 } }
  const HIGH = { maxSide: 2576, patches: { size: 28, max: 4784 } }
  const seenOf = (id: string) => anthropicAdapter.mediaLimits!(resolveModel(id)).seen

  it("seen: the standard tier for models before 4.7, the high tier for all others", () => {
    const standard = [
      "claude-haiku-4-5-20251001",
      "claude-opus-4-5-20251101",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
    ]
    const high = [
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-sonnet-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
    ]
    for (const id of standard) expect(seenOf(id), id).toEqual(STANDARD)
    for (const id of high) expect(seenOf(id), id).toEqual(HIGH)
    // A new catalog entry must be added to one of the lists.
    expect([...standard, ...high].sort()).toEqual([...modelIds].sort())
  })

  it("seen: an alias has the fact of its catalog entry", () => {
    expect(seenOf("claude-haiku-4-5")).toEqual(STANDARD)
    expect(seenOf("claude-opus-4-6[1m]")).toEqual(STANDARD)
    expect(seenOf("claude-opus-4-7[1m]")).toEqual(HIGH)
  })

  it("seen: absent for an id that is not in the catalog", () => {
    const reg = makeTestRegistry()
    for (const id of ["claude-opus-6", "claude-opus-4-8-20260101", "claude-haiku-4-4"]) {
      registerAnthropicAdHocModelInto(reg.ctx.models, id)
      expect("seen" in anthropicAdapter.mediaLimits!(reg.resolveModel(id)), id).toBe(false)
    }
  })

  it("seen: the many-image rule does not resize an image that is at the seen size", () => {
    for (const id of modelIds) {
      const { seen, manyImages } = anthropicAdapter.mediaLimits!(resolveModel(id))
      expect(seen!.maxSide, id).toBeLessThanOrEqual(manyImages!.maxDimension)
    }
  })

  it("a model with no inputMimeTypes falls back to the provider default filtered by flags", () => {
    const { inputMimeTypes: _drop, ...noList } = CAPS_HAIKU_45
    expect(anthropicInputMimeTypes(noList)).toEqual([...ANTHROPIC_IMAGE_INPUT_MIME_TYPES])
    const { inputMimeTypes: _drop2, ...opusNoList } = CAPS_OPUS_48
    expect(anthropicInputMimeTypes(opusNoList)).toContain("text/csv")
    expect(anthropicInputMimeTypes()).toContain("application/pdf")
    for (const m of NEVER) expect(anthropicInputMimeTypes()).not.toContain(m)
  })
})
