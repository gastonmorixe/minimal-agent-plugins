import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { expect, test } from "bun:test"

const root = join(import.meta.dir, "..")
const forbidden = [
  "process.stdout.columns",
  "process.stderr?.rows",
  "process.stdin.getWindowSize()",
  "globalThis.process['stdout'][`columns`]",
  "(process.stdout as unknown as { columns?: number }).columns",
  "process.env.COLUMNS",
  "process['env']?.['LINES']",
  "import proc from 'node:process'; const host = proc; host.stdout.rows",
  "import * as node from 'node:process'; const stream = node.stderr; stream.getWindowSize?.()",
  "import { stdout as out, env as vars } from 'node:process'; out!.columns",
  "vars.LINES",
  "const { stdin: input } = process; const { rows: height } = input",
  "const { env: { ['COLUMNS']: width } } = process",
  "const { stdout: { columns = 80 } } = process",
  "let lines; ({ LINES: lines } = process.env)",
  "const { stderr } = require('node:process'); stderr['rows']",
  "Bun.env.COLUMNS",
  "const { env: runtime } = globalThis.Bun; runtime['LINES']",
  "import { env as bunEnv } from 'bun'; (bunEnv as unknown as Record<string,string>).COLUMNS",
  "import * as bun from 'bun'; const { LINES } = bun.env",
  "(Bun.stderr as unknown as { rows?: number }).rows",
  "function size({ columns } = process.stdout) { return columns }",
  "const { env: config } = await import('node:process'); config.LINES",
]
const allowed = [
  "Bun.env.TERM",
  "Bun.stdout.write('example')",
  "function localBun(Bun) { return Bun.env.COLUMNS }",
  "child.pty.getWindowSize()",
  "child.process.stdout.columns",
  "ctx.env.LINES",
  "process.stdout.isTTY",
  "process.env.TERM",
  "process.env.COLUMNS = '80'",
  "function local(process) { return process.stdout.columns }",
  "function nested(out) { return out.columns }",
  "function other() { const { rows } = child.stdout; return rows }",
  "const example = 'process.stdout.columns' // process.env.LINES",
]

type Diagnostic = {
  code: string
  message: string
  filename: string
  severity: string
  labels: { span: { line: number } }[]
}

test("project lint rejects host size reads only in production plugins and kits", () => {
  // Run the actual project config, without putting invalid files in a real plugin.
  const tmp = join(root, "tmp")
  mkdirSync(tmp, { recursive: true })
  const cwd = mkdtempSync(join(tmp, "display-size-"))
  try {
    copyFileSync(join(root, ".oxlintrc.json"), join(cwd, ".oxlintrc.json"))
    for (const name of ["node_modules", "scripts"]) {
      symlinkSync(join(root, name), join(cwd, name), "dir")
    }
    const files = [
      "ma-demo-plugin/bin/preview.ts",
      "ma-demo-kit/index.ts",
      "ma-demo-plugin/handler.test.ts",
      "ma-demo-plugin/tests/example.ts",
      "ma-demo-plugin/__fixtures__/example.ts",
      "ma-demo-plugin/fixtures/example.ts",
      "ma-demo-plugin/scripts/build.ts",
    ]
    for (const file of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true })
      writeFileSync(join(cwd, file), [...forbidden, ...allowed].join(";\n"))
    }
    const run = Bun.spawnSync([join(root, "node_modules/.bin/oxlint"), "-f", "json", ...files], {
      cwd,
    })
    const { diagnostics } = JSON.parse(run.stdout.toString()) as { diagnostics: Diagnostic[] }
    const hits = diagnostics.filter((item) => item.code?.includes("no-host-display-size"))
    const actual = hits.map((item) => `${item.filename}:${item.labels[0]?.span.line}`).sort()
    const expected = files
      .slice(0, 2)
      .flatMap((file) => forbidden.map((_, i) => `${file}:${i + 1}`))
    expect(actual).toEqual(expected.sort())
    expect(run.exitCode).toBe(1)
    for (const hit of hits) {
      expect(hit.severity).toBe("error")
      expect(hit.message).toContain("declarative view")
      expect(hit.message).toContain("opt-in host capability")
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
