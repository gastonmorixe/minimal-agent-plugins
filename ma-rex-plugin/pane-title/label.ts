/**
 * Title cleanup, and the test for a label that no person selected.
 *
 * @module rex/pane-title/label
 */

/** The maximum length of a title, in code points. Rex permits 128 characters. */
export const TITLE_MAX_CODE_POINTS = 80

/** Control characters, and the line and paragraph separators. */
const CONTROL = /[\p{Cc}\u2028\u2029]/gu

/** Format characters: zero-width, direction, byte order mark, tag characters. */
const INVISIBLE = /\p{Cf}/gu

/**
 * Make a title safe for a label. The title is model output and is not trusted.
 * The result can be empty: then there is nothing to write.
 */
export function cleanTitle(raw: string): string {
  const line = raw
    .toWellFormed()
    .replace(CONTROL, " ")
    .replace(INVISIBLE, "")
    .replace(/\s+/g, " ")
    .trim()
  return Array.from(line).slice(0, TITLE_MAX_CODE_POINTS).join("").trim()
}

/**
 * True if Rex made the label: the last part of the flavor (`shell`), or
 * `Block ` and the last 8 digits of the block id. Rex does not tell who set a
 * label, so a person who selects one of these names looks like the default.
 */
export function isDefaultLabel(label: string, flavor: string, block: string): boolean {
  if (label === `Block ${block.slice(-8)}`) return true
  const name = flavor.slice(flavor.lastIndexOf(".") + 1)
  return name !== "" && label === name
}
