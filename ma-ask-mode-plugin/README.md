# ask-mode plugin

Mode for reading and planning. While active:

- The harness REFUSES `Edit` and `Write` tool calls, and each skill tool
  that declares `readOnly: false`. The model is told
  via `PROMPT.md` and the `refusalHint` to give changes
  as diffs instead, and not to use `Bash` to make them.

## What it contributes

| Surface          | Value                  |
| ---------------- | ---------------------- |
| `manifest.modes` | one entry, `id: "ask"` |

No tools, no inline tags, no event/hook subscriptions. The mode
metadata alone is enough: the agent's dispatch layer reads `modes`
from every loaded plugin and applies the named mode's policy
(allow/deny permissions, swap prompt prefix, recolor the status
spinner).

## Files

- `manifest.json`: mode definition (label, color, statusLabel,
  permissions).
- `PROMPT.md`: model-facing policy. Edit, Write and changing skill tools
  are refused, give changes as a diff, do not use Bash to make them.
  The stamp, the advertisement and the `Mode` tool are described by
  their own text (the `Mode` tool description), not here.

## Permissions

ASK ships with:

```jsonc
"permissions": [
  { "tool": "*", "allow": true },
  { "tool": "Edit", "allow": false },
  { "tool": "Write", "allow": false },
  { "tool": "@writes", "allow": false, "refusalHint": "..." }
]
```

Meaning: every tool may run, except `Edit`, `Write` and the group
`@writes`. The group holds each tool that declares `readOnly: false`. A
skill tool always has a value (see the `ma-skills-plugin` README). A
built-in or plugin tool with no value, for example `Bash`, is in no group
and runs. An exact name wins over the group, and the group wins over `"*"`.

This is a guard against accidents, not a sandbox: `Bash` still runs.

A mode is a policy. It does not know which host runs it, so its texts name
no key and no CLI flag. Each host decides who can change the mode, and how.
For the terminal host, see "In the terminal" below.

## How the harness enforces the refusal

`Edit` and `Write` STAY REGISTERED in the request body (so the
`tools` array is byte-stable across mode toggles and the prompt
cache survives), but `ModeManager.isToolAllowed` returns `allowed:
false` for them at dispatch time. The agent's tool-dispatch loop
synthesizes a structured `is_error: true` `tool_result` with a
refusal message:

```
Tool "Edit" is not permitted in ASK mode. Do not use Edit or Write in this mode. The user applies changes. ...
```

The model receives that exactly like any other tool failure and
adapts on the next turn.

## Activation signals to the model

Three channels (the `Mode` tool description tells the model about them):

1. **`<ma::mode-active id="..." since="..." />`** trailing on every
   `tool_result` content. The freshest signal. The model sees it
   on every tool round.
2. **`<ma::mode-change from="..." to="..." at="..." />`** on the
   next user message after a toggle. Announces a transition.
3. **`Mode` tool** (built-in, zero-arg) for the model to
   explicitly query the active mode + effective permissions.

The activation block is intentionally tiny. The policy text lives
in `PROMPT.md` (which sits behind the cached `pluginBlock`
breakpoint), so toggles cost zero prompt-cache invalidation.

## In the terminal

This part is about the interactive terminal host, not about the mode.

- The prompt prefix becomes a blue `ASK ❯`, and the status spinner reads
  `Asking...`.
- **Shift+Tab** goes to the next mode, **Ctrl+Shift+Tab** to the previous one.
- **Alt+M** during a turn applies a pending mode change immediately. If not,
  the change applies at the next safe boundary.

## Overriding via user config

User config at `~/.minimal-agent/config.jsonc`:

```jsonc
{
  "plugins": {
    "ask-mode": {
      "modes": {
        "ask": {
          "permissions": {
            // Tighten further: also block Bash.
            "deny": ["Edit", "Write", "Bash"]
          }
        }
      }
    }
  }
}
```

Or to relax (allow Edit but keep Write blocked):

```jsonc
{
  "plugins": {
    "ask-mode": {
      "modes": {
        "ask": {
          "permissions": {
            "deny": ["Write"]
          }
        }
      }
    }
  }
}
```

To allow one changing skill tool and keep the rest refused, name it next
to `"*"`:

```jsonc
"permissions": { "allow": ["*", "NotesAdd"] }
```

The two lists are independent: `allow` does not change the shipped `deny`,
and `deny` does not change the shipped `allow`. Each list replaces the
shipped tool names. The rule for `@writes` stays with a user `deny` list, so
a list that adds one name cannot open the changing skill tools by accident.
To open the group, use `"allow": ["*", "@writes"]`. An empty `"deny": []`
refuses nothing. A name in the two lists is refused.

## Disabling

Not a separate enable/disable, just don't activate the mode. To
remove the plugin entirely:

```jsonc
{
  "plugins": {
    "ask-mode": { "enabled": false }
  }
}
```
