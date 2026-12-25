/**
 * Tests of `cud build` and its stamp. The compiler, `codesign` and
 * `xcode-select` are fake scripts in a temporary folder that is first on `PATH`,
 * and the package is temporary too. No Swift build runs.
 *
 * @module lib/build-helper.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"

import { buildHelper, NO_COMPILER_EXIT, NO_WINDOW_SERVER_EXIT } from "./build-helper.ts"
import { HELPER_PROTOCOL, HELPER_VERSION } from "./client.ts"
import { HELPER_KEY } from "./embedded-helper.ts"
import * as helperStamp from "./helper-stamp.ts"
import { goodStamp, hashSources, readStamp, sourceVersions, stampPath } from "./helper-stamp.ts"

const NEED = { protocol: HELPER_PROTOCOL, helperVersion: HELPER_VERSION }

let dir = ""
let pkg = ""
let bin = ""
let env: Record<string, string> = {}
let errors: string[] = []
let spies: Array<{ mockRestore: () => void }> = []

/** Write an executable script. */
function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** The Swift sources of a helper with these versions. */
function sources(protocol = HELPER_PROTOCOL, helperVersion = HELPER_VERSION, more = ""): void {
  writeFileSync(
    join(pkg, "native", "Sources", "Router.swift"),
    `static let protocolVersion = ${protocol}\nstatic let helperVersion = ${helperVersion}\n${more}`,
  )
}

/** The fake compiler. It logs one line, runs `extra`, and writes a helper whose self-test exits with `selftest`. */
function compiler(selftest = 0, extra = ""): void {
  script(
    join(dir, "fake", "swiftc"),
    `echo compile >> '${dir}/compiles'
${extra}
for last; do :; done
printf '#!/bin/sh\\n# build %s\\n[ "$1" = --selftest ] && exit ${selftest}\\nexit 9\\n' "$$" > "$last"
chmod 755 "$last"`,
  )
}

const compiles = (): number =>
  existsSync(join(dir, "compiles"))
    ? readFileSync(join(dir, "compiles"), "utf8").trim().split("\n").length
    : 0

const build = (ifNeeded = true): Promise<number> => buildHelper({ packageDir: pkg, ifNeeded, env })

/** The bytes and the mtime of the binary and its stamp. */
const snapshot = (): unknown[] =>
  [bin, stampPath(bin)].map((p) => [readFileSync(p, "utf8"), statSync(p).mtimeMs])

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cu-build-"))
  pkg = join(dir, "pkg")
  bin = join(pkg, HELPER_KEY)
  mkdirSync(join(pkg, "native", "Sources"), { recursive: true })
  mkdirSync(join(dir, "fake"))
  mkdirSync(join(dir, "dev", "usr", "bin"), { recursive: true })
  writeFileSync(join(dir, "dev", "usr", "bin", "swiftc"), "")
  script(join(dir, "fake", "xcode-select"), `echo '${dir}/dev'`)
  script(join(dir, "fake", "codesign"), "exit 0")
  compiler()
  sources()
  env = { PATH: `${join(dir, "fake")}:/usr/bin:/bin` }
  errors = []
  spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation((m: string) => void errors.push(m)),
  ]
})
afterEach(() => {
  for (const s of spies) s.mockRestore()
  rmSync(dir, { recursive: true, force: true })
})

describe("cud build --if-needed", () => {
  test("the first run builds and writes a good stamp, and the second run changes nothing", async () => {
    expect(await build()).toBe(0)
    expect(goodStamp(bin, NEED)).toMatchObject({ format: 1, ...NEED })
    const before = snapshot()
    expect(await build()).toBe(0)
    expect(compiles()).toBe(1)
    expect(snapshot()).toEqual(before)
    expect(readdirSync(join(pkg, "native", "build")).sort()).toEqual([
      "ComputerUseHelper",
      "ComputerUseHelper.stamp.json",
    ])
  })

  test("a changed source, a changed binary, a missing stamp, and no --if-needed each build again", async () => {
    await build()
    sources(HELPER_PROTOCOL, HELPER_VERSION, "// a comment\n")
    expect(await build()).toBe(0)
    expect(compiles()).toBe(2)
    writeFileSync(bin, "a copy of an old helper")
    expect(goodStamp(bin, NEED)).toBeUndefined()
    expect(await build()).toBe(0)
    expect(compiles()).toBe(3)
    rmSync(stampPath(bin))
    expect(await build()).toBe(0)
    expect(compiles()).toBe(4)
    expect(await build(false)).toBe(0)
    expect(compiles()).toBe(5)
  })

  test("a failed compile, and a failed self-test, keep the old binary and its stamp", async () => {
    await build()
    const before = snapshot()
    sources(HELPER_PROTOCOL, HELPER_VERSION, "// new\n")
    compiler(0, "exit 4")
    expect(await build()).toBe(1)
    expect(errors.join()).toContain("swiftc failed (exit 4)")
    compiler(1)
    expect(await build()).toBe(1)
    expect(errors.join()).toContain("selftest failed (exit 1)")
    expect(snapshot()).toEqual(before)
    expect(readdirSync(join(pkg, "native", "build")).length).toBe(2)
  })

  test("a self-test with no window server names the cause, and keeps the old binary", async () => {
    await build()
    const before = snapshot()
    sources(HELPER_PROTOCOL, HELPER_VERSION, "// new\n")
    compiler(NO_WINDOW_SERVER_EXIT)
    expect(await build()).toBe(1)
    expect(errors.join()).toContain("selftest failed (this Mac runs with no WindowServer")
    expect(errors.join()).toContain("MA_COMPILE_NO_HELPER=1")
    expect(snapshot()).toEqual(before)
  })

  test("the exit code is the one of the Swift side, and the check comes before the other checks", () => {
    const src = (name: string) =>
      readFileSync(join(import.meta.dir, "..", "native", "Sources", name), "utf8")
    expect(src("WindowServer.swift")).toContain(`exitCode: Int32 = ${NO_WINDOW_SERVER_EXIT}`)
    const selfTest = src("SelfTest.swift")
    const gate = selfTest.indexOf("if WindowServer.isAbsent()")
    expect(gate).toBeGreaterThan(0)
    expect(gate).toBeLessThan(selfTest.indexOf("inputRouteChecks()"))
  })

  test("sources that change during the build give no new binary", async () => {
    compiler(0, `echo '// edit' >> '${pkg}/native/Sources/Router.swift'`)
    expect(await build()).toBe(1)
    expect(errors.join()).toContain("changed during the build")
    expect(existsSync(bin)).toBe(false)
    expect(readStamp(bin)).toBeUndefined()
  })

  test("sources that change directly after the read of the versions give no new binary", async () => {
    const real = helperStamp.sourceVersions
    spies.push(
      spyOn(helperStamp, "sourceVersions").mockImplementation((d) => {
        const versions = real(d)
        sources(HELPER_PROTOCOL, HELPER_VERSION + 1)
        return versions
      }),
    )
    expect(await build()).toBe(1)
    expect(errors.join()).toContain("changed during the build")
    expect(readStamp(bin)).toBeUndefined()
  })

  test("sources that are older than the client cannot give a good helper: no compile", async () => {
    sources(HELPER_PROTOCOL, HELPER_VERSION - 1)
    expect(await build()).toBe(1)
    writeFileSync(join(pkg, "native", "Sources", "Router.swift"), "// no versions\n")
    expect(await build()).toBe(1)
    expect(compiles()).toBe(0)
  })

  test("no compiler: its own exit code, and swiftc does not run", async () => {
    rmSync(join(dir, "dev", "usr", "bin", "swiftc"))
    expect(await build()).toBe(NO_COMPILER_EXIT)
    script(join(dir, "fake", "xcode-select"), "exit 2")
    expect(await build()).toBe(NO_COMPILER_EXIT)
    expect(errors.join()).toContain("Command Line Tools")
    expect(compiles()).toBe(0)
  })

  test("two runs at the same time compile one time, and both give exit 0", async () => {
    compiler(0, "sleep 0.5")
    const code = `
      const { buildHelper } = await import(${JSON.stringify(join(import.meta.dir, "build-helper.ts"))})
      process.exit(await buildHelper({ packageDir: ${JSON.stringify(pkg)}, ifNeeded: true }))
    `
    const run = () =>
      Bun.spawn([process.execPath, "-e", code], {
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      })
    const children = [run(), run()]
    expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0])
    const out = await Promise.all(children.map((c) => new Response(c.stdout).text()))
    expect(out.filter((o) => o.includes("up to date")).length).toBe(1)
    expect(compiles()).toBe(1)
    expect(goodStamp(bin, NEED)).toBeDefined()
  }, 20_000)
})

describe("the source hash and versions", () => {
  test("the hash sees a new file, a rename and the flags", () => {
    const src = join(pkg, "native", "Sources")
    const seen = new Set([hashSources(src, ["-O"]), hashSources(src, ["-Onone"])])
    writeFileSync(join(src, "A.swift"), "a")
    seen.add(hashSources(src, ["-O"]))
    rmSync(join(src, "A.swift"))
    writeFileSync(join(src, "B.swift"), "a")
    seen.add(hashSources(src, ["-O"]))
    expect(seen.size).toBe(4)
    rmSync(join(src, "B.swift"))
    writeFileSync(join(src, "notes.md"), "not a source")
    expect(seen.has(hashSources(src, ["-O"]))).toBe(true)
  })

  test("the real Router.swift gives the versions of the client", () => {
    expect(sourceVersions(join(import.meta.dir, "..", "native", "Sources"))).toEqual(NEED)
  })
})
