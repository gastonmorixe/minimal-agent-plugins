/** Runtime config for the generic endpoint provider. */

import { TOKENIZER_FAMILIES, type TokenizerFamily } from "../ma-token-estimate-kit/src/index.ts"

export interface GenericEndpointConfig {
  endpoint: string
  format: string
  providerModel?: string
  /** Effort ladder the ad-hoc model advertises (from --effort-levels). */
  effortLevels?: string[]
  /**
   * Image input override (`MINIMAL_AGENT_IMAGE_INPUT`: 1/true/on or
   * 0/false/off). Absent: the codec's image flag decides.
   */
  imageInput?: boolean
  /**
   * Tokenizer family for the token estimate (`MINIMAL_AGENT_TOKENIZER`, a
   * `ma-token-estimate-kit` family name, for example `qwen` or `llama3`;
   * case does not change the result). Absent: the family of the model id,
   * then of the provider model id, then the codec estimator, else
   * `generic`. An unknown name throws in {@link readGenericEndpointConfig}.
   * See the plugin `README.md` for the list of names.
   */
  tokenizer?: TokenizerFamily
  contextWindow?: number
  maxOutputTokens?: number
  /**
   * Delta proxy settings (`MINIMAL_AGENT_PROXY_KEY`,
   * `MINIMAL_AGENT_PROXY_UPSTREAM`). The adapter sends them as
   * `X-Delta-Proxy-Key` and `X-Delta-Upstream`. Absent when neither is set.
   */
  proxy?: DeltaProxyConfig
}

/** The delta proxy auth and upstream. Each field is optional. */
export interface DeltaProxyConfig {
  /** The proxy key. Never the provider credential. */
  key?: string
  /** The upstream base URL or full URL that the proxy forwards to. */
  upstream?: string
}

/** The request header that carries the delta proxy key. */
export const DELTA_PROXY_KEY_HEADER = "X-Delta-Proxy-Key"

/** The request header that carries the delta proxy upstream URL. */
export const DELTA_UPSTREAM_HEADER = "X-Delta-Upstream"

/**
 * The two delta proxy headers for a proxy config. An absent config or field
 * gives no header.
 */
export function deltaProxyHeaders(proxy: DeltaProxyConfig | undefined): Record<string, string> {
  return {
    ...(proxy?.key ? { [DELTA_PROXY_KEY_HEADER]: proxy.key } : {}),
    ...(proxy?.upstream ? { [DELTA_UPSTREAM_HEADER]: proxy.upstream } : {}),
  }
}

/**
 * A copy of `headers` for the debug sink. The proxy key value becomes
 * `[REDACTED]`. Other headers do not change.
 */
export function redactDeltaProxyHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    out[name] = name.toLowerCase() === "x-delta-proxy-key" ? "[REDACTED]" : value
  }
  return out
}

/** Read a decimal token count. Empty text keeps the codec default. */
function tokenLimit(name: string, raw: string | undefined): number | undefined {
  const text = clean(raw)
  if (!text) return undefined
  const value = Number(text)
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`generic-endpoint: ${name} must be a positive integer`)
  }
  return value
}

/**
 * Parse the tokenizer family name. Absent text gives `undefined`. An unknown
 * name throws an error that lists the valid names.
 */
function parseTokenizer(v: string | undefined): TokenizerFamily | undefined {
  if (v === undefined) return undefined
  const name = v.toLowerCase()
  const family = TOKENIZER_FAMILIES.find((f) => f === name)
  if (!family) {
    throw new Error(
      `generic-endpoint: unknown tokenizer "${v}" (MINIMAL_AGENT_TOKENIZER). ` +
        `Valid names: ${TOKENIZER_FAMILIES.join(", ")}`,
    )
  }
  return family
}

/** Parse an on/off value. Unknown text gives `undefined` (no override). */
function parseSwitch(v: string | undefined): boolean | undefined {
  const s = v?.toLowerCase()
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true
  if (s === "0" || s === "false" || s === "off" || s === "no") return false
  return undefined
}

function clean(v: string | undefined): string | undefined {
  const trimmed = v?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Read the generic-endpoint runtime config from environment variables.
 *
 * Requires an endpoint and a format (surface id); throws with actionable
 * guidance when either is missing. Optional provider model, effort-level
 * ladder, image input and tokenizer family are included only when set. An
 * unknown tokenizer name (`MINIMAL_AGENT_TOKENIZER`) throws.
 */
export function readGenericEndpointConfig(
  env: Record<string, string | undefined> = process.env,
): GenericEndpointConfig {
  const endpoint = clean(env.MINIMAL_AGENT_ENDPOINT)
  if (!endpoint) throw new Error("generic-endpoint: missing --endpoint or MINIMAL_AGENT_ENDPOINT")
  const format = clean(env.MINIMAL_AGENT_FORMAT) ?? clean(env.MINIMAL_AGENT_SURFACE)
  if (!format) throw new Error("generic-endpoint: missing --format or MINIMAL_AGENT_FORMAT")
  const levelsRaw = clean(env.MINIMAL_AGENT_EFFORT_LEVELS)
  const effortLevels = levelsRaw
    ? levelsRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : undefined
  const imageInput = parseSwitch(clean(env.MINIMAL_AGENT_IMAGE_INPUT))
  const tokenizer = parseTokenizer(clean(env.MINIMAL_AGENT_TOKENIZER))
  const contextWindow = tokenLimit("MINIMAL_AGENT_CONTEXT_WINDOW", env.MINIMAL_AGENT_CONTEXT_WINDOW)
  const maxOutputTokens = tokenLimit(
    "MINIMAL_AGENT_MAX_OUTPUT_TOKENS",
    env.MINIMAL_AGENT_MAX_OUTPUT_TOKENS,
  )
  const proxyKey = clean(env.MINIMAL_AGENT_PROXY_KEY)
  const proxyUpstream = clean(env.MINIMAL_AGENT_PROXY_UPSTREAM)
  return {
    endpoint,
    format,
    ...(proxyKey || proxyUpstream
      ? {
          proxy: {
            ...(proxyKey ? { key: proxyKey } : {}),
            ...(proxyUpstream ? { upstream: proxyUpstream } : {}),
          },
        }
      : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(clean(env.MINIMAL_AGENT_PROVIDER_MODEL)
      ? { providerModel: clean(env.MINIMAL_AGENT_PROVIDER_MODEL) }
      : {}),
    ...(effortLevels && effortLevels.length > 0 ? { effortLevels } : {}),
    ...(imageInput !== undefined ? { imageInput } : {}),
    ...(tokenizer ? { tokenizer } : {}),
  }
}

/**
 * Normalize a user-supplied endpoint URL to the codec's expected path.
 *
 * Strips trailing slashes and appends `defaultPath` unless the endpoint
 * already ends with it, so both bare hosts and full paths resolve correctly.
 */
export function normalizeEndpoint(endpoint: string, defaultPath: string): string {
  const trimmed = endpoint.trim()
  if (!trimmed) throw new Error("generic-endpoint: endpoint is empty")
  const path = defaultPath.startsWith("/") ? defaultPath : `/${defaultPath}`
  const withoutTrailing = trimmed.replace(/\/+$/, "")
  if (withoutTrailing.endsWith(path)) return withoutTrailing
  return `${withoutTrailing}${path}`
}
