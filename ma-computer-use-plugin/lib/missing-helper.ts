/**
 * The tool error text when the helper binary is missing.
 *
 * Two cases. A dev checkout has the Swift sources, so the author can build the
 * helper. A compiled CLI has no sources and its user has no build tools (no
 * bun, no Xcode, no swiftc), so the text must not ask for a build.
 *
 * @module lib/missing-helper
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

/**
 * The grant sentence. macOS gives the helper the grants of the terminal app.
 * A new grant can apply only after the terminal app starts again (review M1).
 * Keep it the same as `Permissions.grantHint` in `native/Sources/Permissions.swift`
 * (a test compares the two).
 */
export const GRANT_HINT =
  "Give Accessibility, Screen Recording and Input Monitoring to the terminal app that runs " +
  "minimal-agent (System Settings > Privacy & Security). Then quit the terminal app, open it again, and try again."

/** `text` as one word of a POSIX shell. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * The build step for the agent in a dev checkout. The command has the full path,
 * so it runs from each folder.
 *
 * @param packageDir - The plugin package directory.
 * @param customHelper - The value of `CUD_HELPER`. The build does not make that
 *   file, so with it the build command would never help.
 */
export function buildHint(packageDir: string, customHelper?: string): string {
  if (customHelper) {
    return `CUD_HELPER selects the helper file ${customHelper}, and \`cud build\` does not change that file. Do not send this call again. Ask the user to replace the file or to remove CUD_HELPER.`
  }
  return (
    "Run this command one time (about 30 seconds):\n" +
    `  bun run ${shellQuote(join(packageDir, "bin", "cud.ts"))} build --if-needed\n` +
    "Exit code 0: call Computer again. Any other exit code: do not build again and do not send " +
    "this call again. Give the output to the user."
  )
}

/**
 * True when `packageDir` is a source checkout (it holds `native/Sources`).
 *
 * @param packageDir - The plugin package directory.
 * @param exists - Injectable for tests.
 * @returns True for a dev checkout.
 */
export function isSourceCheckout(
  packageDir: string,
  exists: (p: string) => boolean = existsSync,
): boolean {
  return exists(join(packageDir, "native", "Sources"))
}

/**
 * The error text for a missing helper.
 *
 * @param bin - The helper path that the handler looked for.
 * @param hint - The {@link buildHint} of a dev checkout. Undefined for a compiled CLI.
 * @returns The tool error text.
 */
export function missingHelperText(bin: string, hint: string | undefined): string {
  if (hint !== undefined) {
    return `Computer: the helper is not built (${bin}). ${hint}\nIf a permission is missing: ${GRANT_HINT}`
  }
  return (
    "Computer: this build of minimal-agent does not include the computer-use helper, " +
    "so the Computer tool is not available. Install a release that includes it. " +
    GRANT_HINT
  )
}
