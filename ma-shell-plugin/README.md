# ma-shell-plugin

The shell of minimal-agent (plugin id `ma-shell`). It moves the `Bash` tool
out of core and onto the one job host, `superviseJob` of `ma-jobs-plugin`,
so that a foreground Bash call can become a background job. Design:
`minimal-agent-cli/research/background-promotion/PROPOSAL.md`, sections 9.1
to 9.7.

Status: phase 3a, part 2. This is the library only. The manifest has no
tools and ships with `enabled: false`. Core still owns `Bash`.

## What is in it

| module                    | purpose                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `lib/bash.ts`             | `runBash(input, deps, opts)`, the pure `bashResult`, `resolveBashTimeout` |
| `lib/deps.ts`             | `ShellDeps` and its ports, `shellChildEnv`, the result texts              |
| `lib/golden-normalize.ts` | A copy of the core golden normalizer, for the parity test                 |

Import through the package exports: `ma-shell-plugin` or
`ma-shell-plugin/bash`.

## runBash

```ts
const run = runBash({ command, timeout }, deps)
const fg = await run.foreground
if (fg.kind === "result") use(fg.result)
// Or, while it runs: run.promote(), then await run.handle.done
```

- `foreground` resolves once. It is `{ kind: "result", result }` when the
  call ends in the foreground, or `{ kind: "promoted" }` at a promote.
- `result` has the core shape before the clamp: `content`, `isError`,
  `aborted` and `truncCtx`. `noClamp` is set only on the abort before start,
  because core gives that result before its clamp.
- `handle` is the `JobHandle` of `superviseJob`. It is absent when no
  process ran (abort before start, bare `cd`).
- `promote()` detaches the call. The foreground result is not built. The
  process goes on with no deadline, no cap and no abort. The live text
  sinks stop. `onOutput` (raw bytes) goes on, for a job log. The final
  outcome comes through `handle.done` (`tail` is the last 64 KiB).

The behavior is the one of core `execBash`: the bare `cd` shortcut, the env
(`TERM=dumb`, no `BUN_BE_BUN`, no sub-agent identity keys), the process
group, the 120 s default and 600 s maximum time limit, abort with partial
output and the marker on the stream, the 512 KiB combined cap with the
marker at the front, and stdout then stderr joined and trimmed.

The output cap is counted in this module, not with `capBytes` of
`superviseJob`: core keeps the chunk that crosses the cap, and the job host
drops it.

## Temporary seams

`lib/deps.ts` holds local stand-ins for core seams that phase 2 adds:
`CwdPort`, `ShellEnvPort`, `ShellText` (the synthetic text resolver), the
call sinks and `registerChild`. `SUBAGENT_IDENTITY_ENV_KEYS` and
`resolveBashTimeout` are copies of core values. Replace them with the core
exports when they exist.

## Tests

- `lib/bash.parity.test.ts` replays every core golden row
  (`minimal-agent-core/src/tools/__golden__/bash/*.json`) through `runBash`,
  then through the core clamp and lift, and compares the normalized record.
  It skips with a message when the core checkout is absent.
- `lib/bash.test.ts`: cd, env, abort, cap, timeout, promote, leaks, and a
  latency smoke check against core Bash.
