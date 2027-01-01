# schedule

Run prompts on a schedule. A minimal-agent port of Claude Code's
[scheduled tasks](https://code.claude.com/docs/en/scheduled-tasks.md): `/loop`,
`/schedule`, and the `CronCreate` / `CronList` / `CronDelete` /
`CronReschedule` tools.

## Recurring delivery

`latest` (default): Keep the newest pending check for each recurring task.
This also applies to existing tasks. It does not interrupt active work.

`all`: Queue every trigger. Queued prompts can run in the same turn.
Use `delivery: "all"` with `ScheduleCronCreate`, `/loop --delivery all 5m check deploy`,
or `/schedule --delivery all "0 9 * * *" report`.

Creation and list results show the policy. Rescheduling keeps it.
Cancel stops future triggers and removes the pending `latest` check.
Queued `all` prompts stay. One-time tasks do not use this policy.

## What it does

- **Tools** the model uses from natural language ("remind me at 3pm", "every 5
  minutes check the deploy"): `CronCreate`, `CronList`, `CronDelete`, and
  `CronReschedule`. `CronReschedule` moves the next fire of a task: give
  `every` (a new steady cadence. The task then runs on the dynamic pace) or
  `nextAtMs` (a single-use fire time. The task then re-arms with its existing
  cadence, so a cron task goes back to its cron).
- **Commands** the user types: `/loop [interval] [prompt]` and
  `/schedule "<cron>" <prompt>` / `/schedule list` / `/schedule cancel <id>`.
- **A 1-second heartbeat** (a live-area slot) that checks the store each tick and,
  for every due task, emits `prompt.inject` on the plugin bus. The host's REPL
  turns that into a prompt that runs BETWEEN turns, never mid-response.

The live-area footer row is colored and width-aware. It leads with the soonest
task (a bold `⧗` glyph + its short id + countdown) and then lists the other task
ids, as many as fit, with a `+K` overflow marker. On a narrow terminal it
degrades to `⧗ next in 26s · N tasks`, then `⧗ N tasks`, then just `⧗`. The
glyph is gold normally and turns lime when the soonest task is imminent (due
within a minute):

```
wide    ⧗ S1 next in 26s  ·  S2 S3
narrow  ⧗ next in 26s · 3 tasks
```

The `/loop` and `/schedule` commands confirm in the same rounded, colored box
the host draws around tool calls (`⟳ loop` / `⧗ schedule` header, the prompt in
the body, id + expiry + cancel hint in the footer). List rows mark recurring
tasks `⟳` and one-shots `⧗`.

### Sub-minute intervals

Cron is minute-granular, so `/loop 5m` and up become clean cron cadences. A
**sub-minute** interval (`/loop 10s`, or `CronCreate every:"10s"`) instead runs
on the _dynamic_ pace: the task stores its period in `intervalMs` and re-arms
`nextAtMs = now + intervalMs` after each fire. With the 1-second heartbeat a
`10s` loop fires about every 10 seconds (a fire still waits for any in-flight
turn to finish, since prompts inject between turns). Intervals floor at 1s.

## How it stays decoupled

The plugin imports nothing from the harness at runtime. It interacts only through
the context the host provides (`ctx.agent`, `ctx.env`, `ctx.emit`) and three host
ports added for it:

- `prompt.inject`: a bus channel the REPL listens on to enqueue a prompt.
- `headless.commands[]`: the manifest command registry + dispatch (so `/loop` works).
- `ctx.emit` on the live-area slot (`ui.liveAreaSlots`): lets the heartbeat fan out onto the bus.

The cron engine, interval parser, store, and scheduler are a pure functional core
(`lib/`), heavily unit-tested. The handlers are a thin imperative shell.

## Storage

Tasks live at `~/.minimal-agent/sessions/<sid>.cron.json` (a sibling of the
queue / tasks / scratch files), so they survive a clean exit and are restored on
`--resume` if unexpired. Set `MINIMAL_AGENT_CRON_DIR` to relocate them.

Each session assigns `S1`, `S2`, and so on. The file `<sid>.cron.seq` keeps the
last number even when the last task ends. IDs ignore case, so `/schedule cancel s1`
cancels `S1`. Existing tasks keep their original IDs.

## Semantics

- 5-field cron in LOCAL time (`*`, ranges, `*/steps`, lists. Vixie dom/dow OR).
- `every` intervals (`5m`, `2h`, `1d`, `every 2 hours`) round to a clean cron
  cadence. Odd intervals like `7m`/`90m` are rounded and the tool says so.
- One-shots delete themselves after firing. Recurring tasks expire after 7 days.
- Max 50 tasks per session. No catch-up for fires missed while busy or offline.

## Disable

`MINIMAL_AGENT_DISABLE_CRON=1` makes the heartbeat inert and the tools refuse.
