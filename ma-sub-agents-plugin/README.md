# ma-sub-agents-plugin

Delegation for minimal-agent. The lead agent spawns background **workers**,
watches them in a live fleet widget, and gets each worker's result back
between turns. A worker is a real headless `minimal-agent` process with its
own session id, so it can use every tool the lead can use, on its own context
window.

```
◈ fleet 3f2a · ◐ 2 · ✔ 1 · ✘ 0 · Σctx 61.3k · out 2.8k
   ◑ A1  explorer   1m12  Bash: rg -n "parseArgs" src (0m04) · 9 tools · ctx 30.9k · out 812
   ◐ A2  worker     0m31  ✎ The fix moves the guard into… · 4 tools ✘1 · ctx 22.4k · out 340
   ✔ A3  reviewer   done  No blocking issues, 2 nits in… → AgentResult A3
```

Disable the whole plugin with `MINIMAL_AGENT_DISABLE_SUBAGENTS=1`.

## Tools

The host adds the plugin prefix, so the model sees the tools as
`SubAgentsSpawnAgent`, `SubAgentsListAgents`, and so on.

| Tool           | Who calls it | What it does                                                                                                                                          |
| -------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SpawnAgent`   | lead         | Starts a worker. Returns its handle (`A1`, `A2`, …), label and isolation tier.                                                                        |
| `ListAgents`   | lead         | The whole fleet, one line per worker.                                                                                                                 |
| `AgentStatus`  | lead         | One worker in detail: model, status, what it is doing now, session id, task.                                                                          |
| `AgentOutput`  | lead         | A bounded tail of a worker's recent activity: tool calls, failed calls, notices, live text.                                                           |
| `AgentResult`  | lead         | The distilled deliverable of a finished worker. The only worker content that enters lead context.                                                     |
| `StopAgent`    | lead         | Cancels a worker and kills its process.                                                                                                               |
| `Mailbox`      | both         | Opt-in notes between the lead and its workers (claim a file, flag a blocker, hand off a finding). The lead gets only blocker and interrupt by a push. |
| `ReportResult` | worker       | The worker's last act: hands back `summary`, `artifacts`, `incomplete`, and `deliverables`.                                                           |

`ReportResult` is available only inside a worker (it needs the result path the
lead puts in the worker's env).

When the lead sets `expectArtifacts`, the spawn puts the list in the worker env
(`MINIMAL_AGENT_SUBAGENT_EXPECT_ARTIFACTS`, a JSON array) and in the prompt. The
worker passes each file in `ReportResult.deliverables` (`{ path, content }`) and
the handler writes it. This works in every mode, also read-only `ask`. A path
outside the list is refused. While a listed file is missing or empty,
`ReportResult` returns an error and records nothing, unless `incomplete` is true.

A read-only worker can write exactly the paths the lead lists in
`expectArtifacts`, anywhere on disk. There is no cwd limit: the lead owns that
list. The handler writes all files as temp files first and renames them only
when every temp write succeeds. It refuses a path that is a symlink, a path
with a trailing slash, and a path given twice. A required file counts as
present only when it is a regular file with at least one byte, in the handler
and in the supervisor probe.

### `SpawnAgent` parameters

| Parameter         | Meaning                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `task`            | Required. The objective, the file boundaries, and the exact output wanted back.                                               |
| `agent`           | A built-in specialist (see below). Omit it to use `system`.                                                                   |
| `system`          | An inline role prompt, used when `agent` is omitted.                                                                          |
| `model`           | A model id. Default: the lead's own current model.                                                                            |
| `effort`          | Reasoning effort. Default: unset, so the model's own default applies.                                                         |
| `isolation`       | `fresh` (default): a clean context. `fork`: the worker resumes a fork of the lead's conversation and shares its prompt cache. |
| `label`           | Display name in the widget. Default: the agent type.                                                                          |
| `taskId`          | A Task-tool id. The supervisor ticks it done on success, or cancels it with a reason otherwise.                               |
| `expectArtifacts` | Absolute paths the worker must produce. A relative path is refused. A missing or empty path makes the worker `incomplete`.    |
| `budget`          | `{ deadlineSec, maxTurns, maxTokens }`. See [Budgets](#budgets). Without `deadlineSec`, a hard 30-minute deadline applies.    |

### Budgets

The supervisor checks each limit once per tick (1 s) and stops a worker that
is past one. The worker ends `failed` with the reason, for example
`budget exceeded: started turn 4 with maxTurns 3`.

| Field         | Counts                                                                        |
| ------------- | ----------------------------------------------------------------------------- |
| `deadlineSec` | Wall-clock seconds since spawn.                                               |
| `maxTurns`    | Model responses. The worker gets `maxTurns` turns and is stopped on the next. |
| `maxTokens`   | Generated tokens (output, thinking included) summed over the run.             |

`maxTokens` counts output, not context size, because context re-counts the
same prefix every turn. `maxTurns` and `maxTokens` read the worker's event
stream, so they do not apply to a worker launched before streams existed, and
`maxTokens` cannot trip on a provider that reports no output tokens. A worker
that already called `ReportResult`, or whose run already ended, is never
stopped for its budget.

How much a limit can overshoot:

- `maxTokens`: by what the worker generates within one tick (1 s). A
  `maxTokens` trip gets NO grace: the supervisor sends SIGKILL at once and the
  worker is `failed`. The reason: the trip comes in the middle of a response,
  and a wrap-up turn uses the full model `max_tokens`, so one wrap-up response
  can be larger than the whole budget.
- `maxTurns`: by at most one final response (the wrap-up turn of the grace).
- deadline: by at most the grace (60 s) plus one tick.

### Grace, wrap-up and salvage

At the deadline or at `maxTurns`, the supervisor first sends SIGTERM one time
and gives a grace of `DEFAULT_GRACE_SEC` (60 s):

- The worker stays `running`. The widget, `AgentStatus`, `ListAgents` and
  `AgentResult` show `stopping`, with the limit and the time to the SIGKILL.
- On SIGTERM, the worker stops its retry loop and runs one final (wrap-up)
  turn. The lead sets `MINIMAL_AGENT_WRAP_UP_TOOLS=SubAgentsReportResult` in
  the worker env (a caller `extraEnv` cannot change it), so that turn can use
  `SubAgentsReportResult` and no other tool. The worker force-exits after
  45 s or a second SIGTERM.
- If the worker reports in the grace, it ends `done` (or `incomplete`, with
  the normal rules).
- If the run ends or the worker exits with no result, also with a clean
  outcome `truncated`, the worker is `failed` with the limit text. A crash
  text, when known, follows the limit text (`...; then <crash>`).
- If the grace ends, the supervisor sends SIGKILL and the worker is `failed`
  with the limit text.
- Salvage: the final message of a `failed` worker in the grace stays on the
  status. `AgentResult` shows it as `--- salvaged findings ---`, not
  verified. The text is clipped at 8000 characters (`SALVAGE_MAX_CHARS`), and
  `AgentResult` says when it is clipped. The digest between turns tells the
  lead to read it with `SubAgentsAgentResult` before it re-spawns the work. A
  linked task is canceled, with the reason
  `<limit text> (final message salvaged. Read it with SubAgentsAgentResult)`.
- Known gap: the store is written before the SIGTERM goes out. If the lead
  dies between the two, the next lead continues the grace and sends only the
  SIGKILL at its end, so the worker gets no wrap-up turn.

### Soft budget warnings

Before the hard stop, the worker gets a warning in a tool result, so it can
call `ReportResult` with its partial work.

- The lead sets two env keys at spawn: `MINIMAL_AGENT_SUBAGENT_BUDGET` (JSON
  `{ deadlineSec, maxTurns?, maxTokens? }`, with the effective deadline, so the
  30-minute default applies too) and `MINIMAL_AGENT_SUBAGENT_STARTED_AT` (ISO).
  A caller `extraEnv` cannot change them.
- In the worker, a `stamp` stage of the core tool-result chain
  (`handlers/budget_transforms.ts`, manifest `toolResultTransforms`) adds one
  `budget` sideband tag at the tail of a tool result:
  - `warn` at 75 % of the deadline, or when the turns left are at most
    `min(max(3, ceil(10 % of maxTurns)), floor(maxTurns / 2))`.
  - `final` at 90 % of the deadline, or when one turn or less is left and
    `maxTurns` is more than 2.
- Each level comes once. `final` can come first and then `warn` never comes.
- Turns come from the worker's own `<sid>.stream.ndjson` (`turn_started.turn`),
  the same count that the supervisor uses for `maxTurns`.
- The stage is in the chain only when `MINIMAL_AGENT_SUBAGENT_RESULT_PATH` is
  set. A lead is not changed.

Example:

```
<ma::agent::budget elapsed="1350" remaining="450" turns-left="5" level="warn">You used most of your time or turns. Complete your work quickly. Then use SubAgentsReportResult.</ma::agent::budget>
```

Limits: the clock starts on the lead before the launch, so the warning comes
1-3 s early. A worker in one long tool call sees no warning until the call ends.
The worker gets no warning for `maxTokens`.

## Specialists

| `agent`      | Role     | Isolation | Write access | Use it for                                              |
| ------------ | -------- | --------- | ------------ | ------------------------------------------------------- |
| `explorer`   | scout    | fresh     | read-only    | Finding the few files and lines that answer a question. |
| `planner`    | balanced | fork      | read-only    | A numbered plan with files and a validation command.    |
| `worker`     | balanced | fresh     | yes          | Implementing exactly the delegated change.              |
| `reviewer`   | deep     | fresh     | read-only    | A strict review of the current diff.                    |
| `integrator` | balanced | fresh     | yes          | Running the gate and owning git for a wave of work.     |
| `log-miner`  | deep     | fresh     | read-only    | Forensics over large, noisy logs and data files.        |

"Read-only" is enforced, not just requested: these workers run with
`--mode ask`, so Edit and Write are denied when the tool is called.

A fresh specialist gets tool groups from `lib/library.ts`. By default, the
plugin keeps only role tools on the lead's tool list. It adds
`SubAgentsReportResult` so the worker can return its result.

With `--subagent-unclamped-tools`, the plugin uses the role list without
filtering it through the lead's list. For example:

```bash
minimal-agent --tools Read,SubAgentsSpawnAgent,SubAgentsAgentResult --subagent-unclamped-tools
```

The lead can start an `explorer` that uses `Grep`. The lead cannot call
`Grep` directly. The flag does not change the mode, enable plugins or add
tools outside the role. Workers without a role list still inherit the lead's
tool selection.

> **Warning:** Use this flag only for trusted tasks. A `worker` can change
> files or send data to web tools that the lead cannot use.

The table shows the role tools before the plugin applies these limits:

| `agent`                   | Groups                 | Tools                                             |
| ------------------------- | ---------------------- | ------------------------------------------------- |
| `explorer`, `reviewer`    | read, web, comms       | Read, Glob, Grep, Bash, WebSearch, Fetch, Mailbox |
| `worker`                  | read, edit, web, comms | the explorer tools, plus Edit and Write           |
| `log-miner`, `integrator` | read, comms            | Read, Glob, Grep, Bash, Mailbox (no web)          |
| `planner`, no `agent`     | none                   | all the tools of the lead                         |

`log-miner` and `integrator` get no web tools: they read private data or run
only the gate. The spawn result and `AgentStatus` list the tools of a worker,
and the record shows `tools:role(N)`.

The role does **not** pick a model by default. Every worker inherits the
lead's model, so delegating never silently downgrades it. Set
`MINIMAL_AGENT_SUBAGENT_AUTO_TIER=1` to map roles to provider-picked models
(scout cheap, deep flagship). An explicit `model` and
`MINIMAL_AGENT_SUBAGENT_MODEL` always win.

## How a worker runs

```
SpawnAgent ──▶ guard ──▶ subagent.willSpawn ──▶ launch child ──▶ running
                                                                   │  1 s supervisor tick
                                                                   ▼
                                 done · incomplete · failed · stopped ──▶ digest injected into the lead
```

1. **Guard.** The plugin checks its own caps (depth, concurrency, lifetime
   total). Then any bus listener on the `subagent.willSpawn` chain can veto
   the spawn. A refusal is a teaching message the model reads.
2. **Launch.** The child is started as:

   ```sh
   minimal-agent [--resume <leadSid>] --session-id <childSid> --no-header \
     --mode <none|ask> --output-format stream-json \
     [--model … --provider … --effort … --credential-name …] --prompt "<prompt>"
   ```

   The prompt is the specialist preamble, the task, and the result protocol
   (`prompts/result-protocol.tmpl.md`). The `intercom` plugin is always
   disabled in workers. They talk to the lead over `Mailbox`.

3. **Supervise.** A live-area slot runs the supervisor every second. Its
   probe reads the worker's event stream, its result sentinel and its
   artifacts. A pure reducer (`lib/supervisor.ts`) decides the next state, and
   a thin shell runs the effects: persist, emit, inject, kill.
4. **Report back.** When a worker ends, the lead gets a one-line digest
   between turns, for example
   `Sub-agent A1 (explorer) finished (2m14 · 9 tools, 1 failed · 4 turns): …`.
   The full text stays behind `AgentResult`, so it costs lead context only
   when the lead asks for it.

### End states

| Status       | When                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `done`       | The worker called `ReportResult`, or it ended cleanly and its final answer was recovered. A recovered answer is marked as best-effort.                                    |
| `incomplete` | It reported `incomplete: true`, a contracted artifact is missing or empty, it exited with nothing, or its answer was cut. Any summary it wrote is kept for `AgentResult`. |
| `failed`     | Its event stream reported a failed or aborted run, it exited non-zero, it crashed at boot, or it did not report in the grace after a limit.                               |
| `stopped`    | The lead called `StopAgent`, or the lead shut down.                                                                                                                       |

Precedence: a `ReportResult` sentinel wins over everything else. A failure
reported by the stream wins over partial final text, so a run that died
mid-way is `failed`, not `done` with half an answer.

A worker whose model stream was cut is `failed` with the reason
`ended by a cut stream`, and its partial text is only in the salvage part of
`AgentResult`. A result that it reported before the cut wins. A worker whose
process is gone after a truncated run, with no `result` line and no reported
result, is `failed` with the reason `the run ended truncated with no result line`.

A worker whose `result` line has the outcome `truncated`, for another cause than
a cut stream, is `incomplete` and never `done`, also with exit code 0 or with an
exit code that is not known. Its text is only in the salvage part of
`AgentResult`, and a linked task is canceled. A text above 8000 characters is
clipped, and `AgentResult` says so. The `failed` rules and a reported result go
first.

| `truncatedReason`         | Reason that the lead reads                                                |
| ------------------------- | ------------------------------------------------------------------------- |
| `response_incomplete`     | `the provider ended the reply before it was complete`                     |
| `pause_turn`              | `the provider paused the turn before the answer was complete`             |
| `context_window_exceeded` | `the context window of the model was full before the answer was complete` |
| a value that is not known | `the run ended before its answer was complete`, and the value (see below) |
| none, at the output limit | `the answer was cut at the output limit`                                  |
| none, in each other case  | `the run was stopped before its answer was complete`                      |

A value that is not known is shown only when it has 1 to 40 word characters
(letters `a` to `z` and `A` to `Z`, digits and `_`).

With a `truncatedReason`, the CLI exits with code 1 on purpose. The status is the
same for exit code 1, for a code that is not known, and while the process lives.
A reported result also wins over exit code 1 of a truncated run. Exit code 1 with
no reason and no reported result stays `failed`.

## Event stream telemetry

Workers run with `--output-format stream-json`. Their stdout is a typed JSONL
protocol, not a log:

```
session_started → (turn_started · item_started · text_delta · tool_result · turn_completed)* → run_finished → result
```

`lib/stream.ts` folds it into a running state. It reads only the bytes added
since the last tick, so a long worker does not get slower to probe. From it
the supervisor gets:

- the model and provider the worker actually resolved,
- turns, tool calls, failed tool calls, and token usage per turn,
- the phase right now: `starting`, `thinking`, `writing`, `tool`, `waiting`,
  `finished`, plus the tool in flight and since when,
- the text being written (from `text_delta`),
- a definite end of run, the exact final answer (`result.text`), and the run
  duration,
- the real failure cause (`error.message` and `hint`). The CLI writes
  `error` + `run_finished(failed)` even when a worker fails at boot, for
  example on an unsupported effort level.

Two behaviors follow from it:

- **A run that ended is finalized at once.** If the stream wrote its final
  line but the process lingers (an open child process, a slow flush), the
  worker is finalized and its pid stopped. It does not hold a slot until the
  deadline. In the grace after a limit, a run end with no result is `failed`
  (see [Grace, wrap-up and salvage](#grace-wrap-up-and-salvage)).
- **A quiet worker is flagged.** The widget shows `idle 1m30` when no event
  arrived for 60 seconds and no tool call is in flight. A long tool call is
  not flagged.

Protocol stdio mode also means workers start no markdown formatter and write
no human chrome. Their stderr log stays empty unless something goes wrong.

Workers started before this change have no stream file. For them the probe
falls back to parsing the session transcript and searching the log for crash
lines.

## Files

All paths are under `~/.minimal-agent/sessions/` (`MINIMAL_AGENT_HOME`
moves the root).

| File                        | Owner  | Contents                                                                         |
| --------------------------- | ------ | -------------------------------------------------------------------------------- |
| `<leadSid>.subagents.jsonl` | lead   | The fleet: one record per worker, append-only. The supervisor's source of truth. |
| `<leadSid>.mailbox.jsonl`   | both   | `Mailbox` messages.                                                              |
| `<sid>.jsonl`               | worker | The worker's own session transcript.                                             |
| `<sid>.stream.ndjson`       | worker | The worker's stdout: its stream-json events.                                     |
| `<sid>.log`                 | worker | The worker's stderr.                                                             |
| `<sid>.result.json`         | worker | The result sentinel `ReportResult` writes.                                       |

The stream file is not named `.jsonl` on purpose: session scanners treat every
`*.jsonl` in this directory as a session transcript.

The supervisor also publishes presence rows (the lead and each worker) to
`~/.minimal-agent/presence/<leadSid>.jsonl`. Turn it off with
`MINIMAL_AGENT_SUBAGENT_NO_PRESENCE=1`.

## Lead awareness

- **Fleet attachment.** While any worker is active, a bounded
  `<ma::agent::subagents>` snapshot is attached to each turn. An idle fleet
  adds nothing.
- **Bus events.** Each end state emits `subagent.didReport` and
  `subagent.didExit` with `{ id, sid, status }`. A worker linked to a task also
  emits `subagent.taskUpdate`, which the tasks plugin applies.
- **Background count.** In the REPL, the heartbeat emits `background.didChange`
  with `{ sid, source: "sub-agents", waking }` at its first pass and when the
  count changes. `waking` is the number of queued and running workers, because
  the end of each one starts a new turn of the lead. The lower count comes after
  the digest (`prompt.inject`) of the same worker. `ma-terminal-plugin` uses it
  to show `Waiting for 2 background tasks`.
- **Prompts.** The plugin has no `PROMPT.md`. The delegation rules for the
  model are in the tool descriptions of `manifest.json`.
  `prompts/leaf-discipline.md` is folded into every specialist.
  `prompts/result-protocol.tmpl.md` goes to every worker. It has the
  missing-tool rule: send a `blocker`, never a `curl` workaround.

## Cleanup

- `agent.willStop` in the lead SIGKILLs every worker that is still running or
  lingering after `ReportResult`.
- `agent.didStart` in a worker starts a **lead watch**. The worker exits with
  code 129 when its lead's pid is gone, or when it was reparented to pid 1.
  This covers a lead that was killed without running `agent.willStop`.

## Configuration

| Variable                                | Default      | Effect                                                                         |
| --------------------------------------- | ------------ | ------------------------------------------------------------------------------ |
| `MINIMAL_AGENT_DISABLE_SUBAGENTS`       | unset        | `1` turns the plugin off.                                                      |
| `MINIMAL_AGENT_SUBAGENT_MODEL`          | lead's model | Default worker model.                                                          |
| `MINIMAL_AGENT_SUBAGENT_AUTO_TIER`      | unset        | `1` maps specialist roles to provider-picked models.                           |
| `MINIMAL_AGENT_SUBAGENT_MAX_DEPTH`      | `1`          | Nesting depth. `1` means workers cannot spawn workers.                         |
| `MINIMAL_AGENT_SUBAGENT_MAX_CONCURRENT` | unlimited    | Active workers per lead.                                                       |
| `MINIMAL_AGENT_SUBAGENT_MAX_TOTAL`      | unlimited    | Spawns per lead session.                                                       |
| `MINIMAL_AGENT_SUBAGENT_TOKEN_BUDGET`   | `200000`     | Fleet token total above which the widget header turns gold. Advisory only.     |
| `MINIMAL_AGENT_SUBAGENT_NO_PRESENCE`    | unset        | `1` stops publishing presence rows.                                            |
| `MINIMAL_AGENT_BIN`                     | self         | The argv used to launch a worker (space-separated). Default: this same binary. |
| `MINIMAL_AGENT_LEAD_WATCH_MS`           | `2000`       | Poll interval of the worker-side lead watch, in ms (floor 50).                 |

If `MINIMAL_AGENT_BIN` starts `bun`, put
`--config=/dev/null --no-env-file --no-install --tsconfig-override=/dev/null`
before the script path. Without these flags, a `tsconfig.json` (`paths`) or
`bunfig.toml` (`preload`) of the project where the worker starts runs its code,
and Bun reads the `.env` of that project.

The lead sets these for each worker. Do not set them by hand:
`MINIMAL_AGENT_SUBAGENT_DEPTH`, `MINIMAL_AGENT_SUBAGENT_LEAD`,
`MINIMAL_AGENT_SUBAGENT_ID`, `MINIMAL_AGENT_SUBAGENT_RESULT_PATH`,
`MINIMAL_AGENT_LEAD_PID`, `MINIMAL_AGENT_SUBAGENT_ROLE` (the agent type, or
`""` for an inline task, always set, so a parent role does not leak) and
`MINIMAL_AGENT_SUBAGENT_SID` (the child session id, the same value as
`--session-id`). `extraEnv` cannot change the role, the sid or the lead pid.
It also pins `MINIMAL_AGENT_MODEL`,
`MINIMAL_AGENT_PROVIDER` and `MINIMAL_AGENT_EFFORT` so the lead's values do not
leak into a worker that asked for something else.

## Layout

| Path                        | Role                                                                    |
| --------------------------- | ----------------------------------------------------------------------- |
| `lib/types.ts`              | Domain types: the status union, `Progress`, `ResultDigest`, the record. |
| `lib/service.ts`            | Spawn and stop: guard, policy chain, plan, launch, persist.             |
| `lib/spawn-plan.ts`         | Pure: builds the worker argv, env and prompt.                           |
| `lib/spawn.ts`              | Launch and probe IO, behind injected deps.                              |
| `lib/stream.ts`             | Pure stream-json parser plus the incremental reader.                    |
| `lib/supervisor.ts`         | Pure reducer: records + probes → next records + effects.                |
| `lib/supervisor-shell.ts`   | Runs one tick: probe, reduce, persist, effects, widget.                 |
| `lib/background-count.ts`   | Emits the count of workers that will start a new turn of the lead.      |
| `lib/widget.ts`             | The live fleet widget.                                                  |
| `lib/content.ts`            | Model-facing text for the tool results.                                 |
| `lib/render.ts`             | Transcript tool-card rendering.                                         |
| `lib/library.ts`            | The built-in specialists.                                               |
| `lib/guard.ts`              | Spawn caps.                                                             |
| `lib/progress.ts`           | Transcript fallback: progress and final text from `<sid>.jsonl`.        |
| `lib/lead-watch.ts`         | Worker-side exit when the lead is gone.                                 |
| `lib/presence.ts`           | Presence rows.                                                          |
| `lib/mailbox.ts`            | The mailbox file.                                                       |
| `handlers/`                 | One file per tool and hook. `heartbeat.ts` drives the supervisor.       |
| `docs/fleet-token-count.md` | Why `tokens` is last-turn context size, not a billed sum.               |

## Tests

```sh
cd minimal-agent-plugins/ma-sub-agents-plugin
bun test                       # everything
bun test lib/stream.test.ts    # the stream parser and the stream-based probe
```

`lib/stream.test.ts` uses lines captured from real `--output-format
stream-json` runs, including a boot failure.
