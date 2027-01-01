/**
 * Makes the text of the terminal title (SPEC 7.1, item 3).
 *
 * @module lib/title
 */

import { cellWidth, cleanLine, cutCells } from "./text.ts"

/** The maximum width of each part, in cells. */
export const TITLE_CELLS = Object.freeze({ session: 40, agent: 12, folder: 20 })

const SEPARATOR = " \u00b7 "
const PRODUCT = "minimal-agent"

/** The parts of a title. None of them is trusted. */
export interface TitleParts {
  readonly sessionTitle?: string | null
  readonly agentName?: string | null
  /** The result of {@link folderLabel}. */
  readonly folder?: string | null
}

/** Clean and cut one part. A part that shows nothing is empty. */
function part(text: string | null | undefined, cells: number): string {
  const clean = cleanLine(text ?? "")
  return cellWidth(clean) === 0 ? "" : cutCells(clean, cells)
}

/**
 * Make the title: the session title and the agent name. With no session
 * title: the agent name, or the product name, and the folder. An absent part
 * goes away with its separator.
 */
export function composeTitle(parts: TitleParts): string {
  const session = part(parts.sessionTitle, TITLE_CELLS.session)
  const agent = part(parts.agentName, TITLE_CELLS.agent)
  const shown =
    session === ""
      ? [agent === "" ? PRODUCT : agent, part(parts.folder, TITLE_CELLS.folder)]
      : [session, agent]
  return shown.filter((text) => text !== "").join(SEPARATOR)
}

/** The last part of a POSIX directory, `~` for the home directory. */
export function folderLabel(directory: string, home: string): string {
  const trim = (path: string): string => path.replace(/(?<=.)\/+$/, "")
  const path = trim(directory)
  if (path !== "" && path === trim(home)) return "~"
  return path === "/" ? path : path.slice(path.lastIndexOf("/") + 1)
}
