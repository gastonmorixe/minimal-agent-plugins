# quota-status

The `quota` footer slot shows provider readings below the prompt. When the
CLI loads this slot, it skips the blocking startup quota probe.

## How it works

`ui/handler.ts` exports `footerPartsV1(ctx)` for the CLI and keeps the
`default` text handler for older hosts. Both read the active provider's
session data through `session-info:read`. The slot refreshes at startup,
every 5 minutes, and on `quota.headersReceived` or `target.didSwitch`.

In structured mode the plugin returns complete text variants for each
quota window, context and model. Optional overage uses the `extra` role.
The CLI validates the parts, supplies the session ID and optional name,
and fits the row. It can show identity before readings arrive instead of
the manifest placeholder. Resize refits cached variants without a probe.
On narrow screens the CLI can omit readings that do not fit.

Older hosts, sessions without an ID, custom scripts and wrap mode use the
text handler. In this mode the manifest supplies a placeholder and
`terminal.resize` requests a fresh render.

## Disabling

Drop into `~/.minimal-agent/config.jsonc`:

```jsonc
{
  "plugins": {
    "quota-status": { "enabled": false }
  }
}
```

The CLI can still show its own identity row. The startup probe runs only
if the command and provider request it and no skip option applies.

## Provider-neutral data + configurable layout

The footer is provider-agnostic. The handler asks the CURRENT model's
provider for session metadata through the host capability
`session-info:read` (`ctx.host.sessionInfo.providerInfo(modelId)`). Core
backs it with `resolveProviderSessionInfo` (`src/llm/provider-session.ts`),
which returns a neutral `{ contextWindow, modelLabel, quota: { windows } }`.
Without the capability, the handler renders nothing.
The Anthropic provider implements it (`ma-llm-anthropic-plugin/session-info.ts`):
cache-first, then a bounded probe over the shared transport. A provider with
no quota concept returns context-only and the footer adapts (no quota
segment). No part of this plugin imports a provider by name.

### Customizing the layout

The segments and their order are declarative in
`~/.minimal-agent/config.jsonc`:

```jsonc
{
  "statusBar": {
    // default order shown. Reorder or omit ids to taste
    "segments": ["quota", "context", "model", "sid"]
  }
}
```

1. `quota`: provider windows and optional overage.
2. `context`: session context usage (`contextSize / contextWindow`).
3. `model`: model tag with effort when set.
4. `sid`: short session ID and optional agent name.

Omit an id to hide it. Reorder freely. Unknown ids are ignored and an
empty/all-invalid list falls back to the default order. A listed segment
with no data for the active provider renders nothing.

### Custom script (`statusBar.script`)

For full control, set `statusBar.script` to a command. Each refresh, the
footer runs it with the session metadata as JSON on stdin (`contextWindow`,
`modelLabel`, `quota`, `sessionTokens`, `cols`, `sid`, `name`, `effort`,
`modelId`). The first non-empty stdout line becomes the footer. The script
gets 4 seconds at most. A non-zero exit, a timeout, or empty output falls
back to the built-in text renderer. The config is read once at startup.

```jsonc
{
  "statusBar": {
    "script": "/usr/local/bin/my-status --compact"
  }
}
```

The command runs with no shell. Quotes group arguments, but `~` and `$VAR`
are not expanded. Use an absolute path.

### Environment knobs

1. `MINIMAL_AGENT_QUOTA_OVERAGE=1`: show the overage status when space permits.
2. `MINIMAL_AGENT_QUOTA_OVERFLOW=wrap`: request wrapping in the text renderer. The host can still clip rows.

Both are read once at startup.
