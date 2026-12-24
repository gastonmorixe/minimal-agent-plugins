# ma-llm-generic-endpoint-plugin

Generic endpoint provider for minimal-agent. It sends requests to any URL in
a registered wire surface format (built-in: `openai-chat-delta`, plus host
surfaces such as `openai-chat-completions`), for example a delta proxy, a
local runtime (LM Studio, vLLM, MLX), or a custom endpoint. It has no static
model catalog: the model comes from `--model`.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the plugin, retry loop,
delta session state, and SSE reader architecture.

## Built-in `openai-chat-delta` surface

`bootstrapGenericEndpoint` registers `openAIChatDeltaCodec` under surface id
`openai-chat-delta` (default path `/v1/delta/chat/completions`). It speaks the
delta-proxy envelope (`canon: 1`), sending only the conversation tail after the
server's committed prefix and deduplicating uploaded `data:` images by decoded
SHA-256 hash.

Use the CLI `--proxy-speedup-*` flags to route traffic through a delta proxy
with `openai-chat-delta` as the default surface:

```sh
minimal-agent \
  --proxy-speedup-endpoint https://delta-proxy.example.com/v1 \
  --proxy-speedup-key "$DELTA_PROXY_KEY" \
  --proxy-speedup-upstream https://api.openai.com/v1 \
  --api-key "$OPENAI_API_KEY" \
  --model gpt-4o
```

The request has two credentials, in different headers:

| Header              | Value                       | CLI source                                     |
| ------------------- | --------------------------- | ---------------------------------------------- |
| `X-Delta-Proxy-Key` | The proxy key               | `--proxy-speedup-key`                          |
| `X-Delta-Upstream`  | The upstream URL (optional) | `--proxy-speedup-upstream`                     |
| `Authorization`     | `Bearer <provider key>`     | `--api-key` and the other auth flags, as usual |

The proxy checks `X-Delta-Proxy-Key`, forwards `Authorization` to the
upstream unchanged, and never forwards an `x-delta-*` header. Without
`X-Delta-Upstream`, the proxy uses its default upstream. The proxy key never
goes into `Authorization`. The debug headers show it as `[REDACTED]`, and show
only the scheme, host, port and path of the upstream URL.

Override the surface id with `--proxy-speedup-surface <id>` (or
`MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE`), or invoke the generic endpoint flags
directly with `--provider generic-endpoint --format openai-chat-delta`.

## Config

Each value has a CLI flag and a `MINIMAL_AGENT_*` environment variable.
`config.ts` (`readGenericEndpointConfig`) reads the variables.

| Variable                                            | Flag                  | Value                                                                       |
| --------------------------------------------------- | --------------------- | --------------------------------------------------------------------------- |
| `MINIMAL_AGENT_ENDPOINT`                            | `--endpoint`          | The endpoint URL. Necessary.                                                |
| `MINIMAL_AGENT_FORMAT` (or `MINIMAL_AGENT_SURFACE`) | `--format`            | The wire surface id. Necessary.                                             |
| `MINIMAL_AGENT_PROVIDER_MODEL`                      | `--provider-model`    | The model id on the wire, when it is not the `--model` id.                  |
| `MINIMAL_AGENT_EFFORT_LEVELS`                       | `--effort-levels`     | A comma list of effort levels, for example `low,medium,high`.               |
| `MINIMAL_AGENT_CONTEXT_WINDOW`                      | `--context-window`    | Context window size in tokens (positive integer).                           |
| `MINIMAL_AGENT_MAX_OUTPUT_TOKENS`                   | `--max-output-tokens` | Max output tokens per response (positive integer).                          |
| `MINIMAL_AGENT_IMAGE_INPUT`                         |                       | `1`/`true`/`on`/`yes` or `0`/`false`/`off`/`no`. Absent: the codec decides. |
| `MINIMAL_AGENT_TOKENIZER`                           |                       | The tokenizer family for the token estimate. See below.                     |
| `MINIMAL_AGENT_PROXY_KEY`                           |                       | The delta proxy key, sent as `X-Delta-Proxy-Key`. The CLI sets it.          |
| `MINIMAL_AGENT_PROXY_UPSTREAM`                      |                       | The delta proxy upstream, sent as `X-Delta-Upstream`. The CLI sets it.      |

## Token limits

Set `--context-window` (`MINIMAL_AGENT_CONTEXT_WINDOW`) for the context size in
tokens and `--max-output-tokens` (`MINIMAL_AGENT_MAX_OUTPUT_TOKENS`) for the
output limit per response. Use positive decimal integers.

When either limit is omitted, the startup probe queries the endpoint's
`/models` route (best-effort, 2 s timeout, using the same auth headers) and
adopts server-reported `context_length` / `max_context_length` /
`max_model_len` and `max_output_tokens` / `max_completion_tokens` values.
Explicit flags or env vars always win over probed values, and any limit not
reported falls back to the codec default. The codec still decides if output
shares the context window. If it does, input reduces the space available for
output.

## Token estimate

The plugin always gives the model a token estimator (from
`ma-token-estimate-kit`). The order:

1. `MINIMAL_AGENT_TOKENIZER`, when it is set.
2. The family of the model id, then of the provider model id.
3. The estimator of the codec, if the codec has one.
4. `generic`: the fit on 12 reference tokenizers.

`MINIMAL_AGENT_TOKENIZER` is a family name of the kit (case does not
change the result): `claude-legacy`, `claude-5x`, `openai-o200k`,
`openai-cl100k`, `gemma`, `llama3`, `llama4`, `qwen`, `deepseek`, `mistral`,
`glm`, `kimi`, `minimax`, `grok`, `meta-muse`, `generic`. An unknown name
throws an error when the plugin reads the config, and the error lists the
valid names.

Example: a local Qwen model with a model id that has no family name.

```sh
MINIMAL_AGENT_TOKENIZER=qwen minimal-agent --provider generic-endpoint \
  --model my-local-model \
  --format openai-chat-completions \
  --endpoint http://localhost:1234/v1/chat/completions
```
