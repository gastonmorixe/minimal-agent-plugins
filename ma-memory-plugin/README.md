# memory plugin

Persistent cross-session memory plus a per-session short-term scratchpad.
Three scopes:

| Scope        | File                                                 | Lifetime                            |
| ------------ | ---------------------------------------------------- | ----------------------------------- |
| `global`     | `~/.minimal-agent/memory.md`                         | persistent, per-user, cross-project |
| `project`    | `~/.minimal-agent/projects/<absolute-cwd>/memory.md` | persistent, per-user, per-project   |
| `short-term` | `~/.minimal-agent/sessions/<sid>.scratch.md`         | one session                         |

All three live OUTSIDE the project tree, never committed, never shared
with collaborators.

## What it contributes

| Surface         | Trigger              | Handler                   |
| --------------- | -------------------- | ------------------------- |
| Tool            | `MemoryTool`         | `handlers/memory_tool.ts` |
| Inline tag      | `<ma::emit::memory>` | `handlers/memory.ts`      |
| Prompt fragment | `id: memory_load`    | `handlers/load.ts`        |

The inline tag is the zero-friction save path (mid-response). The tool
handles list/read/edit/remove and is also a valid save path. The prompt
fragment loads the short-term scratchpad into every user turn and (if
the user has opted in via `plugins.memory.inject`) the persistent
memories too.

## Files

- `manifest.json`: tool + tag + fragment declarations.
- `handlers/memory.ts`: `<ma::emit::memory>` inline save.
- `handlers/memory_tool.ts`: `MemoryTool` actions.
- `handlers/load.ts`: prompt-fragment producer (reads the scratchpad
  - optionally the persistent files).
- `lib/memory-config.ts`: config schema (`scope.inject = "off" | "verbatim" | "summary"`).
- `cli.ts`: out-of-agent inspection.
- `manifest.json`: the `MemoryTool` description and its parameter texts
  hold the model-facing policy: when to query, when to save, the scopes.

## Save echo

Saves via the inline tag emit a `<ma::agent::memory-saved scope="..." id="...">`
attachment on the next user turn. That's how the model learns the
bullet id without round-tripping through `MemoryTool list`.

## Storage format

Per-bullet markdown line of the form `[<isots>] <body>` for persistent
scopes. Short-term uses an incrementing integer id.

## Summary strategy

`plugins.memory.summary.strategy` selects the summary strategy. The env var `MINIMAL_AGENT_MEMORY_SUMMARY_STRATEGY` overrides it. The value is one slug or a comma list in try order. The default is `off`.

| Slug          | Behavior                                                                        |
| ------------- | ------------------------------------------------------------------------------- |
| `off`         | No new summary is made.                                                         |
| `inline-turn` | Runs only in the REPL. At idle, the job injects a turn that writes the summary. |
| `cold-fork`   | Forks the session to write the summary. Limited by `fork.perDay`.               |
| `side-call`   | Runs a separate model call to write the summary.                                |

## Summary fork cap

`plugins.memory.summary.fork.perDay` sets the number of `cold-fork`
requests for each session on each local day. Default 3. The count is in
memory, in this process. A restart sets the count to 0. Each scope runs
its own fork, so one idle can use 2 forks: project and global.

## Summary inline turn

The `inline-turn` strategy runs only in the REPL. At idle, the job emits
`prompt.inject` with source `memory-summary` and `ownTurn: true`, so the
request gets its own turn. On that turn, the `memory-summarize` attachment
sends the instruction and the raw `memory.md`. The model writes the summary
in the `memory-summary` tag. The tag handler hides the tag and writes the
file under the scope lock (it waits up to 5 s for the lock).

The turn end with source `memory-summary` settles the request, on
`turn.didEnd` or on `turn.aborted`. With no capture, the job marks the
slug failed, and the next regen tries the next slug. A request with no
turn end in 5 min also fails. A summary above 64 KiB stays as raw text and
gives no capture.

A failure after the inject turn started (no capture, an abort, an error, a
busy lock, or the deadline) costs a turn. So the scope then waits 30 min, or
until `memory.md` changes, the same as a failed side call. A failure before
the inject turn started sets no wait.

An idle arms the inline request for one scope only. The project scope goes
first when both scopes must run. The other scope waits for a later idle.
`side-call` and `cold-fork` run both scopes in one idle.

The job does not arm the request when `memory.md` is longer than 60000
characters (reason `too-large`). It tries the next slug of the chain.

## Namespacing (testing)

Set `MINIMAL_AGENT_MEMORY_NAMESPACE=<name>` to rebase every storage
path under `~/.minimal-agent/namespaces/<name>/...`. Useful for testing
memory behavior without polluting real files.

## Disabling

`plugins["memory"].enabled = false` in `~/.minimal-agent/config.jsonc`.
`MemoryTool` disappears from the tool list and the prompt fragment is
omitted.
