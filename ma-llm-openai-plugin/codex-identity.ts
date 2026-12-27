/**
 * Codex client identity constants and User-Agent builder for ChatGPT OAuth.
 *
 * The format comes from `codex-rs/login/src/auth/default_client.rs`, the OS
 * part from {@link codexOsInfo}, and the terminal part from
 * `codex-rs/terminal-detection/src/lib.rs`. One difference is intentional: a
 * terminal value that names this host is not sent.
 *
 * @module llm/providers/openai/codex-identity
 */

import { type CodexOsInfo, codexOsInfo } from "./codex-os-info.ts"

/** First-party Codex CLI originator value sent on ChatGPT OAuth traffic. */
export const CODEX_ORIGINATOR = "codex_cli_rs"

/** Released `openai/codex` semver (`rust-v0.180.0`) sent on ChatGPT OAuth traffic. */
export const CODEX_CLIENT_VERSION = "0.180.0"

type Env = Readonly<Record<string, string | undefined>>

/** Optional overrides for deterministic unit tests of {@link buildCodexUserAgent}. */
export interface CodexUserAgentOpts {
  os?: CodexOsInfo
  env?: Env
}

const LEAKED_HOST_RE = /minimal[-_ ]?agent/i

/** The value when it is not blank and does not name this host. */
function terminalValue(value: string | undefined): string | undefined {
  return value?.trim() && !LEAKED_HOST_RE.test(value) ? value : undefined
}

function withVersion(name: string, version: string | undefined): string {
  const safe = terminalValue(version)
  return safe ? `${name}/${safe}` : name
}

/** The probe order of `detect_terminal_identity_from_env`. */
function terminalToken(env: Env): string {
  const has = (name: string) => env[name] !== undefined
  // tmux sets TERM_PROGRAM to its own name, which hides the real terminal.
  const program = terminalValue(env.TERM_PROGRAM)
  if (program && program.toLowerCase() !== "tmux") {
    return withVersion(program, env.TERM_PROGRAM_VERSION)
  }
  if (env.GHOSTTY_RESOURCES_DIR?.trim()) return "Ghostty"
  if (has("WEZTERM_VERSION")) return withVersion("WezTerm", env.WEZTERM_VERSION)
  if (has("ITERM_SESSION_ID") || has("ITERM_PROFILE") || has("ITERM_PROFILE_NAME")) {
    return "iTerm.app"
  }
  if (has("KITTY_WINDOW_ID") || env.TERM?.includes("kitty")) return "kitty"
  if (has("ALACRITTY_SOCKET") || env.TERM === "alacritty") return "Alacritty"
  if (has("KONSOLE_VERSION")) return withVersion("Konsole", env.KONSOLE_VERSION)
  if (has("GNOME_TERMINAL_SCREEN")) return "gnome-terminal"
  if (has("VTE_VERSION")) return withVersion("VTE", env.VTE_VERSION)
  if (has("WT_SESSION")) return "WindowsTerminal"
  return terminalValue(env.TERM) ?? "unknown"
}

/**
 * Build the Codex User-Agent string:
 * `codex_cli_rs/0.180.0 (<os_type> <os_version>; <arch>) <terminal>`.
 *
 * As in Codex, `_` replaces a terminal character that is not a letter, a digit
 * or one of `-_./`, and any other character that is not printable ASCII.
 */
export function buildCodexUserAgent(opts: CodexUserAgentOpts = {}): string {
  const { type, version, architecture } = opts.os ?? codexOsInfo()
  const terminal = terminalToken(opts.env ?? process.env).replace(/[^A-Za-z0-9\-_./]/gu, "_")
  const prefix = `${CODEX_ORIGINATOR}/${CODEX_CLIENT_VERSION}`
  return `${prefix} (${type} ${version}; ${architecture}) ${terminal}`.replace(/[^ -~]/gu, "_")
}
