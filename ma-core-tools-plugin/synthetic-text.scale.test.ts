/**
 * The scale in the text line of an image (`tool_text.Read.image_summary`). A
 * model calculates click positions from this line, so each word counts.
 */

import { describe, expect, it } from "bun:test"

import { createCoreToolsSyntheticProvider } from "./synthetic-text.ts"

const provider = createCoreToolsSyntheticProvider()
const image = { subtype: "PNG", sizeBytes: 6000, width: 1456, height: 819 }
const line = (facts: Record<string, unknown>): string =>
  provider.text("tool_text.Read.image_summary", { ...image, ...facts } as never)

const START = "Pixel positions and points start at the top left corner of this image."

describe("the scale of an image", () => {
  it("a proved scale: multiply, and where the positions start", () => {
    expect(line({ scale: 0.65934, scaleProved: true })).toEndWith(
      ` To get points, multiply each pixel position by 0.65934. ${START}]`,
    )
  })

  it("a scale with no proof: the same, with the doubt", () => {
    const text = line({ scale: 0.65934, scaleProved: false })
    expect(text).toContain("by 0.65934 (can be wrong for this model: check the first click).")
    expect(text).toEndWith(` ${START}]`)
  })

  it("no scale: no number, and no start of the positions", () => {
    const text = line({ scaleProved: false })
    expect(text).toContain("No scale: do not calculate click positions from this image.")
    expect(text).not.toContain(START)
  })

  it("an image with no hints: nothing of this", () => {
    expect(line({})).not.toMatch(/scale|multiply|top left/i)
  })
})
