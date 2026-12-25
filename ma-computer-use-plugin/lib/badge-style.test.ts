/**
 * The style of the status badge: where the setting comes from, and how it goes
 * to the helper. All helpers here are fakes on a private socket.
 *
 * @module lib/badge-style.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { runWithDeps } from "../handlers/computer.ts"

import {
  BADGE_STYLE_ENV,
  BADGE_STYLE_HEADER,
  BADGE_STYLES,
  type BadgeStyle,
  badgeStyle,
} from "./badge-style.ts"
import type { PluginLogger, TUIContext } from "./types.ts"

type Env = Record<string, string | undefined>

let home = ""
let warnings: string[] = []
const log = {
  warn: (_tag: string, text: string) => void warnings.push(text),
} as unknown as PluginLogger

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cu-badge-"))
  warnings = []
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

/** Write the plugin block of the config file, and give the environment that reads it. */
function config(block: unknown, env: Env = {}): Env {
  const text = `{ // a comment\n "plugins": { "ma-computer-use": ${JSON.stringify(block)}, } }`
  writeFileSync(join(home, "config.jsonc"), text)
  return { MINIMAL_AGENT_HOME: home, ...env }
}

describe("badgeStyle: the order of the setting", () => {
  test("the default is regular, with no warning", () => {
    expect(badgeStyle({ MINIMAL_AGENT_HOME: home }, log)).toBe("regular")
    expect(badgeStyle(config({}), log)).toBe("regular")
    expect(badgeStyle(config(null), log)).toBe("regular")
    expect(warnings).toEqual([])
  })

  test("the config gives each style", () => {
    for (const style of BADGE_STYLES) {
      expect(badgeStyle(config({ badgeStyle: style }), log)).toBe(style)
    }
    expect(warnings).toEqual([])
  })

  test("the environment wins over the config, and an empty variable is not set", () => {
    expect(badgeStyle(config({ badgeStyle: "clear" }, { [BADGE_STYLE_ENV]: "tinted" }))).toBe(
      "tinted",
    )
    expect(badgeStyle(config({ badgeStyle: "clear" }, { [BADGE_STYLE_ENV]: " " }))).toBe("clear")
  })

  test("MINIMAL_AGENT_CONFIG and config.json also work", () => {
    const body = JSON.stringify({ plugins: { "ma-computer-use": { badgeStyle: "tinted" } } })
    const file = join(home, "other.json")
    writeFileSync(file, body)
    expect(badgeStyle({ MINIMAL_AGENT_HOME: home, MINIMAL_AGENT_CONFIG: file })).toBe("tinted")
    writeFileSync(join(home, "config.json"), body)
    expect(badgeStyle({ MINIMAL_AGENT_HOME: home })).toBe("tinted")
  })

  test("an unknown value gives regular and one warning that names the source and the values", () => {
    const fromConfig = config({ badgeStyle: "shiny" })
    expect(badgeStyle(fromConfig, log)).toBe("regular")
    expect(badgeStyle(fromConfig, log)).toBe("regular")
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('plugins["ma-computer-use"].badgeStyle')
    expect(warnings[0]).toContain('"shiny"')
    expect(warnings[0]).toContain("regular, tinted, clear")

    // Also when the config has a good value: a wrong variable does not use it.
    const fromEnv = config({ badgeStyle: "clear" }, { [BADGE_STYLE_ENV]: "Glossy" })
    expect(badgeStyle(fromEnv, log)).toBe("regular")
    expect(warnings).toHaveLength(2)
    expect(warnings[1]).toContain(BADGE_STYLE_ENV)
  })

  test("a wrong type or a broken file never throws", () => {
    expect(badgeStyle(config({ badgeStyle: 7 }), log)).toBe("regular")
    expect(warnings).toHaveLength(1)
    writeFileSync(join(home, "config.jsonc"), "{ not json")
    expect(badgeStyle({ MINIMAL_AGENT_HOME: home }, log)).toBe("regular")
    expect(badgeStyle({ MINIMAL_AGENT_CONFIG: home }, log)).toBe("regular")
  })
})

describe("the style on its way to the helper", () => {
  /** The route and the style header of each request, in order. */
  let seen: Array<[string, string | null]> = []
  let bodies: string[] = []
  let server: ReturnType<typeof Bun.serve>
  let sock = ""

  beforeEach(() => {
    seen = []
    bodies = []
    sock = join(home, "cud.sock")
    server = Bun.serve({
      unix: sock,
      fetch: async (req) => {
        const route = new URL(req.url).pathname.slice(1)
        seen.push([route, req.headers.get(BADGE_STYLE_HEADER)])
        bodies.push(await req.text())
        return Response.json(
          route === "inputSession" ? { ok: true, session: "s1" } : { ok: true, apps: [] },
        )
      },
    })
  })
  afterEach(() => server.stop(true))

  async function call(input: Record<string, unknown>, env: Env): Promise<string> {
    const ctx = {
      trigger: { type: "tool", name: "Computer", input },
      packageDir: "/pkg",
      cwd: home,
      log,
    } as unknown as TUIContext
    const r = await runWithDeps(ctx, {
      env: { CUD_DIR: home, CUD_SOCK: sock, ...env },
      // Any file: it only has to exist. `ensure` starts nothing.
      extract: () => ({ ok: true, path: import.meta.path }),
      ensure: async (deps) => {
        await deps.probe?.()
        return { ok: true }
      },
      lease: false,
    })
    return r.kind === "tool_result" ? r.content : ""
  }
  const styles = (): Array<string | null> => seen.filter(([r]) => r !== "ping").map(([, s]) => s)

  test("only the first request of a call has it, after the ping", async () => {
    const sequence = [{ action: "apps" }, { action: "apps" }, { action: "apps" }]
    await call({ action: "batch", sequence }, config({ badgeStyle: "tinted" }))
    expect(seen[0]).toEqual(["ping", null])
    expect(styles()).toEqual(["tinted", null, null])
  })

  test("a change of the config is in the next call, with no restart, also back to regular", async () => {
    for (const style of ["clear", "tinted", "regular"] satisfies BadgeStyle[]) {
      await call({ action: "apps" }, config({ badgeStyle: style }))
    }
    expect(styles()).toEqual(["clear", "tinted", "regular"])
  })

  test("two sessions: each call sends its own style one time", async () => {
    const a = config({}, { [BADGE_STYLE_ENV]: "tinted" })
    const b = config({}, { [BADGE_STYLE_ENV]: "clear" })
    const sequence = [{ action: "apps" }, { action: "apps" }]
    await Promise.all([
      call({ action: "batch", sequence }, a),
      call({ action: "batch", sequence }, b),
    ])
    expect(styles().filter((s) => s !== null)).toHaveLength(2)
    expect(styles()).toHaveLength(4)
  })

  test("the model does not see it: not in the body, the result or the tool", async () => {
    const env = config({ badgeStyle: "neon" })
    const content = await call({ action: "apps" }, env)
    expect(styles()).toEqual(["regular"])
    expect(warnings).toHaveLength(1)
    const manifest = readFileSync(join(import.meta.dir, "..", "manifest.json"), "utf8")
    for (const text of [content, manifest, ...bodies]) expect(text).not.toMatch(/badge|neon/i)
  })
})

describe("the Swift side", () => {
  const swift = (name: string): string =>
    readFileSync(join(import.meta.dir, "..", "native", "Sources", name), "utf8")

  test("knows the same styles and the same header", () => {
    const code = swift("StatusState.swift")
    expect(code).toContain(
      `enum BadgeStyle: String, CaseIterable {\n    case ${BADGE_STYLES.join(", ")}\n`,
    )
    expect(code).toContain(`static let header = "${BADGE_STYLE_HEADER}"`)
  })

  test("sets the style in the work queue, before the request runs", () => {
    const code = swift("HTTPServer.swift")
    const work = code.slice(code.indexOf("work.async {"))
    const at = work.indexOf("StatusFeed.shared.use(style)")
    const gone = work.indexOf("if gone() { return }")
    // An absent line gives -1, and each index is more than that.
    expect(gone).toBeGreaterThanOrEqual(0)
    expect(at).toBeGreaterThan(gone)
    expect(at).toBeLessThan(work.indexOf("self.handler(route, body, gone"))
  })
})
