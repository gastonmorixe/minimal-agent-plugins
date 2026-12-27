/**
 * Codex client identity on ChatGPT OAuth traffic: User-Agent, request headers
 * and the `auth.openai.com` requests.
 */

import { describe, expect, it } from "bun:test"

import type { ProviderAuth } from "@minimal-agent/core/plugin-api/llm/provider-auth"
import type { NetworkRequestInput } from "@minimal-agent/core/plugin-api/net/types"

import { openAIOAuthLogin, refreshOpenAIOAuthCredential } from "./auth.ts"
import { buildCodexUserAgent, CODEX_CLIENT_VERSION, CODEX_ORIGINATOR } from "./codex-identity.ts"
import { buildOpenAIHeaders } from "./headers.ts"
import { OPENAI_USER_AGENT } from "./wire-constants.ts"

const OAUTH: ProviderAuth = {
  kind: "oauth",
  token: "AT",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  headers: { "ChatGPT-Account-ID": "acct-1" },
}

function expectNoHostName(headers: Record<string, string> | undefined): void {
  expect(JSON.stringify(headers)).not.toMatch(/minimal.?agent/i)
}

describe("buildCodexUserAgent", () => {
  const ubuntu = { type: "Ubuntu", version: "26.4.0", architecture: "aarch64" }
  const terminal = (env: Record<string, string>) =>
    buildCodexUserAgent({ os: ubuntu, env }).split(") ")[1]

  it("uses the codex-rs format", () => {
    expect(buildCodexUserAgent({ os: ubuntu, env: { TERM: "xterm-256color" } })).toBe(
      "codex_cli_rs/0.180.0 (Ubuntu 26.4.0; aarch64) xterm-256color",
    )
  })

  it("finds the terminal in the codex-rs order", () => {
    const TERM = "xterm"
    const program = { TERM_PROGRAM: "Apple_Terminal", TERM_PROGRAM_VERSION: "453", TERM }
    expect(terminal(program)).toBe("Apple_Terminal/453")
    expect(terminal({ ...program, TERM_PROGRAM_VERSION: " " })).toBe("Apple_Terminal")
    expect(terminal({ WEZTERM_VERSION: "2024", KITTY_WINDOW_ID: "1", TERM })).toBe("WezTerm/2024")
    expect(terminal({ TERM: "xterm-kitty" })).toBe("kitty")
    expect(terminal({ VTE_VERSION: "7600", TERM })).toBe("VTE/7600")
    expect(terminal({})).toBe("unknown")
  })

  it("ignores TERM_PROGRAM=tmux", () => {
    const tmux = { TERM_PROGRAM: "tmux", TERM_PROGRAM_VERSION: "3.5a" }
    expect(terminal({ ...tmux, TERM: "tmux-256color" })).toBe("tmux-256color")
    expect(terminal({ ...tmux, TERM_PROGRAM: "TMUX" })).toBe("unknown")
  })

  it("replaces characters that Codex does not permit", () => {
    expect(terminal({ TERM: "té\u0001r+m" })).toBe("t__r_m")
    const os = { ...ubuntu, version: "é1" }
    expect(buildCodexUserAgent({ os, env: {} })).toContain("(Ubuntu _1; aarch64)")
  })

  it("drops a terminal name that contains the host name", () => {
    const env = { TERM_PROGRAM: "minimal-agent", TERM_PROGRAM_VERSION: "1", TERM: "xterm" }
    expect(terminal(env)).toBe("xterm")
  })
})

describe("buildOpenAIHeaders", () => {
  it("sends the Codex identity and the session headers on OAuth", () => {
    const headers = buildOpenAIHeaders({
      auth: OAUTH,
      accept: "text/event-stream",
      sessionId: "s-1",
    })
    expect(headers).toEqual({
      accept: "text/event-stream",
      "content-type": "application/json",
      "user-agent": buildCodexUserAgent(),
      originator: CODEX_ORIGINATOR,
      version: CODEX_CLIENT_VERSION,
      authorization: "Bearer AT",
      "ChatGPT-Account-ID": "acct-1",
      "session-id": "s-1",
      "thread-id": "s-1",
      "x-client-request-id": "s-1",
    })
    expectNoHostName(headers)
  })

  it("omits the session headers when the value is empty", () => {
    const headers = buildOpenAIHeaders({ auth: OAUTH, sessionId: "" })
    expect(headers.accept).toBe("application/json")
    for (const name of ["session-id", "thread-id", "x-client-request-id"]) {
      expect(headers).not.toHaveProperty(name)
    }
  })

  it("keeps the API-key headers unchanged", () => {
    expect(
      buildOpenAIHeaders({
        auth: { kind: "api-key", key: "sk-test" },
        sessionId: "s-1",
      }),
    ).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": OPENAI_USER_AGENT,
      authorization: "Bearer sk-test",
    })
  })
})

describe("auth.openai.com requests", () => {
  it("sends the Codex identity on usercode, poll, exchange and refresh", async () => {
    const calls: NetworkRequestInput[] = []
    const networkClient = {
      async request(input: NetworkRequestInput) {
        calls.push(input)
        const poll = input.label === "openai.oauth.device.poll"
        const json = poll ? { authorization_code: "c", code_verifier: "v" } : {}
        return { ok: true, status: 200, json: async () => json, text: async () => "" }
      },
    }
    const challenge = {
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD",
      providerData: { deviceAuthId: "d-1" },
    }
    // Each reply is incomplete, so each flow rejects after its last request.
    await expect(openAIOAuthLogin.deviceCode!.request({ networkClient })).rejects.toThrow("missing")
    await expect(
      openAIOAuthLogin.deviceCode!.complete(challenge, { networkClient }),
    ).rejects.toThrow("missing")
    await expect(
      refreshOpenAIOAuthCredential({ refreshToken: "RT" }, { networkClient }),
    ).rejects.toThrow("missing")

    expect(calls.map((c) => c.label)).toEqual([
      "openai.oauth.device.usercode",
      "openai.oauth.device.poll",
      "openai.oauth.device.exchange",
      "openai.oauth.refresh",
    ])
    for (const call of calls) {
      expect(call.headers?.["user-agent"]).toBe(buildCodexUserAgent())
      expect(call.headers?.originator).toBe(CODEX_ORIGINATOR)
      expectNoHostName(call.headers)
    }
  })
})
