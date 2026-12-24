# Generic Endpoint Plugin and `openai-chat-delta` Architecture

`ma-llm-generic-endpoint-plugin` implements the `generic-endpoint` provider plugin (`shortCode: "gen"`). It decouples provider wiring from wire serialization by delegating request building, validation, error classification, and stream translation to a registered `SurfaceCodec`. The plugin registers one built-in codec, `openAIChatDeltaCodec` (`surfaceId: "openai-chat-delta"`), for delta-proxy endpoints, and works with any other codec registered in `SurfaceCodecRegistry` (for example `openai-chat-completions`).

Source of truth files:

1. `adapter.ts` (`bootstrapGenericEndpoint`, `genericEndpointAdapter`, `registerGenericEndpointAdHocModel`, `probeGenericEndpointModel`, `genericEndpointEstimator`)
2. `models-probe.ts` (`modelsEndpointFor`, `buildModelsProbeHeaders`, `extractModelLimits`, `fetchGenericEndpointModelLimits`)
3. `delta-codec.ts` (`RetryableSurfaceCodec`, `openAIChatDeltaCodec`, `DELTA_DEFAULT_CAPABILITIES`, `validateDeltaRequest`, `DeltaSessionState`, `buildDeltaEnvelope`, `commitDeltaTurn`, `markDeltaDirty`)
4. `delta-sse.ts` (`parseDeltaSse`, gzip magic sniff, CRLF/LF framing, `delta.done` capture)
5. `delta-errors.ts` (`deltaFrameError`)
6. `input-formats.ts` (`GENERIC_IMAGE_MIME_TYPES`, `genericImageOnlyCaps`, `genericMediaLimits`)
7. `config.ts` (`readGenericEndpointConfig`, `normalizeEndpoint`)

## Plugin and `SurfaceCodec` Architecture

```text
      ┌──────────────────────────────────────────────────────────────────────────────────┐
      │ bootstrapGenericEndpoint(ctx)  [adapter.ts]                                      │
      │   ctx.surfaceCodecs.register(openAIChatDeltaCodec)                               │
      │   ctx.providers.register(genericEndpointAdapter)                                 │
      └──────────────────────────────────────────────────────────────────────────────────┘
                                                |
                                                v
      ┌──────────────────────────────────────────────────────────────────────────────────┐
      │ genericEndpointAdapter.run(req, model, ctx)  [adapter.ts]                        │
      │   selectedCodec(): lookup MINIMAL_AGENT_FORMAT in SurfaceCodecRegistry           │
      │   codec.buildRequest(buildInput) -> SurfaceRequest (no 'llm-stream' policyTag)   │
      └──────────────────────────────────────────────────────────────────────────────────┘
                                                |
                                                v
          409 / 422     ┌──────────────────────────────────────────────┐  err / pass
         ┌──────────────┤ RetryableSurfaceCodec Loop (0..2 retries)    ├──────────────┐
         │              │   ctx.networkClient.request(request)         │              │
         │         ┌───>│   attempt = 0 .. MAX_INLINE_RETRIES (2)      │              │
         │         │    └──────────────────────────────────────────────┘              │
         │  retry  │                            |                                     │
         │         │                            |                                     │
         v         │                            |                                     v
┌──────────────────┴─────────────────┐          |         ┌────────────────────────────────────┐
│ onRetryableError (409 / 422)       │          |         │ Fail / Non-Retryable / Throw       │
│ attempt < MAX_INLINE_RETRIES (2)   │          | 200 OK  │ finally (!handedToStream):         │
│ returns nextRequest -> continue    │          |         │ onRequestFailed -> markDeltaDirty  │
└────────────────────────────────────┘          |         └────────────────────────────────────┘
                                                |
                                                v
  ┌──────────────────────────────────────────────────────────────────────────────────────────┐
  │ handedToStream = true -> openAIChatDeltaCodec.translateStream  [delta-codec.ts]          │
  │   readDeltaSse(body, contentEncoding, onDeltaDone, opts)  [delta-sse.ts]                 │
  │   2-byte gzip magic sniff (0x1f 0x8b), CRLF/LF framing, ends at delta.done or a grace    │
  └──────────────────────────────────────────────────────────────────────────────────────────┘
                                                │
                       ┌────────────────────────┴────────────────────────┐
                       v                                                 v
┌────────────────────────────────────────────┐    ┌────────────────────────────────────────────┐
│ translateOpenAIChatStream(replyChunks)     │    │ delta.done Captured After [DONE]           │
│   tracks streamedText + streamedToolCalls  │    │   commitDeltaTurn -> update session state  │
│   yields CanonicalEvent stream to host     │    │   missing / abort -> markDeltaDirty        │
└────────────────────────────────────────────┘    └────────────────────────────────────────────┘
```

### Bootstrap, Endpoint Normalization, and Ad-Hoc Models

1. `bootstrapGenericEndpoint(ctx)` returns early when `ctx.models` or `ctx.providers` is absent. Otherwise it captures `ctx.models` and `ctx.surfaceCodecs`, registers `openAIChatDeltaCodec` in `ctx.surfaceCodecs`, and registers `genericEndpointAdapter` in `ctx.providers`.
2. `selectedCodec()` reads `MINIMAL_AGENT_FORMAT` (falling back to `MINIMAL_AGENT_SURFACE`) through `readGenericEndpointConfig()` and looks up that id in `SurfaceCodecRegistry`. An unknown format throws with the sorted list of registered surface ids.
3. `selectedEndpoint(codec)` reads `MINIMAL_AGENT_ENDPOINT` and delegates to `codec.normalizeEndpoint` when defined, else `normalizeEndpoint(endpoint, codec.defaultPath)`. `normalizeEndpoint` strips trailing slashes and appends `defaultPath` unless the URL already ends with it.
4. `registerGenericEndpointAdHocModel(modelId)` creates an ad-hoc model entry using `codec.defaultCapabilities ?? defaultCapabilities()` narrowed by `genericImageOnlyCaps` (`input-formats.ts`). Only image modalities (`image/jpeg`, `image/png`, `image/gif`, `image/webp`) are allowed. PDF, audio, and video stay disabled. `genericMediaLimits` applies core default sizes (5 MB per item, 32 MB per request, 100 items, 8000 px).
5. When `MINIMAL_AGENT_EFFORT_LEVELS` is set, ad-hoc registration advertises that ladder with the last entry as `default` so startup validation accepts `--effort <level>`. Token estimation uses `genericEndpointEstimator` in strict precedence order: `MINIMAL_AGENT_TOKENIZER`, model id family, provider model id family, `codec.estimateTokens`, then `generic`. Pricing defaults to `codec.defaultPricing ?? PRICING_GENERIC_ENDPOINT` (zero rates).

### `genericEndpointAdapter` and `RetryableSurfaceCodec`

`RetryableSurfaceCodec` is a plugin-local interface in `delta-codec.ts` that extends core's `SurfaceCodec` with two optional lifecycle hooks:

1. `onRetryableError(ctx: SurfaceRetryContext)`: inspects a non-2xx `{ status, body, response, input, attempt }` and returns a replacement `SurfaceRequest` (or a promise of one) to retry inline, or `undefined` to stop retrying.
2. `onRequestFailed({ input })`: releases per-turn state when a request throws or terminates with a non-retryable error before stream handoff.

`genericEndpointAdapter.run(req, model, ctx)` executes the request with a bounded inline retry loop (`MAX_INLINE_RETRIES = 2`, allowing up to 3 total wire attempts: `attempt` 0, 1, and 2):

1. Calls `codec.buildRequest(buildInput)` once before the loop.
2. Tracks `let handedToStream = false` across a `try / finally` block. If execution leaves `try` before stream handoff for any reason (network error, body read failure, abort, non-retryable HTTP error, missing response body, or early generator return), `finally` invokes `codec.onRequestFailed?.({ input: buildInput })`.
3. On a non-2xx response, reads `response.text()`. When `attempt < MAX_INLINE_RETRIES` and `codec.onRetryableError` returns a new `SurfaceRequest`, replaces `request` and continues the loop.
4. When retries stop, classifies the error through `codec.classifyError?.(status, text)` (falling back to `tagUpstreamError` with `classifyUpstreamError({ httpStatus })`), attaches `retryAfterMs` parsed from the `retry-after` header when absent, and throws, which triggers `codec.onRequestFailed` in `finally`.
5. On a `200 OK` response with a non-null `response.body`, invokes `codec.onResponseHeaders?.(response.headers)`, sets `handedToStream = true`, and delegates to `yield* codec.translateStream(...)`. After handoff, `translateStream`'s own `finally` owns session cleanup.

### Omitting `"llm-stream"` from `policyTags`

`openAIChatDeltaCodec` builds each `SurfaceRequest` with `label: "generic.openai.chat.delta"`, `method: "POST"`, and no `policyTags`. Omitting `"llm-stream"` is required for core's `bindPrimaryStreamRequest` lifecycle wrapper:

1. `bindPrimaryStreamRequest` reserves the first non-side-probe `POST` before headers arrive so upload activity displays immediately.
2. When headers arrive, core calls `isStreamingResponse(input, contentType)`. If `policyTags` contains `"llm-stream"`, `isStreamingResponse` returns `true` unconditionally, locking `primaryId` onto a JSON `409` or `422` error response and preventing inline retries from claiming the stream watchdog and activity handle.
3. Without `"llm-stream"`, `isStreamingResponse` inspects the response `content-type` (`text/event-stream`, NDJSON, or `application/connect+`). A JSON `409` or `422` response returns `false`, freeing `reservedId` and detaching activity so the inline retry's `200 OK` SSE stream claims `primaryId` and drives `onHeaders` and `onBodyChunk`.

## `openAIChatDeltaCodec` Wire Surface

| Property                             | Value                                                            |
| ------------------------------------ | ---------------------------------------------------------------- |
| `surfaceId` (`DELTA_SURFACE_ID`)     | `"openai-chat-delta"`                                            |
| `displayName`                        | `"OpenAI Chat Completions (Delta Proxy)"`                        |
| `defaultPath` (`DELTA_DEFAULT_PATH`) | `"/v1/delta/chat/completions"`                                   |
| `defaultTags`                        | `["generic-endpoint", "openai-chat-delta", "openai-compatible"]` |
| `defaultPricing`                     | `PRICING_GENERIC_ENDPOINT` (all rates `0`)                       |
| Request `label`                      | `"generic.openai.chat.delta"`                                    |
| Wire `canon` version                 | `1`                                                              |
| Wire `replace_from`                  | `null`                                                           |

### `DELTA_DEFAULT_CAPABILITIES` and `validateDeltaRequest`

Because the delta proxy forwards to arbitrary upstream models whose exact parameter support varies, `DELTA_DEFAULT_CAPABILITIES` enables broad defaults so standard user config never fails startup checks:

| Capability Field                    | Default Value                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| `contextWindow` / `maxOutputTokens` | `1_000_000` / `64_000` (`outputTokensShareContextWindow: true`)                                  |
| `thinking`                          | `adaptive: true`, `extended: false`, `visible: true`, `interleaved: false`                       |
| `effort`                            | `levels: ["low", "medium", "high"]`, `default: "medium"`                                         |
| Sampling flags                      | `acceptsTemperature`, `acceptsTopP`, `acceptsSeed`, `acceptsStopSequences`: all `true`           |
| `caching`                           | `explicit: false`, `automatic: true`, `ttls: []`, `minPrefixTokens: 0`, `reportsCacheHits: true` |
| `tools`                             | `userDefined`, `parallel`, `fineGrainedStreaming`, `toolChoice`: all `true`                      |
| Conversation / output               | `midConversationSystem: true`, `structuredOutputs: true`                                         |
| `modalities`                        | `image: true`, `audio: false`, `pdf: false`, `video: false`                                      |

`validateDeltaRequest(req, model)` performs structural validation only:

1. Passes thinking, effort, and sampling knobs through without rejecting upstream-specific combinations.
2. Rejects `req.previousResponseId` with a `CapabilityViolation("serverSideHistory", ...)` when `model.capabilities.serverSideHistory` is false.
3. Checks messages with `modalityViolations(req.messages, caps, model.id)`. If every error has `capability === "modalities"`, returns `{ ok: false, errors, degrade: { ...req, messages: stripUnsupportedModalities(...) } }` so the host can strip unsupported parts automatically.

### Canonical Hashing, Base64 Normalization, and Media References

The client never computes the proxy `prefix_hash`. It only sends back the value of the last `delta.done`. Its own fingerprints check that the sent history did not change:

1. `canonicalJson(v)`: serializes arrays in order and objects with sorted keys, omits keys whose value is `undefined`, emits `null` for non-property `undefined`, and adds no whitespace.
2. `parseDataImageUrl(url)`: requires a `data:` prefix and a `;base64,` separator. Extracts `mediaType` and normalizes the payload via `normalizeBase64`, which removes all whitespace (`/\s+/g`) and pads with `=` to a multiple of 4 to match Rust `STANDARD.decode`. Computes `sha256` as bare 64-character lowercase hex over the decoded image bytes (`sha256Base64`).
3. `hashableMessage(msg)`: deep-clones the message and replaces only the `url` of each `data:` `image_url` part, with `{ media_type, sha256 }`. All other fields stay, so a changed `detail` or media type is a change.
4. `messageFingerprint(msg)`: `sha256Hex(canonicalJson(hashableMessage(msg)))`.
5. `collectMedia(messages, alreadySent?)`: scans only the outgoing tail slice (`messages.slice(matched.prefixLen)`), extracts `{ sha256, media_type, data_b64 }` entries for `data:` `image_url` parts, and skips media that `alreadySent` (`state.sentMedia`) holds with the same media type, or that the same turn already collected. The same bytes with a new media type go again, because an older proxy uses the type of the last upload.
6. `toRefMessages(messages)`: deep-clones the outgoing tail slice and rewrites each `data:` `image_url` part to `{ type: "image_ref", sha256, media_type }`, plus `detail` when `image_url.detail` is defined. Proxy v0.1.1 reads only `sha256` and `detail` and ignores `media_type`. Non-`data:` image URLs pass through unchanged.

`buildDeltaEnvelope` calls `buildOpenAIChatBody(req, model)` first, matches the prefix, extracts tail media and ref messages, and returns the `DeltaEnvelope` with `canon: 1`, `session_id`, `turn_id`, `prefix_hash`, `prefix_len`, `replace_from: null`, `messages` (tail), `media`, remaining chat body fields, `model`, and `stream: true`.

## Delta Session State and Multi-Turn Flow

```text
  ┌──────────────────────────────────────────────────────────────────────────────────────────────┐
  │ TURN 1 (Cold Session: no committed prefix)                                                   │
  │   Client messages : [sys, u1(imgA)]     -> matchPrefix => prefix_len=0, prefix_hash=''       │
  │   Wire envelope   : prefix_len=0, messages=[sys, u1(image_ref:imgA)], media=[imgA]           │
  │   Proxy response  : streams a1 chunks -> [DONE] -> delta.done(prefix_len=3, hash=H3)         │
  │   commitDeltaTurn : serverPrefixLen=3, hash=H3, sentFingerprints=[fp(sys), fp(u1)],          │
  │                     expectedAssistantText/ToolCalls, sentMedia={imgA}, checkpoints={3:H3}    │
  └──────────────────────────────────────────────────────────────────────────────────────────────┘
                                                  |
                                                  v
  ┌──────────────────────────────────────────────────────────────────────────────────────────────┐
  │ TURN 2 (Prefix Hit + Media Deduplication)                                                    │
  │   Client messages : [sys, u1(imgA), a1, u2(imgA)]                                            │
  │   matchPrefix     : [0..2) == sentFingerprints AND a1 passes matchesAppendedAssistant        │
  │                     => matched prefix_len=3, prefix_hash=H3                                  │
  │   Wire envelope   : prefix_len=3, messages=[u2(image_ref:imgA)], media=[] (imgA deduped)     │
  │   Proxy response  : appends u2, a2 -> [DONE] -> delta.done(prefix_len=5, hash=H5)            │
  │   commitDeltaTurn : serverPrefixLen=5, hash=H5, checkpoints={3:H3, 5:H5} (max 32)            │
  └──────────────────────────────────────────────────────────────────────────────────────────────┘
                                                  │
               ┌──────────────────────────────────┼──────────────────────────────────┐
               v                                  v                                  v
┌────────────────────────────┐  ┌──────────────────────────────────┐  ┌────────────────────────────┐
│ TURN 3A: Normal / Rewind   │  │ TURN 3B: 409 / 422 Recovery      │  │ TURN 3C: Concurrent :fork: │
│ ------------------------   │  │ ---------------------------      │  │ -------------------------- │
│ Append [u3]:               │  │ 422 media_missing:               │  │ Trigger:                   │
│   prefix_len=5, send [u3]  │  │   attempt 0: clear sentMedia,    │  │   existing.inFlight = true │
│                            │  │     keep prefix, resend tail     │  │                            │
│ Rewind to len 3:           │  │   attempt 1: reset, full resend  │  │ Wire session id:           │
│   scan checkpoints desc    │  │                                  │  │   <sid>:fork:<turnId>      │
│   reuse 3->H3 if [0..3)    │  │ 409 session_unknown /            │  │                            │
│   matches sentFingerprints │  │     prefix_mismatch:             │  │ Isolation guarantees:      │
│                            │  │   reset state -> prefix_len=0    │  │   forceFull: true          │
│ History edited earlier:    │  │                                  │  │   holdsInFlightLock: false │
│   fallback prefix_len=0    │  │ 409 turn_in_flight:              │  │   skips commitDeltaTurn &  │
│   clear stale checkpoints  │  │   sleep 150ms, retry once (<1)   │  │   markDeltaDirty on primary│
└────────────────────────────┘  └──────────────────────────────────┘  └────────────────────────────┘
```

### `DeltaSessionState` Fields and Invariants

Session state lives in an in-memory `Map<string, DeltaSessionState>` keyed by `resolveSessionId(req, ctx.sessionId)` (`ctx.sessionId.trim()` > `req.metadata?.sessionId?.trim()` > `"default"`). Per-request in-flight metadata lives in a `WeakMap<CanonicalRequest, PendingDeltaTurn>`.

| Field                   | Type                              | Role                                                                                                                 |
| ----------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `serverPrefixHash`      | `string`                          | Server `prefix_hash` returned in the last `delta.done`.                                                              |
| `serverPrefixLen`       | `number`                          | Server `prefix_len` returned in the last `delta.done`.                                                               |
| `sentFingerprints`      | `string[]`                        | Local `messageFingerprint` values of `reqMessages[0..L)` sent on the last committed turn.                            |
| `expectedAssistantText` | `string \| undefined`             | Concatenated `delta.content` observed during the last turn, checked on the appended assistant turn.                  |
| `expectedToolCalls`     | `StreamedToolCall[] \| undefined` | `delta.tool_calls` joined with the rules of the proxy and sorted by `index`, checked on the appended assistant turn. |
| `sentMedia`             | `Map<string, string>`             | Media confirmed uploaded to this session: decoded-byte sha256 to the last uploaded media type.                       |
| `inFlight`              | `boolean`                         | `true` while a primary turn holds the session lock.                                                                  |
| `dirty`                 | `boolean`                         | `true` when the last turn did not commit. It does not select the prefix.                                             |
| `suspectFailures`       | `number \| undefined`             | Failures since the last commit that a bad stored prefix can cause.                                                   |
| `memoryFailures`        | `number \| undefined`             | 507 answers since the last commit.                                                                                   |
| `checkpoints`           | `Map<number, string>`             | Committed turn boundaries (`prefix_len` to `serverPrefixHash`) for clean rewinds, capped at `32`.                    |
| `cacheDurable`          | `boolean \| undefined`            | `cache_durable` of the last `delta.done`. `false`: RAM only. `undefined`: an older proxy. Recorded only, not shown.  |

### Prefix Matching, Assistant Verification, and Rewind Checkpoints

`matchPrefix(messages, state)` resolves `{ prefixLen, prefixHash }` in four steps:

1. If `state` is absent or `state.serverPrefixLen <= 0`, returns `{ prefixLen: 0, prefixHash: "" }`.
2. Checks the current head: if `messages.length >= state.serverPrefixLen`, `sentLen <= messages.length`, and every message in `messages[0..sentLen)` matches `state.sentFingerprints`, accepts either:
   a. Exact length match (`serverPrefixLen === sentLen`), or
   b. Server-appended assistant match (`serverPrefixLen === sentLen + 1`) when `matchesAppendedAssistant(messages[sentLen], state)` passes. That check requires `role === "assistant"`, exact text equality against `expectedAssistantText`, and the same tool calls as `expectedToolCalls`: position, id, name, and arguments. Arguments are compared as parsed JSON, so key order and spaces do not count. Arguments that do not parse are different. An empty argument text also does not parse, so a provider that sends `""` for a tool with no parameters costs a larger resend after that call: from an earlier checkpoint, or the full history. A call with no `index` counts as index 0, as in the proxy. Two such calls in one reply never match, because the proxy joins them into one call and core keeps the first id and name.
3. If head matching fails (for example after a conversation rewind), sorts `state.checkpoints` by `cpLen` descending and picks the longest `cpLen` where `0 < cpLen <= messages.length`, `cpLen <= sentLen`, and `messages[0..cpLen)` matches `state.sentFingerprints`.
4. Otherwise falls back to `{ prefixLen: 0, prefixHash: "" }` (full resend).

The check only selects the prefix of the one request, so it cannot loop. The next `delta.done` gives a new head.

On `commitDeltaTurn`, when `matchedPrefixLen === 0`, all stale checkpoints are cleared before inserting `done.prefix_len -> done.prefix_hash`. When `matchedPrefixLen > 0`, checkpoints with `key > matchedPrefixLen` (abandoned future branches) are pruned. `checkpoints` evicts oldest entries when size exceeds `MAX_CHECKPOINTS_PER_SESSION` (`32`).

### Reply Not Stored (`prefix_len` 0)

A proxy that cannot store a complete reply sends `delta.done` with `prefix_len: 0`, `prefix_hash: ""` and `cache_durable: false`. The client keeps the reply. `commitDeltaTurn` clears the prefix, the checkpoints and `sentMedia`, and sets `dirty`. The next turn sends the full history with all media. A fork commits nothing, so this answer on a fork does not change the primary session.

### The Turn After a Failure

The proxy stores a turn only after a complete reply. So a failed turn leaves its last committed history, and the next turn continues from the head or from the longest matching checkpoint. A full resend loses the reasoning that only the proxy holds, and the provider must read a large part of the prompt again.

`markDeltaDirty(sessionId, turn)` ends each turn that did not commit. It always clears `inFlight`: without that, each later turn is a full `:fork:`. It also removes the media of the failed request from `sentMedia`, so they are uploaded again. Then the cause (`prefixBlame` in `delta-errors.ts`) decides about the prefix:

| Cause                                                                                                                                                | Prefix in the next turn                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| User abort, early break, missing `delta.done`, a reset or a cut of the connection between the client and the proxy                                   | Kept, with no limit                                                    |
| 401, 402, 404, 408, 409, 429, 503, 504, 522, 524, 529, `upstream_timeout`, or a code for a rate limit, billing or auth with any status               | Kept, with no limit                                                    |
| 413 of the proxy itself (`max_body_mb`): no `error.upstream_status` in the body                                                                      | Kept, with no limit                                                    |
| 507 (no memory for the prompt)                                                                                                                       | Kept until `MAX_MEMORY_FAILURES` (3) with no commit, then full resend  |
| 500, other statuses, an SSE `error` frame with an unknown cause (also a reset or a cut reply of the provider)                                        | Kept until `MAX_SUSPECT_FAILURES` (2) with no commit, then full resend |
| Upstream 400, 413, 422 that are not a proxy conflict, or a frame with `invalid_request*`, `invalid_prompt`, `bad_request` or a context overflow code | Full resend at once                                                    |
| `prefix_len` 0, `session_unknown`, `prefix_mismatch`, a 200 with no `x-delta-proxy` header and no `delta.done`                                       | Full resend at once                                                    |

The limits are necessary because the provider can reject a message that only the proxy holds. The client fingerprints then match, the proxy accepts the prefix, and each repeat fails in the same way. The limits count requests, not user turns. Core repeats a transient failure by itself, so one user turn can reach a limit. A commit starts both counts again. A failure of a request with no prefix is not counted. After the reset the session has no prefix, so each turn is full until a commit.

If the proxy did commit and only `delta.done` was lost, its history is longer than the client knows. The earlier prefix is still correct: the proxy cuts its history there, and the client sends its own copy of the reply. Only the reasoning of that one reply is lost. If the lost turn was a rewind, the proxy holds another branch and answers 409 `prefix_mismatch`: one extra request, then a full resend.

Known limit: the proxy sends the same `upstream_error` frame for a provider error event, a reset of the provider connection and a cut reply. The codec cannot see the cause, for example a 507 inside a stream, so all of them count as an unknown cause. Two resets of the provider connection in a row, with no commit, thus give a full resend.

### Session LRU Eviction and Concurrent `:fork:` Isolation

1. **Session LRU cap (`MAX_DELTA_SESSIONS = 256`):** `setSessionState` deletes and re-inserts `sessionId` to refresh recency. When `sessions.size > 256`, it first evicts the oldest non-`inFlight` sessions (never the current `sessionId`). If all remaining sessions are `inFlight`, it falls back to evicting the oldest non-current session.
2. **Concurrent live fork isolation:** When `buildRequest` finds `existing?.inFlight === true` (for example a background side request sharing the same session id while a primary turn streams), it builds an isolated request with `wireSessionId = "${sessionId}:fork:${turnId}"`, `isFork: true`, `state: undefined`, `holdsInFlightLock: false`, and `envelopeOpts: { forceFull: true }`. Fork requests never lock, commit, reset, or mark dirty the primary session's `DeltaSessionState`.

## Retry Allowlist (`onRetryableError`)

`conflictCode(status, body)` extracts `parsed?.error?.code ?? parsed?.error?.type ?? "http_${status}"` from the JSON response body. `openAIChatDeltaCodec.onRetryableError` allows inline retries strictly for the four delta-proxy conflicts below (bounded by `MAX_INLINE_RETRIES = 2` in `adapter.ts`). Only older proxies (v0.1.x) send `turn_in_flight`. A new proxy waits, then serves the turn and stores nothing:

|                HTTP Status | Error Code        | Condition       | Action Taken                                                                                                                                          |
| -------------------------: | ----------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
|                      `409` | `turn_in_flight`  | `attempt < 1`   | Waits `TURN_IN_FLIGHT_RETRY_MS` (`150` ms) via abort-aware `sleepWithSignal`, then rebuilds with current prefix state. Gives up on `attempt >= 1`.    |
|                      `422` | `media_missing`   | `attempt === 0` | Tail-first recovery: clears `state.sentMedia` while preserving the matched prefix, then rebuilds with `{ forceFull: false, forceResendMedia: true }`. |
|                      `422` | `media_missing`   | `attempt === 1` | Full recovery: calls `resetSessionPrefixAndMedia(state)` on non-fork sessions, then rebuilds with `{ forceFull: true, forceResendMedia: true }`.      |
|                      `409` | `session_unknown` | `attempt < 2`   | Calls `resetSessionPrefixAndMedia(state)` on non-fork sessions, then rebuilds with `{ forceFull: true, forceResendMedia: true }`.                     |
|                      `409` | `prefix_mismatch` | `attempt < 2`   | Calls `resetSessionPrefixAndMedia(state)` on non-fork sessions, then rebuilds with `{ forceFull: true, forceResendMedia: true }`.                     |
| Any other `422` or non-2xx | Any other code    | Always          | Returns `undefined` immediately (no inline retry). Passes through to `onRequestFailed` and `classifyError`.                                           |

Because non-delta `422` responses (such as upstream schema or parameter validation errors without `code: "media_missing"`) are not in the allowlist, they never trigger redundant retries or wipe session prefix state.

## Stream Errors and Incomplete Streams (`delta-errors.ts`)

The codec puts a core error class on each failure. Core decides on the repeat. The codec has no retry loop for these errors.

| Failure                                                    | Class       | Effect in core                                                                                           |
| ---------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------- |
| SSE `error` frame: a rate limit, or not transient in core  | From core   | `classifyUpstreamError` decides, for example `insufficient_quota` is `permanent`.                        |
| SSE `error` frame with any other code                      | `transient` | Retry on the mid-stream curve: at least 1 s, exponential, 60 s ceiling. Core has no attempt limit.       |
| EOF with no `finish_reason` and no `delta.done`, with text | None        | Core keeps the text and continues the turn one time. A second cut in a row ends the turn as `truncated`. |
| EOF with no `finish_reason` and no `delta.done`, no text   | `transient` | Retry with backoff.                                                                                      |

The SSE `error` rows apply before the reply is complete. The reply is complete at the first `finish_reason` or `[DONE]`. After that, an error frame, a transport error or a watchdog limit ends the stream: the codec keeps the reply, commits nothing, and the next turn continues from the last committed prefix. A user abort of `req.signal` still throws. `[DONE]` with no `finish_reason` and no `delta.done` gives the `EOF` rows of the table.

An SSE `error` frame arrives after the provider ran, so each repeat can be a billed call. A stream with only one of `finish_reason` and `delta.done` is complete: a plain passthrough sends no `delta.done`, and some upstreams send no `finish_reason`.

## Streaming SSE Reader (`readDeltaSse` in `delta-sse.ts`)

Standard OpenAI SSE parsers stop reading when they see `data: [DONE]`. The delta proxy appends its `delta.done` frame after `data: [DONE]`, so `delta-sse.ts` implements a dedicated reader:

1. **Encoding enforcement and 2-byte gzip magic sniff:** Calls core's `assertDecodableEncoding(contentEncoding)` first. For empty or `identity` encoding, reads `body.getReader()` directly. For `gzip`, `openPlaintextReader` buffers initial chunks until at least 2 bytes arrive (handling a 1-byte first chunk), then checks for the gzip magic header `0x1f 0x8b` (`looksGzipped`):
   a. If magic matches, wraps buffered bytes and the remaining reader in `replayStream(head, source)` and pipes through `DecompressionStream("gzip")`.
   b. If magic does not match (for example when the HTTP transport already decoded gzip), replays the raw plaintext bytes without double-inflating.
   c. If reading fails during sniffing, starts the cancel of `source` and rethrows.
2. **CRLF/LF line framing and buffer cap:** Decodes chunks with `TextDecoder({ stream: true })`, enforces `MAX_SSE_BUFFER_LENGTH` (5 MiB, throwing `stream_error` on overflow), splits on `\n`, strips optional trailing `\r`, and processes lines starting with `data:`. Flushes any remaining decoder bytes and parses a final unterminated line at EOF.
3. **Skipping `[DONE]` to capture `delta.done`:** Empty payloads and `[DONE]` are ignored without breaking the read loop. JSON objects with `type === "delta.done"` invoke `onDeltaDone(done)` and are not yielded downstream. An object with a non-null `error` throws `deltaFrameError` (the codec drops it after a `finish_reason`). All other parsed JSON objects yield as `OpenAIChatChunk` into `replyChunks()` and `translateOpenAIChatStream`. Malformed JSON lines are skipped.
4. **Grace and cancellation:** When the reply is complete, one grace starts. With the `x-delta-proxy` header it is `DELTA_DONE_GRACE_MS` (4 s), and nothing extends it. Without the header it is `SHORT_GRACE`: at most 2 s for usage or `[DONE]`, then 250 ms. If the 4 s pass with no `delta.done` (an upstream that holds its socket), the session state sets `noDeltaDone`, and the next turns use `SHORT_GRACE` until a `delta.done` arrives. The reader yields `REPLY_END` at `[DONE]`, or 50 ms after `finish_reason`. The codec then sends `message_stop` before the wait for `delta.done`, so the idle and attempt limits of the core watchdog are off. Content that comes after `message_stop` goes through the same translator (`delta-tail.ts`), and a new `message_delta` follows it. If the reader stops before EOF, it starts `reader.cancel()` and does not wait for it. The lock goes when the cancel settles.
5. **Commit vs dirty transition:** In `openAIChatDeltaCodec.translateStream`, `replyChunks()` accumulates `streamedText` and `streamedToolCalls` while forwarding chunks to `translateOpenAIChatStream`. When the stream completes on a non-fork turn with a captured `delta.done`, `commitDeltaTurn` persists the new prefix hash, prefix length, fingerprints, assistant expectations, uploaded media hashes, and checkpoint. If `delta.done` never arrived or the stream threw or aborted early, `finally` calls `markDeltaDirty`, which keeps the last committed prefix (see "The Turn After a Failure"), and deletes the `pendingTurns` entry.
