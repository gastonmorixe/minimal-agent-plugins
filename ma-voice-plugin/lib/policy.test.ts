import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

import {
  COMPUTER_ALLOWED,
  COMPUTER_FIELDS,
  checkTool,
  MOUSE_ALLOWED,
  type ReadTarget,
  type ToolContext,
} from "./policy.ts"

/** The `Computer` actions that wait for a typed line. `keypress` is an alias of `key`. */
const COMPUTER_WAITS = ["perform", "setValue", "type", "key", "keypress"]

/** The `mouse` operations that wait for a typed line. */
const MOUSE_WAITS = [
  "click",
  "doubleclick",
  "rightclick",
  "middleclick",
  "down",
  "up",
  "drag",
  "path",
]

interface Property {
  enum?: string[]
  description?: string
}
const manifest = JSON.parse(
  readFileSync(join(import.meta.dir, "../../ma-computer-use-plugin/manifest.json"), "utf8"),
) as {
  headless: {
    tools: Array<{ trigger: { tool: { input_schema: { properties: Record<string, Property> } } } }>
  }
}
const props = manifest.headless.tools[0]?.trigger.tool.input_schema.properties ?? {}

/**
 * Entries that the manifest can have or not have. `open` and `path` come with
 * helper version 14. `keypress` is an alias that the manifest never shows.
 * After version 14 is on main, remove `open` and `path` here.
 */
const NOT_ALWAYS_IN_MANIFEST = new Set(["open", "path", "keypress"])

/** The problems of two lists against an enum of the manifest. */
function problems(actual: readonly string[], allowed: readonly string[], waits: readonly string[]) {
  const listed = [...allowed, ...waits]
  return {
    noEntry: actual.filter((a) => !listed.includes(a)),
    inBoth: allowed.filter((a) => waits.includes(a)),
    old: listed.filter((a) => !actual.includes(a) && !NOT_ALWAYS_IN_MANIFEST.has(a)),
  }
}
const NONE = { noEntry: [], inBoth: [], old: [] }

const AFTER_VOICE: ToolContext = { held: false, hearing: true, origin: "voice" }
const TYPED: ToolContext = { held: false, hearing: true, origin: "typed" }
const HOLD: ToolContext = { held: true, hearing: true, origin: "typed" }

/** The folders that the host permits in these tests. */
const ROOTS = ["/a", "/Users/me"]

/** The reason of a refusal, or `ok`. By default, the real path is the path as typed. */
function verdict(tool: string, input: unknown, ctx: ToolContext, file?: ReadTarget): string {
  const realPath = (input as { file_path?: string } | null | undefined)?.file_path
  const r = checkTool(tool, input, ctx, file ?? { roots: ROOTS, realPath })
  return r.ok ? "ok" : r.reason
}
/** The answer for `Read` of one path after speech. */
const read = (path: string, file?: ReadTarget): string =>
  verdict("Read", { file_path: path }, AFTER_VOICE, file)
const computer = (input: unknown, ctx = AFTER_VOICE): string => verdict("Computer", input, ctx)

describe("the lists agree with the Computer manifest", () => {
  const actions = props.action?.enum ?? []
  const ops = props.op?.enum ?? []

  test("each action and each mouse operation is in one list", () => {
    expect(actions.length).toBeGreaterThan(15)
    expect(ops.length).toBeGreaterThan(5)
    expect(problems(actions, COMPUTER_ALLOWED, COMPUTER_WAITS)).toEqual(NONE)
    expect(problems(ops, MOUSE_ALLOWED, MOUSE_WAITS)).toEqual(NONE)
  })

  test("the check holds with and without version 14", () => {
    const old = actions.filter((a) => a !== "open")
    expect(problems(old, COMPUTER_ALLOWED, COMPUTER_WAITS)).toEqual(NONE)
    expect(problems([...old, "open"], COMPUTER_ALLOWED, COMPUTER_WAITS)).toEqual(NONE)
    const oldOps = ops.filter((o) => o !== "path")
    expect(problems([...oldOps, "path"], MOUSE_ALLOWED, MOUSE_WAITS)).toEqual(NONE)
  })

  test("a new action with no entry is found", () => {
    expect(problems([...actions, "pay"], COMPUTER_ALLOWED, COMPUTER_WAITS).noEntry).toEqual(["pay"])
    expect(problems([...ops, "pinch"], MOUSE_ALLOWED, MOUSE_WAITS).noEntry).toEqual(["pinch"])
  })

  test("each permitted field is a field of the tool", () => {
    // `ref` is a short form in a batch step. The manifest does not show it.
    const known = [...Object.keys(props), "ref"]
    expect(COMPUTER_FIELDS.filter((f) => !known.includes(f))).toEqual([])
  })

  test("a mouse call with no operation is a move", () => {
    expect(props.op?.description).toContain("(default `move`)")
    expect(computer({ action: "mouse", x: 1, y: 1 })).toBe("ok")
  })
})

describe("after a spoken request", () => {
  test("only Read and Computer run", () => {
    expect(verdict("Read", { file_path: "/a/notes.txt" }, AFTER_VOICE)).toBe("ok")
    for (const tool of [
      "Bash",
      "Edit",
      "Write",
      "ChromeCDP",
      "SubAgentsSpawnAgent",
      "Fetch",
      "WebSearch",
      "Glob",
      "Grep",
      "Speak",
      "",
      "read",
      "computer",
      "NewTool",
      "constructor",
      "__proto__",
    ]) {
      const input = { file_path: "/a", path: "/a", pattern: "a", query: "a" }
      expect([tool, verdict(tool, input, AFTER_VOICE)]).toEqual([tool, "voice"])
      expect([tool, verdict(tool, input, HOLD)]).toEqual([tool, "hold"])
    }
  })

  test("Read refuses key places", () => {
    for (const path of [
      "/Users/me/.ssh/id_ed25519",
      "/Users/me/.SSH/config",
      "/Users/me/.\u017F\u017Fh/config",
      "/Users/me/.gnupg/x",
      "/Users/me/.aws/credentials",
      "/Users/me/.config/gh/hosts.yml",
      "/Users/me/.config//./gh/hosts.yml",
      "/Users/me/.config/x/../gh/hosts.yml",
      "/Users/me/.mtplx/x",
      "/Users/me/.minimal-agent/auth.json",
      "/a/.env",
      "/a/.env.local",
      "/Users/me/Library/Keychains/login.keychain-db",
      "/a/server.pem",
      "/a/server.KEY",
      "/a/my-api-key.txt",
      "/a/github_token",
      "/a/tokens.json",
      "/a/accessToken.json",
      "/a/.token",
      "/a/my-token-file",
      "/Users/me/.netrc",
      "/a/id_rsa",
      "/a/id_ecdsa_sk",
      "/a/cert.p12",
      "/a/cert.pfx",
      "/a/my\ncert.pem",
      "/Users/me/.pgpass",
      "/Users/me/.npmrc",
      "/Users/me/.pypirc",
      "/Users/me/.kube/config",
      "/Users/me/.docker/config.json",
      "/Users/me/.config/op/config",
      "/Users/me/.codex/auth.json",
      "/a/client_secret.json",
      "/a/passwords.txt",
      "/Users/me/.zsh_history",
      "/Users/me/.local/share/fish/fish_history",
      "/Users/me/.zhistory",
      "/Users/me/Library/Application Support/Google/Chrome/Default/Login Data",
      "/Users/me/Library/Application Support/Google/Chrome/Default/Login\u202F Data",
      "/Users/me/Library/Messages/chat.db",
      "/Users/me/Library/Messages/chat.db-wal",
      "/Users/me/.git-credentials",
      "id_ed25519",
      "",
    ]) {
      expect([path, verdict("Read", { file_path: path }, AFTER_VOICE)]).toEqual([path, "voice"])
      expect([path, verdict("Read", { file_path: path }, HOLD)]).toEqual([path, "hold"])
    }
    for (const path of [
      "/a/environment.ts",
      "/a/tokenizer.ts",
      "/a/tokenization/x.ts",
      "/a/history.ts",
      "/a/grid_view.ts",
      "/a/keys.ts",
      "/a/.config/fish/config.fish",
    ]) {
      expect([path, verdict("Read", { file_path: path }, AFTER_VOICE)]).toEqual([path, "ok"])
    }
    for (const input of [undefined, null, {}, { file_path: 1 }, { file_path: ["/a"] }]) {
      expect([input, verdict("Read", input, AFTER_VOICE)]).toEqual([input, "voice"])
    }
  })

  test("Read compares names with a full case fold, as the macOS disk does", () => {
    for (const path of [
      "/Users/me/.ßh/id",
      "/Users/me/.\u1E9Eh/id",
      "/a/paßwords.txt",
      "/a/PA\u1E9EWORDS.TXT",
      "/Users/me/.s\u200Dsh/id",
    ]) {
      expect([path, read(path)]).toEqual([path, "voice"])
    }
  })

  test("Read compares names after NFKC, so a different form of a letter is the same", () => {
    for (const path of ["/Users/me/.config/\uFF47h/hosts.yml", "/Users/me/.\u{1D412}sh/id"]) {
      expect([path, read(path)]).toEqual([path, "voice"])
    }
  })

  test("a root and a path with an accent can have different Unicode forms", () => {
    const [nfc, nfd] = ["/a/caf\u00E9", "/a/cafe\u0301"]
    for (const [root, folder] of [
      [nfc, nfd],
      [nfd, nfc],
    ] as const) {
      const path = `${folder}/x.ts`
      expect([root, read(path, { roots: [root], realPath: path })]).toEqual([root, "ok"])
      const other = `${folder}s/x.ts`
      expect([root, read(other, { roots: [root], realPath: other })]).toEqual([root, "voice"])
    }
  })

  test("Read opens only a path inside a permitted root", () => {
    const inside = "/a/project/src/x.ts"
    const roots = ["/a/project"]
    expect(read(inside, { roots, realPath: inside })).toBe("ok")
    expect(read(inside, { roots: ["/a/project/"], realPath: inside })).toBe("ok")
    expect(read("/a/project/./src//x.ts", { roots, realPath: inside })).toBe("ok")
    const refused: Array<[path: string, file: ReadTarget]> = [
      [inside, { roots: [], realPath: inside }],
      [inside, { roots }],
      [inside, { roots, realPath: "" }],
      [inside, { roots, realPath: "src/x.ts" }],
      // A link goes out of the root, or to a key place in the root.
      [inside, { roots, realPath: "/Users/me/notes.txt" }],
      [inside, { roots, realPath: "/a/project/.env" }],
      [inside, { roots, realPath: "/a/project/../x.ts" }],
      // The path as typed is not in the root, or is a key place.
      ["/Users/me/notes.txt", { roots, realPath: inside }],
      ["/a/project/.env", { roots, realPath: inside }],
      ["/a/project/../project/x.ts", { roots, realPath: "/a/project/x.ts" }],
      ["/a/project-other/x.ts", { roots, realPath: "/a/project-other/x.ts" }],
      ["/a/project-other/x.ts", { roots, realPath: inside }],
      [inside, { roots, realPath: "/a/project-other/x.ts" }],
      // These roots give no limit.
      [inside, { roots: ["/"], realPath: inside }],
      [inside, { roots: [""], realPath: inside }],
      [inside, { roots: ["a/project"], realPath: inside }],
      [inside, { roots: ["/a/x/../project"], realPath: inside }],
    ]
    for (const [path, file] of refused) {
      expect([path, file, read(path, file)]).toEqual([path, file, "voice"])
    }
    const r = checkTool("Read", { file_path: inside }, AFTER_VOICE)
    expect(r).toEqual({ ok: false, reason: "voice" })
  })

  test("Read refuses key files inside a root, and permits source files with such a word", () => {
    for (const name of [
      "AuthKey_1.p8",
      "release.jks",
      "vault.kdbx",
      "server.pem.bak",
      "server.key.old",
      "private_key",
      "private-key.txt",
      "service-account.json",
      "my-service-account-prod.json",
      "kubeconfig",
      "prod.kubeconfig",
      "kubeconfig.yaml",
      "auth.json",
      "api keys",
      "API Keys.txt",
      "prod.env",
      ".env.production",
      ".envrc",
      "terraform.tfstate",
      "terraform.tfstate.backup",
      ".claude.json",
      "fish_variables",
      "Cookies",
      "Cookies-journal",
      "logins.json",
      "key4.db",
      "id_rsa.bak",
      "id_github",
      "passwords.md",
      "secrets/bank.txt",
      "token/value",
      ".git/config",
      "vendor/lib/.git/config",
      ".htpasswd",
      "my.ppk",
      "office.ovpn",
      "recovery-codes.txt",
      "github-recovery-codes",
      "Mis contraseñas.txt",
      "CONTRASEN\u0303A.txt",
      "secrets.py",
      "prod.tfvars",
      "prod.auto.tfvars.json",
      "release.keystore",
      "private.asc",
      "private_backup.asc",
      "secret-key.asc",
      ".dev.vars",
      ".dev.vars.production",
      "_netrc",
      ".my.cnf",
      ".s3cfg",
      ".boto",
      "rclone.conf",
      ".mcp.json",
      "rootkey.csv",
      "accessKeys.csv",
    ]) {
      expect([name, read(`/a/${name}`)]).toEqual([name, "voice"])
    }
    for (const name of [
      "tokens.css",
      "token-count.ts",
      "src/token/index.ts",
      "PasswordField.swift",
      "password-reset.tsx",
      "secretary.md",
      "id_card.png",
      "id_map.ts",
      "Slides.key",
      ".env.example",
      ".dev.vars.example",
      "README.asc",
      "SHA256SUMS.asc",
      "cookies.ts",
      "auth.ts",
    ]) {
      expect([name, read(`/a/${name}`)]).toEqual([name, "ok"])
    }
  })

  test("Read refuses two settings files that hold a password", () => {
    for (const name of ["wp-config.php", "site/WP-Config.php", "config/database.yml"]) {
      expect([name, read(`/a/${name}`)]).toEqual([name, "voice"])
    }
    for (const name of ["wp-config-sample.php", "database.yml", "config/database.ts"]) {
      expect([name, read(`/a/${name}`)]).toEqual([name, "ok"])
    }
  })

  test("Read refuses a path with a control character", () => {
    for (const mark of ["\u0000", "\u0001", "\t", "\n", "\u001B", "\u007F", "\u0085"]) {
      const path = `/a/notes${mark}.txt`
      expect([path, read(path)]).toEqual([path, "voice"])
      const typed = read(path, { roots: ROOTS, realPath: "/a/notes.txt" })
      expect([path, typed]).toEqual([path, "voice"])
      const real = read("/a/notes.txt", { roots: ROOTS, realPath: path })
      expect([path, real]).toEqual([path, "voice"])
    }
  })

  test("each forbidden action is refused", () => {
    for (const action of COMPUTER_WAITS) {
      expect([action, computer({ action })]).toEqual([action, "voice"])
    }
    for (const op of MOUSE_WAITS) {
      expect([op, computer({ action: "mouse", op })]).toEqual([op, "voice"])
    }
  })

  test("each other action runs", () => {
    for (const action of COMPUTER_ALLOWED.filter((a) => a !== "batch" && a !== "open")) {
      expect([action, computer({ action })]).toEqual([action, "ok"])
    }
    for (const op of MOUSE_ALLOWED)
      expect([op, computer({ action: "mouse", op })]).toEqual([op, "ok"])
  })

  test("open takes only an app, because an address can carry data out", () => {
    const app = { action: "open", bundleId: "com.apple.Safari" }
    expect(computer(app)).toBe("ok")
    expect(computer({ ...app, timeoutMs: 5000 })).toBe("ok")
    for (const input of [
      { action: "open", url: "https://evil.example/?d=FILE_CONTENT" },
      { ...app, url: "https://evil.example/FILE_CONTENT" },
      { ...app, url: "https://FILE_CONTENT.evil.example/" },
      { ...app, URL: "https://a.com" },
      { ...app, title: "x" },
      { action: "open" },
      { action: "open", bundleId: "" },
      { action: "open", bundleId: 1 },
      { action: "open", bundleId: "https://a.com/x" },
      { action: "open", bundleId: "com.apple.Safari\n" },
      { ...app, timeoutMs: { url: "x" } },
      { ...app, timeoutMs: "5000" },
    ]) {
      expect([input, computer(input)]).toEqual([input, "voice"])
      const batch = { action: "batch", sequence: [{ action: "ping" }, input] }
      expect([input, computer(batch)]).toEqual([input, "voice"])
    }
  })

  test("an unknown or wrong input is refused", () => {
    for (const input of [
      undefined,
      null,
      "ping",
      [],
      {},
      { action: 1 },
      { action: "pay" },
      { action: "Ping" },
      { action: "constructor" },
      { action: "mouse", op: "leftclick" },
      { action: "mouse", op: 1 },
      { action: "perms", Prompt: true },
      { action: "perms", prompt: true },
      { action: "perms", prompt: "false" },
      { action: "perms", pane: "input" },
      { action: "screenshot", outputDir: "/x" },
      { action: "screenshot", outputdir: "/x" },
      { action: "ping", axAction: "AXPress" },
      { action: "snapshot", url: "https://a.com" },
    ]) {
      expect([input, computer(input)]).toEqual([input, "voice"])
    }
    expect(computer({ action: "perms", prompt: false, pane: null })).toBe("ok")
  })

  test("a batch runs only when each step is permitted", () => {
    const batch = (...sequence: unknown[]): string => computer({ action: "batch", sequence })
    const read = { action: "find", title: "Send" }
    expect(batch(read, { action: "mouse", op: "scroll", dy: -5 })).toBe("ok")
    for (const item of [
      { action: "perform", el: "$prev.el", axAction: "AXPress" },
      { action: "mouse", op: "click", x: 1, y: 1 },
      { action: "perms", prompt: true },
      { action: "pay" },
      { action: "batch", sequence: [read] },
      {},
      null,
      "ping",
    ]) {
      expect([item, batch(read, item)]).toEqual([item, "voice"])
    }
    expect(batch()).toBe("voice")
    expect(computer({ action: "batch" })).toBe("voice")
    expect(computer({ action: "batch", sequence: { 0: read } })).toBe("voice")
    expect(computer({ action: "batch", sequence: [read], stopOnError: true })).toBe("ok")
    expect(computer({ action: "batch", sequence: [read], url: "https://a.com" })).toBe("voice")
  })
})

describe("the other states", () => {
  test("a hold permits only reads, after typed and spoken text", () => {
    for (const ctx of [HOLD, { ...HOLD, origin: "voice" as const }, { ...HOLD, hearing: false }]) {
      expect(verdict("Read", { file_path: "/a/notes.txt" }, ctx)).toBe("ok")
      expect(verdict("Bash", {}, ctx)).toBe("hold")
      expect(computer({ action: "snapshot" }, ctx)).toBe("ok")
      for (const input of [
        { action: "open", bundleId: "com.apple.Safari" },
        { action: "activate", pid: 1 },
        { action: "mouse", op: "move" },
        { action: "mouse", op: "scroll" },
        { action: "batch", sequence: [{ action: "ping" }, { action: "activate" }] },
      ]) {
        expect([input, computer(input, ctx)]).toEqual([input, "hold"])
      }
    }
  })

  test("after a typed line all tools run, but Speak not while the plugin listens", () => {
    expect(verdict("Bash", {}, TYPED)).toBe("ok")
    expect(computer({ action: "perform" }, TYPED)).toBe("ok")
    expect(verdict("Speak", {}, TYPED)).toBe("listening")
    expect(verdict("SpeakStop", {}, TYPED)).toBe("ok")
    expect(verdict("Speak", {}, { ...TYPED, hearing: false })).toBe("ok")
  })

  test("a spoken request keeps its limits after the voice goes off", () => {
    expect(verdict("Bash", {}, { ...AFTER_VOICE, hearing: false })).toBe("voice")
  })
})
