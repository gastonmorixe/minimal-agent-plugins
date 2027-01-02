# How Intercom works

Intercom lets independent top-level sessions on one computer send messages and see each other.
It is a file mailbox under `<home>/intercom/`, where `<home>` is `MINIMAL_AGENT_HOME`.
Each session polls the mailbox each 5 s.
There is no daemon and no socket (`README.md:3-5`, `README.md:17`).
A message is one JSON line that the sender appends to the inbox file of the receiver.

File references are relative to `minimal-agent-plugins/ma-intercom-plugin/`, unless a line gives a repo prefix.
This document comes from code reading, plus the live check in the last section.

## The parts

Each session runs the same four parts. The sessions share only the files under `<home>/intercom/`.
The label of an arrow names the folder or the cursor that the arrow uses. The row of an arrow does not select a folder.
An arrow that points to a session is a read. An arrow that points to the middle is a write.

```text
+- Session A ------------+              + <home>/intercom/ +              +- Session B ------------+
| +--------------------+ |              |                  |              | +--------------------+ |
| | tools              | |read presence | +--------------+ |read presence | | tools              | |
| | Peers, Send, Inbox | |<-------------| | presence/    | |------------->| | Peers, Send, Inbox | |
| |                    | | append inbox | | <sid>.json   | | append inbox | |                    | |
| |                    | |------------->| +--------------+ |<-------------| |                    | |
| |                    | |   set read   |                  |   set read   | |                    | |
| |                    | |------------->|                  |<-------------| |                    | |
| +--------------------+ |              |                  |              | +--------------------+ |
|                        |              |                  |              |                        |
| +--------------------+ |              | +--------------+ |              | +--------------------+ |
| | beat slot          | |  write beat  | | inbox/       | |  write beat  | | beat slot          | |
| | each 5 s           | |------------->| | <sid>.jsonl  | |<-------------| | each 5 s           | |
| |                    | |  read inbox  | +--------------+ |  read inbox  | |                    | |
| |                    | |<-------------|                  |------------->| |                    | |
| |                    | |  set woken   |                  |  set woken   | |                    | |
| |                    | |------------->|                  |<-------------| |                    | |
| +--------------------+ |              |                  |              | +--------------------+ |
|                        |              | +--------------+ |              |                        |
| +--------------------+ |              | | cursors/     | |              | +--------------------+ |
| | turn attachment    | |  read inbox  | | <sid>.json   | |  read inbox  | | turn attachment    | |
| | one time per run   | |<-------------| +--------------+ |------------->| | one time per run   | |
| |                    | |   set seen   |                  |   set seen   | |                    | |
| |                    | |------------->|                  |<-------------| |                    | |
| +--------------------+ |              |                  |              | +--------------------+ |
|                        |              |                  |              |                        |
| +--------------------+ |              | +--------------+ |              | +--------------------+ |
| | editor UI          | |read presence | | self/        | |read presence | | editor UI          | |
| | @mention, footer   | |<-------------| | <sid>.json   | |------------->| | @mention, footer   | |
| |                    | |  write self  | +--------------+ |  write self  | |                    | |
| |                    | |------------->|                  |<-------------| |                    | |
| +--------------------+ |              |                  |              | +--------------------+ |
+------------------------+              +------------------+              +------------------------+
```

1. Tools: the model calls `IntercomPeers`, `IntercomSend` and `IntercomInbox` (`manifest.json:5`).
2. Beat slot: the live-area slot `intercom_beat` runs each 5000 ms with a 4000 ms timeout (`manifest.json:202-216`).
3. Turn attachment: `intercom_inbox` runs one time for each `Agent.run` and gives the messages to the model (`manifest.json:184-194`).
4. Editor UI: mention completion, the footer and the notice. The `on_submit` handler writes the activity label to `self/` (`handlers/on_submit.ts:42-49`).

The roster is not a file. Each reader derives it from the presence files (`lib/transport.ts:48-52`).

## Files on the disk

```text
<home>/
├── intercom/
│   ├── presence/
│   │   └── <sid>.json                 beat record, one per session
│   ├── inbox/
│   │   ├── <sid>.jsonl                mailbox, one envelope per line
│   │   └── <sid>.jsonl.appendlock     short-lived lock of a sender
│   ├── cursors/
│   │   └── <sid>.json                 {seen, woken, read, pos?}
│   └── self/
│       └── <sid>.json                 {phase, activity, startedAt, gone?}
├── machine-id                     id of this computer
├── sessions/                      owner: core and other plugins
│   ├── <sid>.jsonl                transcript, Intercom reads the mtime
│   ├── <sid>.tasks.jsonl          sidecar, read-only
│   ├── <sid>.bgjobs.jsonl         sidecar, read-only
│   └── <sid>.subagents.jsonl      sidecar, read-only
└── presence/                      owner: sub-agents plugin
    └── <leadSid>.jsonl            sub-agents feed, read for GC only
```

| Path                                                              | Format                                     | Writer            | Write mode                                                   |
| ----------------------------------------------------------------- | ------------------------------------------ | ----------------- | ------------------------------------------------------------ |
| `intercom/presence/<sid>.json`                                    | One JSON object and a newline              | Owner, each beat  | Temp file, then `rename` (`lib/presence.ts:312-317`)         |
| `intercom/inbox/<sid>.jsonl`                                      | JSONL, one envelope for each line          | Each sender       | `appendFileSync` under a lock (`lib/inbox.ts:160-165`)       |
| `intercom/inbox/<sid>.jsonl.appendlock`                           | Marker `pid\nms\n`, not parsed             | Sender            | `open` with flag `wx` (`lib/inbox.ts:41,73-82`)              |
| `intercom/cursors/<sid>.json`                                     | JSON `{seen, woken, read, pos?}`           | Owner             | Temp file, then `rename`, max-merge (`lib/cursors.ts:53-85`) |
| `intercom/self/<sid>.json`                                        | JSON `{phase, activity, startedAt, gone?}` | Owner             | Temp file, then `rename` (`lib/selfstate.ts:67-72`)          |
| `machine-id`                                                      | Plain text id and a newline                | First session     | Temp file, then `rename` (`lib/machine-id.ts:73-78`)         |
| `sessions/<sid>.jsonl`                                            | Core transcript                            | Core              | Intercom reads only the mtime (`lib/paths.ts:88-90`)         |
| `sessions/<sid>.tasks.jsonl`, `.bgjobs.jsonl`, `.subagents.jsonl` | Sidecars                                   | Other plugins     | Read-only for Intercom (`lib/sidecars.ts:40,103,154`)        |
| `presence/<leadSid>.jsonl`                                        | Sub-agents feed                            | Sub-agents plugin | Read for GC only (`lib/paths.ts:98-100`)                     |

A temp file has the name `<path>.tmp-<pid>-<ms>` (`lib/presence.ts:314`).
There is no teams file. The code names `intercom/teams/<id>.json` as a future catalog (`lib/teams.ts:49`).
The code uses a session id in a path only when the id has 1 to 128 chars from the set `A-Z`, `a-z`, `0-9`, `_` and `-` (`lib/identity.ts:19,30-32`).

## The tools

The manifest declares `Peers`, `Send` and `Inbox` (`manifest.json:22,70,110`).
The manifest description and the wake text name them with the `Intercom` prefix (`manifest.json:5`, `lib/beat.ts:111-123`).
With no session id, each tool returns "Intercom is inactive" (`lib/identity.ts:121-122`, `handlers/send.ts:24-30`).

| Tool            | Parameters                                                                                        | Limits                                                                                                                                                                  | Result                                                                                                        |
| --------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `IntercomPeers` | `action` (`list` or `inspect`), `peer`, `include[]`, `liveOnly`, `format` (`manifest.json:27-52`) | `inspect` shows tasks, activity and jobs by default (`handlers/peers.ts:38`). Transcript: 12 rows of 200 chars. Activity: 6 rows of 90 chars (`lib/service.ts:452-456`) | Roster text, or JSON `{peers, counts}` (`handlers/peers.ts:63-88`)                                            |
| `IntercomSend`  | `to` and `body` (necessary), `kind` (`message` or `interrupt`), `replyTo` (`manifest.json:75-93`) | The body is cut at 256_000 chars, then a `[truncated N chars]` mark (`lib/envelope.ts:78,115-118`)                                                                      | `Delivered <kind> to N session(s): ... (envelope <id>)`, or `Not delivered (...)` (`handlers/send.ts:63-104`) |
| `IntercomInbox` | `scope`, `limit`, `format`, `id`, `part`, `after`                                                 | `limit` defaults to 20. Byte, line and line length limits also apply.                                                                                                   | A page of messages or one part of a message (`handlers/inbox.ts`, `lib/inbox-tool.ts`)                        |

### Read omitted mail

1. Use `scope: "unread"` for the next manual page, earliest first. Only this mode advances `read`. An excerpt counts as a displayed entry.
2. Use `scope: "recent"` for a preview of the newest complete records. This no longer marks older mail as read.
3. Use `id` for a single message. Set `part` to a number starting at 1. For the original body, parse each `format: "json"` result and concatenate the `body` strings in sequence through `parts`. Text output escapes peer markup.
4. Use `after` with the last message id to page forward. Both `id` and `after` also accept the `position` from a list. Use it for a duplicate or clipped id. Positions apply only to the current inbox file. Lookups by id scan bounded windows from the start and can take time on a large file.
5. The automatic delivery position is independent of manual reads. If an attachment summarizes earlier mail, use the first omitted id when available. Otherwise manual reads can start before the omitted range.

## How a message moves

Session A sends. Session B receives. The actors of session A are `Model A` and `Send`.
The actors of session B are `Beat`, `Host`, `Attach` and `Model B`. `presence` and `inbox` are folders.
The number on an arrow is the number of the step in the list below.

```text
 ┌─────────┐  ┌──────┐  ┌──────────┐   ┌───────┐   ┌──────┐      ┌──────┐   ┌────────┐   ┌─────────┐
 │ Model A │  │ Send │  │ presence │   │ inbox │   │ Beat │      │ Host │   │ Attach │   │ Model B │
 └────┬────┘  └───┬──┘  └─────┬────┘   └───┬───┘   └───┬──┘      └───┬──┘   └────┬───┘   └────┬────┘
      │           │           │            │           │             │           │            │
      │  1 call   │           │            │           │             │           │            │
      │───────────▶           │            │           │             │           │            │
      │           │           │            │           │             │           │            │
      │           │  2 read   │            │           │             │           │            │
      │           │───────────▶            │           │             │           │            │
      │           │           │            │           │             │           │            │
      │           │   sids    │            │           │             │           │            │
      │           ◀╌╌╌╌╌╌╌╌╌╌╌│            │           │             │           │            │
      │           │           │            │           │             │           │            │
      │           │       3 append         │           │             │           │            │
      │           │────────────────────────▶           │             │           │            │
      │           │           │            │           │             │           │            │
      │    id     │           │            │           │             │           │            │
      ◀╌╌╌╌╌╌╌╌╌╌╌│           │            │           │             │           │            │
      │           │           │            │           │             │           │            │
      │           │           │            │  4 poll   │             │           │            │
      │           │           │            ◀───────────│             │           │            │
      │           │           │            │           │             │           │            │
      │           │           │            │   fresh   │             │           │            │
      │           │           │            │╌╌╌╌╌╌╌╌╌╌╌▶             │           │            │
      │           │           │            │           │             │           │            │
      │           │           │            │           │  5 inject   │           │            │
      │           │           │            │           │─────────────▶           │            │
      │           │           │            │           │             │           │            │
      │           │           │            │           │             │  6 turn   │            │
      │           │           │            │           │             │───────────▶            │
      │           │           │            │           │             │           │            │
      │           │           │            │           │   7 drain   │           │            │
      │           │           │            ◀─────────────────────────────────────│            │
      │           │           │            │           │             │           │            │
      │           │           │            │           │             │           │  8 block   │
      │           │           │            │           │             │           │────────────▶
      │           │           │            │           │             │           │            │
 ┌────┴────┐  ┌───┴──┐  ┌─────┴────┐   ┌───┴───┐   ┌───┴──┐      ┌───┴──┐   ┌────┴───┐   ┌────┴────┐
 │ Model A │  │ Send │  │ presence │   │ inbox │   │ Beat │      │ Host │   │ Attach │   │ Model B │
 └─────────┘  └──────┘  └──────────┘   └───────┘   └──────┘      └──────┘   └────────┘   └─────────┘
```

1. Model A calls `IntercomSend {to, body, kind}`. The handler validates `to`, `body` and `kind` (`handlers/send.ts:32-52`).
2. The handler reads `intercom/presence/*.json`, classifies each peer, and resolves `to` to one or more reachable sids (`lib/service.ts:296-343`). Reachable means `online` or `stale` (`lib/liveness.ts:245-247`).
3. The handler builds one envelope for each recipient and appends one line to `intercom/inbox/<toSid>.jsonl` under the lock (`lib/service.ts:354-364`, `lib/transport.ts:138-140`). It returns `Delivered ... (envelope <id>)`. The sender sends no signal.
4. The beat writes its presence and reads a bounded window from the saved byte position (`lib/inbox-scan.ts`).
5. The beat emits at most one notice and one wake. A wake uses `prompt.inject` with source `intercom` and `coalesceKey: "intercom-wake"`. Without consumption the wait increases from 5 to 10, 20, 40 and then 60 seconds. A new interrupt bypasses the wait (`lib/wake-policy.ts`). Mail in a block that waits for its answer starts no wake (`lib/inbox-offers.ts`).
6. The CLI replaces a pending wake with the same key, source and turn policy. A wake already in a turn is no longer pending. The web server ignores the injection.
7. At the start of a run the attachment renders a bounded `intercom-inbox` block. It includes at most 50 messages and 64 KiB with framing. It summarizes omitted mail and gives an excerpt for an oversized message. The original remains in the mailbox (`handlers/inbox_attachment.ts`). The host then reports `answered` or `discarded`. Only `answered` moves `seen`. Discarded mail comes again with the next turn.
8. Model B reads the block, ignores an `id` that it saw before, and replies with `IntercomSend` if necessary.

The wake text of step 5 holds the message count, the senders, and the first 140 chars of the latest body (`lib/beat.ts:111-123`).
In step 6, a queued inject has no `ownTurn`. So it can go into the turn that runs, at a tool boundary (`minimal-agent-cli/src/repl-prompt-inject.ts:9-12`).
The block of step 7 has the attributes `count` and `interrupt`, and `trust: "harness"` (`manifest.json:219-236`).
Each message in the block is one header line, then the body with a 4-space indent (`lib/render.ts:242-260`):

```text
[<kind>] from <who> (<model> cwd=<basename>) id=<id> reply-to=<id> at <ts>
```

### The envelope

| Field              | Content                                                      |
| ------------------ | ------------------------------------------------------------ |
| `v`                | Format version, `1`                                          |
| `id`               | `<fromShort>-<base36 ms>-<8 hex>` (`lib/envelope.ts:87-100`) |
| `ts`               | ISO time of the send                                         |
| `kind`             | `message` or `interrupt` (`lib/envelope.ts:20`)              |
| `from`             | `{sid, short, pid, host, cwd, model, name?}`                 |
| `to`, `scope`      | The recipient sid and the address scope                      |
| `body`, `replyTo?` | The text, and the `id` of the message that this one answers  |

Source: `lib/envelope.ts:26-57,121-134`. A `message` and an `interrupt` use the same path, and both wake the receiver.
An `interrupt` changes only the display: the `interrupt` count, the wake text and a red title (`lib/envelope.ts:15-19`, `lib/render.ts:584`).

### The append lock

1. The sender makes the file `<inbox>.appendlock` with the flag `wx`, then appends one line (`lib/inbox.ts:160-165`).
2. The sender waits a maximum of 2000 ms for the lock, with a backoff from 5 ms to 100 ms (`lib/inbox.ts:48-54,88-105`).
3. A lock older than 5000 ms is stale, and the sender takes it.
4. After the 2000 ms wait, the sender writes without the lock (`lib/inbox.ts:133-153`).

### The three cursors

The numeric fields count valid envelopes. The optional `pos` object adds the file identity, scan progress and byte offsets. Readers validate offsets before use. Counts can lag behind positions while a beat indexes an older inbox. A replaced or truncated file resets the cursor (`lib/cursors.ts`, `lib/inbox-reader.ts`).

| Cursor  | Owner code                                       | Meaning                                                                           |
| ------- | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| `woken` | Beat (`lib/beat.ts`)                             | Mail covered by a wake or already handled. A failed emit leaves the wake pending. |
| `seen`  | Turn attachment (`handlers/inbox_attachment.ts`) | Mail shown or summarized in an attachment that the model answered.                |
| `read`  | Manual pages (`handlers/inbox.ts`)               | Mail returned by `unread`, independent of automatic delivery.                     |

The reports live in memory, so a restart before the answer repeats a message. The mail of a failed turn comes again after its block is discarded. On an older host with no reports, `seen` moves at once, and a failed turn can leave the mail only in the inbox. Use `IntercomInbox` to recover it.

## Presence and liveness

A beat is one presence record with these fields (`lib/beat.ts:47-75`):

```text
v, sid, short, pid, host, ts, startedAt, agentVersion, model, cwd, projectRoot,
phase, activity, name?, gone?, computerId?, teams?
```

1. `short` is the first 8 chars of the sid (`lib/identity.ts:41,49-51`).
2. `name` comes from `MINIMAL_AGENT_AGENT_NAME`. A reader cuts it to 48 chars (`lib/identity.ts:126`, `lib/presence.ts:152-154`).
3. `phase` is `busy` when the transcript mtime is newer than 2 heartbeats, else `idle` (`handlers/beat.ts:67-71`).
4. `activity` is the last prompt of the user, 100 chars maximum. The sources `inject`, `recovery` and `continue` do not change it (`handlers/on_submit.ts:28-48`).

No session writes its status. Each reader calculates the status from the age of `ts` and a pid probe (`lib/liveness.ts:126-182`).
The defaults are 20_000 ms for fresh and 90_000 ms for stale (`lib/config.ts:13,16`).

| Condition            | pid alive | pid gone | No probe (other host) |
| -------------------- | --------- | -------- | --------------------- |
| `gone === true`      | offline   | offline  | offline               |
| Bad `ts`             | offline   | dead     | offline               |
| age <= fresh         | online    | dead     | online                |
| fresh < age <= stale | online    | dead     | stale                 |
| age > stale          | hung      | dead     | offline               |

The probe is `process.kill(pid, 0)`, and `EPERM` counts as alive (`lib/service.ts:58-67`).
It runs only when the record host is this host and the pid is larger than 0 (`lib/liveness.ts:134-135`).
`busy` and `idle` are labels of `online` (`lib/liveness.ts:225-228`).
A remote record is `online` when its age is not more than stale, else `offline` (`lib/liveness.ts:203-222`).

## Addresses

Intercom first normalizes the `to` value: it trims the text, removes a leading `@`, and makes it lowercase (`lib/identity.ts:67-69`).

| Address                 | Rule                                                                                                                 | Evidence                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Short id or sid         | The value equals the sid or is a prefix of the sid.                                                                  | `lib/identity.ts:77-81`          |
| Name                    | The value equals the name or is a prefix of the name. Case does not matter.                                          | `lib/service.ts:210-214`         |
| `@name`                 | The same as a name, because the `@` is removed.                                                                      | `lib/identity.ts:67-69`          |
| `all`, `*`, `broadcast` | Each reachable peer, without the sender.                                                                             | `lib/service.ts:299-300,384-386` |
| `project`, `project:.`  | Each reachable peer whose `projectRoot` or `cwd` equals `MINIMAL_AGENT_CWD`, then `PWD`, then the cwd of the sender. | `lib/service.ts:301-305`         |
| `team:<id>`             | Each reachable peer whose presence record lists the id in `teams[]`.                                                 | `lib/service.ts:306-319`         |

1. No match gives `not-found`. Two or more matches give `ambiguous`. A match on the sender gives `self` (`lib/service.ts:217-238`).
2. The match set includes dead peers (`lib/service.ts:220`). An exact name does not win over a prefix match of a different peer.
3. Intercom refuses a direct target that is not reachable, with `peer is <status>` (`lib/service.ts:334-341`).
4. A team id has 1 to 128 chars from the set `A-Z`, `a-z`, `0-9`, `:`, `_` and `-`. A record holds a maximum of 64 teams (`lib/teams.ts:52`, `lib/presence.ts:198`).
5. No code path sets `teams` in the beat, so `team:<id>` matches no peer in this build (`handlers/beat.ts:79-84`).
6. `LocalFsTransport` is the only adapter, so an address reaches only sessions on this computer (`lib/transport.ts:119-145`).

## The editor UI

1. Mention trigger: an `@` at the start of the text or after whitespace, `(`, `[` or `{`, then letters, digits, `_` or `-` up to the cursor (`lib/mention/overlay.ts:36`).
2. Mention menu: `on_buffer_changed` reads the roster, paints the menu with `editor.footer.set`, and emits `editor.buffer.styles` (`handlers/on_buffer_changed.ts:35-72`).
3. Mention keys: Up and Down select. Tab completes and adds a space. Enter completes and submits. Esc closes the menu (`handlers/on_key.ts:81-118`).
4. Mention rewrite: at `turn.willStart`, each `@token` with one match becomes an `intercom-peer` block with `name` and `sid`. Only the model sees it (`handlers/on_turn_will_start.ts:34-48`).
5. Footer: the beat slot returns `⇆ intercom · N online · N busy · N gone · <title>`. It returns nothing when no peer is reachable and there is no title (`lib/render.ts:226-235`).
6. Notice: at most one notice per beat. For several messages it shows a summary with sender names, interrupts and a preview (`lib/arrival-notice.ts`).

## Config

| Option                                 |                         Default | Evidence                 |
| -------------------------------------- | ------------------------------: | ------------------------ |
| `MINIMAL_AGENT_INTERCOM_HEARTBEAT_MS`  |                            5000 | `lib/config.ts:10,45`    |
| `MINIMAL_AGENT_INTERCOM_FRESH_MS`      |                           20000 | `lib/config.ts:13,46`    |
| `MINIMAL_AGENT_INTERCOM_STALE_MS`      |      90000, not less than fresh | `lib/config.ts:16,47-48` |
| `MINIMAL_AGENT_INTERCOM_NO_PRESENCE=1` |                             off | `lib/config.ts:52-54`    |
| `MINIMAL_AGENT_HOME`                   | `~/.minimal-agent` (tests only) | `lib/paths.ts:38-40`     |
| `MINIMAL_AGENT_AGENT_NAME`             |                         not set | `lib/identity.ts:126`    |
| `MINIMAL_AGENT_CWD`, then `PWD`        |                            none | `lib/service.ts:247,302` |
| `plugins.intercom.enabled=false`       |                         enabled | `README.md:171`          |

The slot interval is `refreshMs: 5000` in the manifest (`manifest.json:212`).
Only the beat and `on_submit` read `NO_PRESENCE` (`handlers/beat.ts:39`, `handlers/on_submit.ts:43`).

## Security

Intercom sanitizes on the reader side. The sender applies only the body limit (`lib/sanitize.ts:24-25`).

1. Text for the model: `sanitizePeerText` changes `<ma::` and `</ma::` to `‹ma::`. It changes each other `<` and `>` to `&lt;` and `&gt;`. It cuts the text at 256_000 chars (`lib/sanitize.ts:51-62`).
2. One-line fields: `sanitizePeerLine` also folds the whitespace to one line (`lib/sanitize.ts:65-67`).
3. Where: the attachment fields and body, and the wake text (`lib/render.ts:248-257`, `lib/beat.ts:121`).
4. Text for the terminal: `sanitizeTerminalText` removes OSC, CSI, ESC pairs, C1 introducers, and C0 controls other than tab and newline (`lib/sanitize.ts:104-120`).
5. Path guard: `isSafeSid` checks the presence sid and the envelope `from.sid` (`lib/presence.ts:130`, `lib/envelope.ts:146`).

`IntercomInbox` escapes peer markup in text and uses reversible JSON escapes for angle brackets. Treat the decoded body as peer data. The attachment wrapper has `trust: "harness"`. This does not make a peer's instructions trusted.

## GC

`runGc` runs on beat tick 0 and then each 12 ticks, which is 60 s at the 5 s slot interval (`handlers/beat.ts:58-61`). It removes:

1. A presence file that does not parse, or that is `dead` or `offline` and older than 10 min (`lib/gc.ts:43,78-96`).
2. A file in `inbox/`, `cursors/` or `self/` that has no presence record and is older than 24 h (`lib/gc.ts:46,107-120,250-261`).
3. A sub-agents feed file `<home>/presence/*.jsonl` with an mtime older than 10 min (`lib/gc.ts:56,282-297`). The `runGc` doc comment says the opposite (`lib/gc.ts:225-227`).

GC can delete the presence file of a peer that returns from a stall longer than the 10 min limit.
The next beat of that peer writes the file again (`lib/gc.ts:25-28`).

## Known limits

1. `README.md` is stale: it names the kinds `note` and `ping` (`README.md:7,60-62`). The code has only `message` and `interrupt`.
2. An `interrupt` does not stop a turn (`lib/envelope.ts:17-19`, `manifest.json:86`).
3. Only a session with a live-area slot beats. So only an interactive session is in the roster and gets a wake (`lib/service.ts:167-170`).
4. A fan-out makes a new envelope id for each recipient and returns the last one. A comment says the id is shared (`lib/service.ts:349-365`).
5. No code writes `gone`. A clean exit shows as `dead`, not as `offline` (`lib/selfstate.ts:7`, `handlers/beat.ts:79-84`).
6. The manifest has no `hooks:prompt.inject` or `hooks:notification.emit` permission, but the beat emits both (`manifest.json:7-14`).
7. A write after a lock timeout can tear a line. `parseInbox` drops a bad line with no error (`lib/inbox.ts:129-131`, `lib/envelope.ts:183-185`).
8. The inbox file is not trimmed while its owner has a presence record. Each beat reads a bounded window. An initial scan can take several beats.
9. `recent` reads only a bounded tail. Use `unread` for sequential access to older messages. A manual lookup by id can scan the entire file in windows.
10. With no codec, the attachment gives nothing and `seen` stays (`handlers/inbox_attachment.ts`).
11. `CompositeTransport` ignores a delivery error of a child, and the peer still counts as delivered (`lib/transport.ts:200-209`).
12. GC can delete one beat of a peer that returns from a long stall. See "GC" (`lib/gc.ts:25-28`).

## Not verified

The report behind this document is code reading only. No test ran. These facts are open:

1. The code that adds the `Intercom` prefix to the tool names: not found.
2. The exact text of the rendered `<ma::agent::intercom-inbox>` tag: not verified. The core sideband codec was not read.
3. The core gates for the `transport:registry` capability and for a slot `emit`: not found.
4. If the web server runs the beat slot: not verified.
5. A link from `MINIMAL_AGENT_INTERCOM_HEARTBEAT_MS` to the slot interval in the manifest: not found.
6. A tool or a code path that joins a team: not found. The `to` schema does not name `team:` (`manifest.json:77`).
7. Plugin code for `plugins.intercom.enabled`: not found. Only `README.md:171` names the option.
8. A size limit for the inbox file: not found.
9. How core handles the raw `IntercomInbox` result: not checked.
10. Mention chips in the editor: not found.

## Checked on this machine (2026-12-31)

A read-only script listed names, counts and JSON keys only. It printed no body, no activity text and no machine id.

| Check                         | Result                                                                                                                    | Agrees with this document           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Folders in `<home>/intercom/` | `presence`, `inbox`, `cursors`, `self`. No `teams` folder. One `.DS_Store` file from macOS.                               | Yes                                 |
| File names                    | 6 `presence/*.json`, 4 `inbox/*.jsonl`, 4 `cursors/*.json`, 37 `self/*.json`. No lock file and no temp file at that time. | Yes                                 |
| Files with no presence record | 1 in `inbox/`, 1 in `cursors/`, 31 in `self/`. None is older than 24 h.                                                   | Yes, see "GC"                       |
| Presence keys (6 files)       | `v, sid, short, pid, host, ts, startedAt, agentVersion, model, cwd, projectRoot, phase, activity, name, computerId`       | Yes. No file has `gone` or `teams`. |
| Envelope keys (1095 lines)    | `v, id, ts, kind, from {sid, short, pid, host, cwd, model, name}, to, scope, body, replyTo`                               | Yes                                 |
| Envelope kinds                | 1092 `message`, 3 `interrupt`. 0 lines that do not parse.                                                                 | Yes                                 |
| Cursor keys                   | `seen, woken, read`                                                                                                       | Yes                                 |
| Self keys (37 files)          | `phase, activity, startedAt`                                                                                              | Yes. No file has `gone`.            |
| `<home>/machine-id`           | The file exists and is not empty.                                                                                         | Yes                                 |

No check disagreed with the report. The absent `gone` key agrees with item 5 of "Known limits".
The absent `teams` key agrees with item 5 of "Addresses".
