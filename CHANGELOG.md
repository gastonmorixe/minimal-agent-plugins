# Changelog

All notable changes to this repository. Loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Each entry is prefixed with a local-time timestamp (`HH:MM:SS ±HHMM`) and the short commit hash when one exists. Entries without a hash are working-tree changes that haven't been committed yet.

## [Unreleased]

### Fixed

1. `22:12:34 -0500` **Intercom keeps mail after an unanswered turn** (`ma-intercom-plugin`).
   Hosts that report delivery mark mail as seen after they retain the reply or finish a
   successful turn with the mail still in history. Older hosts mark mail as seen at render time.
   While delivery is pending, the plugin adds no second copy. Rollback schedules no wake.
   On hosts that report delivery, the next independent turn
   shows the mail again in file order. A crash after the transcript append but before the
   acknowledgement can repeat the same envelope ID. Ignore duplicates by ID.
   Mail that waits for an answer starts no wake. If it comes back and no wake announced it
   before, it gets one wake.
   The attachment holds at most 64 KiB and 50 messages. It gives an excerpt of a large message
   and a summary of omitted mail. Use `IntercomInbox` with the `id` that the block names,
   then with `after` set to that `id`.

1. `17:24:19 -0500` **ACP shows an empty reply notice.** Without a result sentinel,
   sub-agents report an empty reply as incomplete and keep earlier text as salvage.

### Added

- `21:28:58 -0500` **A new rewind with undo, off by default** (`ma-history-edit-plugin`,
  `ma-slash-menu-plugin`). `MINIMAL_AGENT_REWIND_UX=1` turns it on. `Esc Esc` or `/rewind`
  opens a list of your typed prompts above the editor, with a strip that shows what goes away
  and what stays. `Enter` puts a prompt in the editor and removes nothing. The next `Enter`
  rewinds and sends. `Esc` goes back one step. `/undo` brings a removed chat back, and saves
  the current chat first. No saved copy is deleted automatically. An `Enter` that runs an act
  does nothing for 250 ms after the previous `Enter`. Files on disk never go back: the screen
  names the files that stay changed. With the switch off, `/history-edit` and `Esc Esc` work as
  before, and the `/` menu does not show `/rewind` and `/undo`. If you type them, `/rewind`
  opens the old flow and `/undo` says that it is not available. Needs the core and the CLI of
  the same release.
- `16:30:53 -0500` **Large images and files go to OpenAI one time, not in each request**
  (`ma-llm-openai-plugin`, Responses API). When a request has 4 MB or more of media in
  total, the plugin uploads each item of 100 KB or more and then sends only its file id. A
  smaller request stays inline. `MINIMAL_AGENT_FILES_API_THRESHOLD_BYTES=<n>` uploads each
  item of `n` bytes or more and turns off the rule for the total. If an upload fails or takes
  more than 20 s, the item goes inline. If OpenAI does not have a file any more, the plugin
  sends the bytes again in the same turn. With an API key, a file has a life of 24 h. With the
  ChatGPT login, the upload is also on by default. **Warning:** these files stay on your
  ChatGPT account, and we know no call that deletes them. To opt out, set
  `MINIMAL_AGENT_OPENAI_CHATGPT_UPLOADS=0`. Each value other than `1`, `true`, `on` and `yes`
  also turns these uploads off. Then all items of this login stay inline. Needs the core of
  the same release.
- `16:30:53 -0500` **Optional WebSocket for OpenAI Responses** (`ma-llm-openai-plugin`).
  `MINIMAL_AGENT_OPENAI_WEBSOCKET=1` turns it on. The default is off. It sends only the new
  items of a turn: with a history of 1 MB, a later turn sent about 5 KB. Our tests showed much
  less data, but no clear gain in the total time of tool call turns. When a WebSocket send
  fails before the reply starts, the plugin uses HTTP. The WebSocket does not use
  `HTTPS_PROXY`. Needs the core of the same release.
- `16:17:47 -0500` **Choose how the CLI queues recurring checks** (`ma-schedule-plugin`).
  Use `--delivery latest` (default) or `--delivery all` before the cadence in `/loop` or
  `/schedule`, or set `delivery` in `CronCreate`. The schedule list shows the policy.
  Upgrade core and the CLI before the plugin.
- `00:50:00 -0500` **The terminal shows the state of the agent** (`ma-terminal-plugin`, new).
  It shows if the agent works, waits for you or stopped with an error, and it sets the tab
  title to the session title and the agent name. It also tells the terminal the directory of
  the agent. Where the terminal does not support program status (OSC 7501), it can show a
  progress bar and send a notification. On by default in the REPL. Needs the CLI and the core
  of the same release. The README has the known limits, and tells which private data a
  terminal gets. After a turn, the terminal shows `Waiting for 2 background tasks` while
  sub-agents or background jobs run. `ma-sub-agents-plugin` and `ma-background-plugin` send
  this count (`background.didChange`). A job with a time limit of more than 1 hour, or with no
  limit, does not count.
- `00:50:00 -0500` **The Rex pane gets the session title** (`ma-rex-plugin`, new). It keeps a
  name that you gave, and sets the previous name again at exit. On by default in the REPL. It
  does nothing outside a Rex pane.

### Fixed

**Intercom limits work during a message flood** (`16:32:39 -0500`). Each beat reads a bounded window and emits at most one notice. Turn attachments summarize excess mail. Use `IntercomInbox` with `id`, `part` or `after` to recover omitted text. Manual reads now start with the earliest unread message. `recent` no longer marks mail as read. Update core and the CLI before the plugin.

- `17:19:00 -0500` **The iTerm2 tab shows the session title and keeps `working`**
  (`ma-terminal-plugin`). The title goes out as OSC 0, so it shows in the tab and in the
  window. OSC 2 changed only the window in iTerm2. The plugin now needs the permission
  `ui:osc:0` and the CLI of the same release: with an older CLI, the title does not change.
  The new CLI also keeps `working` in the tab after a `cd` of the agent.
- `16:55:00 -0500` **TypeScript checks also run after an edit with a relative path**
  (`ma-diagnostics-plugin`). Before, `tsc` could not start for a path such as
  `worktrees/x/a.ts`. After some edits, the checks were off for that project.
- `23:25:00 -0500` **A cut reply does not make title requests all day** (`ma-title-plugin`).
  The new core gives an error when an Anthropic, Chat or Antigravity server closes a reply
  before its end. The plugin read that error as a network fault and tried again with no
  limit. Now it uses an attempt, as in the last release: 2 requests, then no title.
- `20:30:00 -0500` **A cut memory summary is not paid again and again** (`ma-memory-plugin`).
  When the server cuts a summary after some text, the plugin saves that text, as in 0.1.4. So
  a saved summary can be incomplete.
  `side-call` saves it only if it passes the length checks. `cold-fork` saves each text that
  is not blank. Without this, the new core gives an error for a cut reply, and the plugin
  sends the paid request again after each 30 minute wait. After an error frame of a Chat
  server the old summary stays, and the plugin sends the paid request again after each wait.
  Version 0.1.4 saved such a text. But `cold-fork` still uses the text, as before, after
  the `finish_reason` `error` or `network_error`. If `network_error` is in the error
  frame itself, the old summary stays. With the delta proxy, this is also true for `error`. A
  cut reply on the Anthropic wire is
  still not saved, and a cut title is still not used. This needs the core of the same release.
- `23:05:00 -0500` **`CompactContext` with the mode `remote` now writes a summary with each
  provider** (`ma-compact-plugin`). When the provider endpoint gives no usable result, it
  does the same as `local`. This uses one model request of your quota (more if the request
  must be sent again). Before, the model kept only the last messages, with no summary. The
  tool text says so now. This needs the core of the same release.
- `20:20:00 -0500` **With an OpenAI model, a compaction no longer loses the old context with no
  message** (`ma-llm-openai-plugin`). A compaction that used the provider endpoint now
  writes a summary with the model. This uses one model request of your quota (more if the
  request must be sent again). Before, the next request did not have the old context, and
  after a full context it also did not have the new question. When the context is full, the
  last messages stay with no summary, and a notice tells you. The endpoint code is off
  (`REMOTE_COMPACT_ENABLED`) until the next request can send its item back. An endpoint
  answer that is incomplete, failed or has no usable item never replaces the history.
  Sessions that were compacted with the endpoint open and continue as before. This needs the
  core of the same release.
- `19:25:00 -0500` **A sub-agent whose last reply is incomplete is `incomplete`, and its report
  is not lost** (`ma-sub-agents-plugin`). The CLI ends such a run with exit code 1 and a
  `truncatedReason`: `response_incomplete`, `pause_turn` or `context_window_exceeded`. The
  lead got `exited with code 1` with no text, and a result that the agent had reported was
  lost. When the lead did not know the exit code, or the process was still alive, the partial
  text was the result. Now a reported result wins. With no report, the status is
  `incomplete` with the cause, and the text is in the salvage part of
  `SubAgentsAgentResult`. A reason from a newer CLI gets a general text. When the salvaged
  text of an `incomplete` sub-agent is clipped at 8000 characters, `SubAgentsAgentResult` now
  says so.
- `18:52:00 -0500` **A sub-agent whose answer was cut is `incomplete`, not `done`**
  (`ma-sub-agents-plugin`). When the output limit ended the answer, or a stop signal that the
  lead did not send ended the run, the partial text could be the result, and a linked task
  became done. Now the reason names the cause, the text is only in the salvage part of
  `SubAgentsAgentResult`, and the linked task is canceled. The reason also says when the text is
  from an earlier reply. A result that the agent reported wins, and each case that was
  `failed` stays `failed`. A run with the outcome `truncated` from an older CLI gets the same
  rule.
- `17:41:16 -0500` **The lead gets the full continued answer of a sub-agent that died**
  (`ma-sub-agents-plugin`). When the output limit or a cut stream ended a reply and the
  sub-agent continued it, but the process died before its `result` line, the salvaged text
  had only the last piece. Now it has all pieces of that answer. Text from before a tool
  call is not in it, also when the reply ended inside that call.
- `17:25:05 -0500` **An Antigravity reply that failed with no answer is no longer a complete turn**
  (`ma-llm-antigravity-plugin`). Before, the finish reason `MALFORMED_FUNCTION_CALL`, or one
  that the plugin does not know, ended the turn as completed with no text. Now the same
  request goes again at most 3 times. Then the turn waits for the user, and the error shows
  the finish reason. A reply with only thoughts and no finish reason has the same limit.
  Before, it had none. Overload, rate limit and connection errors still have no limit. A
  reply with text or a tool call does not change.
- `18:25:00 -0500` **The model and an ACP client know when a summary does not have all older
  messages** (`ma-turn-recovery-plugin`, `ma-acp-plugin`). The checkpoint gives the number
  of missing messages and characters, and the path of the transcript when there is one. With
  nothing missing, its text does not change. An ACP client gets the new core notice
  `summary_input_cut` with a title and a description. This needs the core of the same
  release.
- `23:45:00 -0500` **A lost connection no longer stops a turn after 3 retries**
  (`ma-llm-anthropic-plugin`, `ma-llm-antigravity-plugin`, `ma-llm-cursor-plugin`,
  `ma-llm-generic-endpoint-plugin`, `ma-llm-ollama-plugin`, `ma-llm-openai-plugin`). The new
  core limits the retries of a reply with no answer only when the server surely ended it. The
  Cursor plugin now tells core when the end frame of the stream came: then the limit stays,
  also if the connection is lost after it. This needs the core of the same release.
- `17:55:00 -0500` **An ACP client sees when a compaction removes messages or fails**
  (`ma-acp-plugin`). The new core notices `context_cut_no_summary` and
  `compaction_failed` have a title and a description: how many of the last messages the
  model still gets, and if a full transcript is saved. This needs the core of the same
  release.
- `18:30:00 -0500` **A Chat reply with no end mark is no longer a complete answer**
  (`ma-llm-openai-plugin`, `ma-llm-openrouter-plugin`, `ma-llm-opencode-go-plugin`,
  `ma-llm-opencode-zen-plugin`, `ma-llm-grok-plugin`, `ma-llm-meta-plugin`,
  `ma-llm-huggingface-plugin`, `ma-llm-clinepass-plugin`, `ma-llm-wafer-plugin`,
  `ma-llm-generic-endpoint-plugin`). The end marks are a `finish_reason` and `[DONE]`. With
  no mark and no final usage frame, the text stays and the turn continues one time. A reply
  with no text, but with a value in the delta of a choice, `completion_tokens` above 0 or a
  JSON body with `choices`, gets at most 3 retries, and then the turn waits with an error. A
  JSON error with HTTP 200 is the same as an error frame: a permanent error gets no retry. A
  reply with nothing in it, or with any other JSON, is a connection fault: the retries have
  no limit, and the wait grows from 2 s to 60 s. The generic endpoint accepts a text with no
  mark, because its server is not known, and shows a warning. Its delta proxy path still
  needs a `finish_reason` or `delta.done`. There, `[DONE]` alone also gets at most 3
  retries. `ma-llm-ollama-plugin` has the same limit for a thought in a field that it does
  not know, for `eval_count` above 0 and for a JSON answer on many lines. An Ollama error on
  many lines is still an empty reply. An ACP client sees that the server sent an empty
  reply. This needs the core of the same release.
- `15:20:00 -0500` **An Antigravity reply with no end is no longer a complete answer**
  (`ma-llm-antigravity-plugin`). Before, an empty body, a missing finish reason or a
  frame that the plugin does not know could end the turn as completed. Now an empty body is
  sent again. A reply that has frames but no content gets at most 3 retries. After text, the
  text stays and the turn continues. A cut JSON schema reply gives no partial JSON, and the
  full request goes again at most 3 times. When the server blocks the prompt and sends no
  content, the error shows the block reason and there is no retry. Known limit: the place of
  the block reason comes from the public Gemini API, and no real Antigravity reply with it
  was seen.
- `17:45:00 -0500` **A Cursor or Ollama reply that is cut is no longer a complete answer**
  (`ma-llm-cursor-plugin`, `ma-llm-ollama-plugin`). Before, a connection that closed with no
  `turn_ended` (Cursor) or no `done: true` (Ollama) ended the turn as completed. Now the text
  stays and the turn continues one time. A complete tool call runs one time. A reply with only
  thinking gets at most 3 retries, and then the turn waits with an error. An Ollama reply with
  nothing in it is sent again with no limit, and the wait grows. A Cursor reply with no output at all is still the usage limit error, now also with
  `MA_CURSOR_BIDI=0`. An unknown Ollama `done_reason` is the stop reason `error`.
- `18:00:00 -0500` **An incomplete Responses reply is marked as incomplete**
  (`ma-llm-openai-plugin`, `ma-llm-grok-plugin`, `ma-llm-meta-plugin`,
  `ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`, `ma-acp-plugin`,
  `ma-title-plugin`, `ma-memory-plugin`). `response.incomplete` with a new reason or no
  details now has the stop details `response_incomplete`, so core ends the turn as
  truncated. An ACP client gets one notice, and the reason in `_meta`. A stop reason that
  the ACP plugin does not know no longer fails the prompt. The title and the memory summary
  accept the new stop reason `unknown` of `llm.request` (the server gave none) when the
  answer passes their other checks.
- `15:20:00 -0500` **A sub-agent whose model stream was cut is `failed`, not `done`**
  (`ma-sub-agents-plugin`). Before, its partial text could be the result. Now the reason is
  `ended by a cut stream`, with a note that the agent can have changed files. The partial
  text is only in the salvage part of `SubAgentsAgentResult`. A result that the agent
  reported before the cut wins. A stop or a budget limit keeps its own reason. This needs the
  CLI with the field `truncatedReason`. A truncated run whose process ended with no final
  `result` line and no reported result is now `failed` too, with any CLI version.
- `17:28:00 -0500` **The lead reads why a sub-agent run failed, not `exited with code 1`**
  (`ma-sub-agents-plugin`). The CLI now exits with code 1 when a run ends as `failed`, for
  example after the same tool call failed again and again. When the event stream gives the
  reason of the failure, exit code 1 is not a crash: the sub-agent is `failed` with that
  reason. A result that the agent reported before the failure wins, as with exit code 0.
- `00:30:00 -0500` **The refresh test of a worker can connect only to localhost on macOS**
  (`ma-sub-agents-plugin`). Before, its sandbox profile also permitted a connect to each
  other address. A new check makes sure that the profile refuses such a connect.
- `00:52:00 -0500` **A stuck or oversized language server is stopped** (`ma-diagnostics-plugin`).
  Before, `tsc --lsp` could ignore SIGTERM while it loaded a large project, and its memory
  had no limit. Now `tsc`, `tsgo` and `sourcekit-lsp` use one shared layer. A server that does
  not answer in time gets SIGKILL at once. The memory is checked every 5 s, and a server above
  4096 MB is stopped and stays off for that project until a restart. Each stop sends a warning
  through the plugin logger. Settings: `plugins.diagnostics.lspMemory`. Not counted: the
  memory of `SourceKitService` and memory that macOS compressed.
- `00:52:00 -0500` **A host with its own SIGINT or SIGTERM handler gets the signal one time**
  (`ma-diagnostics-plugin`). Before, the plugin raised the signal again, so the handler ran twice.
- `00:32:29 -0500` **`Write` tells the model which lines it still needs to read**
  (`ma-core-tools-plugin`). Before replacing an existing file, read all its lines.
  Separate pages count together. Wait for the last `Read` result before sending `Write`.
  For a small change, use `Edit` after reading the relevant part. The tool descriptions
  now explain the difference. These messages need the full-read check in core.
- `19:10:30 -0500` **`LockStatus clear-stale` keeps each lock that can still have an owner**
  (`ma-file-lock-plugin`). Before, it removed each lock older than 5 minutes, each empty
  or damaged lock and each lock that it could not read. Now a lock of a live process on this
  computer stays at any age, if the lock has the start time of the process. A recent
  incomplete lock shows as `in progress`, and a lock that cannot be read as `unreadable`.
  The two stay. `clear` gives a WARNING in more cases, for example for a lock of a different
  computer. Install this together with the core of the same release: an old `clear-stale`
  can delete a lock that is in use. Restart old sessions after the update.
- `19:10:30 -0500` **`LockStatus` no longer deletes your files that end in `.locked`**
  (`ma-file-lock-plugin`). Before, `clear-stale` deleted a file such as `notes.locked`, and
  `clear` did not check the content. Now the two keep each file that is not exactly a lock
  record of minimal-agent or the cut start of one. This includes a lock of a different
  harness, a symbolic link and a file with no read permission. `list` shows such a file as
  `not a lock` or `unreadable`. `clear-stale` also keeps an old empty file and shows it as
  `empty`. Only an explicit `clear` for that one file removes an empty file, at any age.
- `19:10:30 -0500` **A refused `Edit` starts with its reason and a next step**
  (`ma-core-tools-plugin`). For example: `[stale] Read the file again. Reconsider the edit.`
  The codes in these texts are `missing_read`, `stale`, `absent`, `ambiguous`, `no_op` and
  `invalid_input`. A program that compares the old text must change. The codes `no_op` and
  `invalid_input` need the core of the same release.
- `19:10:30 -0500` **The refusal texts of `Edit`, `Write` and `Read` name a step that can work**
  (`ma-core-tools-plugin`, `ma-turn-recovery-plugin`). Before, some texts asked for a Read
  that could not help. Now a text tells the model what to do when the file does not exist,
  when Read cannot make a record for it, when a similar name is in use, and when the file has
  CRLF line breaks. For a file that Edit and Write cannot change, the text says to ask the user.
  The lock errors of `Edit` have the codes `lock_timeout`, `lock_error`, `lock_lost` and
  `lock_aborted`. The text for a file above the Read limit names Grep and Bash, because
  offset and limit fail there too. Most of these texts need the core of the same release.
- **An Antigravity login refresh has 20 s, not 10 s** (`ma-llm-antigravity-plugin`). A slow
  reply of the login server no longer ends the refresh early. Esc ends the wait of the turn,
  and the refresh continues. The error for a damaged token reply shows only its status and
  length, because a cut reply can hold a token.
- **A finished sub-agent saves its refreshed login before it ends**
  (`ma-sub-agents-plugin`). Before, the lead killed it 0.5 s after its report, or at once
  when the lead ended, and a login refresh that still ran could be lost. Now it has 30 s
  at most. After its report it starts no more tools or model requests, and a continue
  waits until the old process has ended. It needs a core with `endRun`.
- **A lead never kills a different process that got the pid of an old worker**
  (`ma-sub-agents-plugin`). After a lead restart, each signal now checks the command line of
  the process first. `SubAgentsStopAgent` gives an error when it cannot identify the process.
- **The stop hooks of the user run after a sub-agent report**
  (`ma-hooks-plugin`). `Stop` and `SubagentStop` run one time, for 3 s at most. The report
  is final, so a hook cannot refuse that stop. They do not run when a `PostToolBatch` hook
  blocks.
- **Background jobs stop when the session ends, not when the process ends**
  (`ma-background-plugin`). A job of a finished sub-agent no longer writes files while the
  process saves a login.

## [0.1.4] - 2026-12-28

### Added

- `23:05:54 -0500` **ASK mode refuses the skill tools that change data**
  (`ma-skills-plugin`, `ma-ask-mode-plugin`, `ma-sub-agents-plugin`). A skill tool has a new field, `readOnly`. ASK refuses each
  skill tool with `readOnly: false` through the mode group `@writes`, and the refusal has
  its own text. **A skill tool with no `readOnly` counts as `false`, and so does each tool
  of a project skill**: ASK refuses them, and the log has one warning for each skill. A
  one-shot run (`-p`) starts in ASK, so a script that uses a changing skill tool must set
  the mode or allow that tool in the config. The `Mode` tool names the tools of the
  group. The mode clamp of sub-agents compares the real members of the group. It needs a
  core with the group `@writes`. With an older core, skill tools run in ASK as before.

### Fixed

- **Skills of the home folder are user skills when the agent starts there**
  (`ma-skills-plugin`). Before, `~/.agents/skills` was then a project folder, so the
  tools of each `scripts/register.ts` in it did not load.
- **Memory starts its turn work after the hooks of the user**
  (`ma-memory-plugin`). ESC can now stop a turn while these hooks run, and the
  memory plugin then does not record a turn that never started.

## [0.1.3] - 2026-12-27

The `Computer` changes below are tested offline. An entry says when a live test also ran.

### Security

- `17:36:46 -0500` **A click on a password field now blocks `type` and `key` for the
  full 5 s**
  (`ma-computer-use-plugin`). Before, input in a different app, a `perform`, or a click on
  a different element ended this time early. If the page then moved the focus late, up to 25
  characters of the agent could go to the password field (measured with fake events, not in
  a real app). Now only the time ends it, 5 s after the end of the press. In this time, a
  text in a different app reads the front app before each character. The 5 s also start when
  a stop, a timer or the end of a batch releases a held button. Known limit: a
  character can go out between that read and its event, or more if macOS reports the
  front app late. `helperVersion` is `10`.
- `13:02:41 -0500` **`Computer` refuses keys when a password field has the focus**
  (`ma-computer-use-plugin`). `type`, `key` and `keypress` fail with
  `secure_field` when a password field has the focus, and with
  `focus_unreadable` when the helper cannot read the focus. The user must type
  the password. `focusUnknown: true` in a result, a refusal or a stop means that
  the helper permitted input but could not check for a password field, and
  `focusWarning` has the text. The helper checks the focused field at the start,
  80 ms after each Return or Tab in a text, and each 25 characters. After an
  action that can move the focus, for example a click, a Tab or `AXPress`, also in
  a different call, `type` and `key` wait until 80 ms are over before the first
  check. For 500 ms after such an action, there is a check before each character.
  The helper reads secure input before each typed character, so a field that turns
  on secure input stops the text at the next character. Known limits for a
  password field that does not turn on secure input: up to 25 characters can go to
  it if the focus moves later than 500 ms after the action, if a page moves the
  focus by itself, or if the front app changes. It is more than 25 if the app
  reports its new focus late. In the 500 ms, one character can go to it, and more
  if the app is slow to report its new focus. The helper also reads the element at
  the point of a click one time, directly before the click. If it is a password
  field, the next `type` or `key` in 5 s gives `secure_field` while its app is in
  front, and nothing is sent, also when the page moves the focus late.
- `13:02:41 -0500` **`Computer` reads the front app when macOS does not give the
  focus** (`ma-computer-use-plugin`). When macOS cannot give the focused element of
  the system (`cannotComplete`), the helper reads the focused element of the front
  app. A normal field permits the input, always with `focusUnknown`. If the front
  app changes during a text, the input stops with `front_app_changed`. Known
  limits: a panel of a different app, for example Spotlight, can hold the keyboard
  input, and then the helper reads the wrong app. With a target, `type` and `key`
  still give `focus_unreadable` on such a Mac.
- `13:41:41 -0500` **Debug output and ACP warnings show no secret of the delta
  proxy setup.** `ma-llm-generic-endpoint-plugin` shows only the scheme, host,
  port and path of the endpoint and the upstream URL in its debug output. The
  request does not change. `ma-acp-plugin` prints only the names of unknown
  flags after `--host-mode acp`, not their values.

### Added

- `20:05:00 -0500` **The turn continues one time when an MTPLX server refused all tool
  calls of a reply** (`ma-turn-recovery-plugin`, `ma-acp-plugin`, todo 035). The plugin
  owns the note to the model: the new kind `continue.tool_calls_not_run` and the sideband
  tag `tool-calls-not-run`. The note tells the model to use all the tools again that did
  not run, and it names no parameter. ACP clients get a warning when the turn continues,
  and a second one when the agent stops because the server refused again. This needs the
  core with the same change. Requests to other servers do not change.
- `15:10:59 -0500` **The cache summary tells when `keep` can stop repeated misses**
  (`ma-cache-plugin`). `cache.didSummary` has two new optional fields: `strategy` and
  `modelSupportsKeepThinking`. For `strategy`, the two thinking causes count together to the
  limit of 3 `fixable` misses, and only for a model that supports `keep`. The summary also
  goes out when that limit is reached, not only at the milestones. A later summary asks for
  `keep` again only after a new miss of this type. The strategy log line now comes one time
  only. Before, it came again at each miss after the third.
- `08:37:02 -0500` **Each Claude model in the catalog says at which size it sees an image**
  (`ma-llm-anthropic-plugin`). `mediaLimits(model).seen` is 2576 px and 4784 tokens for
  Claude 4.7 and later, and 1568 px and 1568 tokens for the older models. It is absent for a
  model that is not in the catalog and for each other provider. Core uses it to fit an image
  with hints. No tool gives hints yet, so pictures of the computer use plugin that are larger
  than the seen size still have wrong coordinates (a later change).
- `08:55:00 -0500` **The text of an image with hints gives its scale** (`ma-core-tools-plugin`).
  The line says what to do: `To get points, multiply each pixel position by 0.65934.` When the
  scale is not proved, `(can be wrong for this model: check the first click)` comes before the
  period. With no scale, the line says `No scale: do not calculate click positions from this image.` The text of each other image does not change.
  After the scale, the line says `Pixel positions and points start at the top left corner of this image.`
- `21:55:53 -0500` **Voice input rules: small corrections** (`ma-voice-plugin`). While
  work runs or waits, the agent name joined to a word by a hyphen ("Tyler-stop") is a
  stop. A sentence with a wrong start time is not sent. After speech, `Read` also refuses
  `wp-config.php`, `config/database.yml` and a path with a control character. No host
  loads the package.
- `20:51:02 -0500` **Voice input rules: safer stops and file reads** (`ma-voice-plugin`).
  While work runs or waits, a sentence with the agent name at any position is a stop.
  Only the name plus a continue word does nothing. A sentence that started before the
  work ended is not sent. After speech, `Read` works only in permitted folders, and the
  typed path and the real path must both pass. Names are compared as the macOS disk does,
  so `.ßh` is `.ssh`. Only a mark of the host makes a turn typed. When the host removes
  turns in a session with speech, the voice limits come back until he types a line.
  A long sentence with repeated words is read in one pass, so it does not block the CLI.
  No host loads the package.
- `20:23:17 -0500` **Rules for voice input** (`ma-voice-plugin`, new). Pure functions with
  no clock and no I/O: when a spoken word stops the agent, what ends a hold,
  which sentence goes to the agent, and which tools run in a turn that came from
  speech. After speech, only `Read` and the `Computer` actions that read, scroll,
  move the pointer or show an app run. All others wait for a typed line. The
  folder has no manifest, so no host loads it, and nothing uses the microphone.
  Tested with invented transcripts only.
- `18:25:15 -0500` **`Computer` can draw many freehand strokes in one call**
  (`ma-computer-use-plugin`). `mouse` with `op: "path"` takes `strokes`, maps the drawing
  space `view` to the canvas `box` with one scale, and can make smooth curves. The helper
  refuses a plan that does not fit in the window or in the time before the first stroke.
  It checks the window and password fields before each stroke, and stops when the user is
  active. The result gives the number of completed strokes, also after a stop.
  It came with helper 14, which lost points in its live test: see "Fixed" for helper 15.
- **`Computer` tells the model how to draw, and refuses a stroke that starts on a tool**
  (`ma-computer-use-plugin`). Not live tested with this code. No change of the helper.
  1. The `op` text has the steps: the pen key, a screenshot, the free canvas, one object in each
     `path`, and a look after each one.
  2. A `path` whose stroke starts on a control or in a panel draws nothing and gives
     `path_starts_on_control`, with the stroke indexes and `freeArea`. When the check could not
     run, the path runs and the result has `startCheck`. Known limit: a control that is not in the
     Accessibility tree is not found.
  3. Each stroke end gets 9 small steps and each sharp corner 3, because Excalidraw smooths the
     pointer and cut them. A plan of more than 20 s gets fewer steps, so it still fits in the time.
  4. A `path` with no target names the front window at its points. The action `click` runs as
     `mouse` with `op: "click"`. A `batch` with more than 20 steps tells what to do.

- **`Computer` can start an app and open a page** (`ma-computer-use-plugin`). `open` takes
  `bundleId`, `url` or both, waits for a window that answers, and gives its `windowId`
  and `pid` for the next steps of a `batch`. Only `http` and `https` URLs are permitted.
  `page` says if a new page was seen. Also, `windows` gives `app_no_answer`, not an empty
  list, when the app does not answer, and `AXConfirm` in a text field with no focus gives a
  warning. The live test is not complete.

- **`Computer` draws its own cursor and leaves your mouse alone when it can**
  (`ma-computer-use-plugin`). A colored pointer glides to the target, shows a ripple
  on a click and a badge while the agent types, and fades out. A single left click on
  a native button, check box, radio button or disclosure triangle, or on an empty
  text field, uses Accessibility, so the real pointer does not move. The other clicks
  and a drag use the real pointer for a short time and then put it back. `via` in the
  reply says which way was used: `ax` or `pointer`. Live on 5 Calculator buttons, the
  real pointer did not move. Move, down, up and a scroll at a point still move it.

- **`Computer` shows what the agent does, and a status icon tells you if it has control**
  (`ma-computer-use-plugin`). Tested offline.
  1. The drawn cursor has a label, for example `clicking...`, `drawing...` or `working...`. It
     never shows the text or the key. When you take control, it goes away.
  2. The status icon shows `Computer use on`, `Computer use ready`, `Paused, you have control`
     (also up to 3 s after the last action) or `Input off`. With the kill switch on, only a
     refused input brings `Input off` back.
  3. Its glass background has three styles: set `plugins["ma-computer-use"].badgeStyle` in the
     config, or `CUD_BADGE_STYLE`, to `regular` (the default), `tinted` or `clear`. An older
     macOS shows a dark blurred background, and Reduce Transparency or Increase Contrast a solid one.
  4. The reads at the point of one click share 2 s, or the time that the call has left when that
     is less. Then the helper sends no input and gives `point_no_answer`, or
     `point_not_in_window` when the check of the target got no answer. A batch with
     `stopOnError: false` continues.
  5. When a press gives `invalidUIElement`, no mouse click follows, because the press can have
     closed a dialog. The step gives `warning`, and a batch now shows the full text of it.
  6. The pointer also goes back after a click or a drag that stopped, for example when secure
     input came on. It stays when you used the mouse or the keyboard.

### Changed

- **`Computer` `wait` stops early when more time does not help** (`ma-computer-use-plugin`).
  A `wait` for a page, a title or a window stops with the code `no_change` when nothing
  changed for 5 s, for example because the app has no window or the previous page stayed. The
  error gives the window titles, the front app and what to do next. `gone`, `focused` and a
  control in an open window keep the full `timeoutMs`, and `timeoutMs: 30000` always does. So
  does a wait while its last check failed. `helperVersion` is `11`. The live
  test is not complete: it stopped at its first case because the user typed.

- `14:53:37 -0500` **`Computer` input starts at once when the user is idle**
  (`ma-computer-use-plugin`). Before, each call waited 2 s, also when the user did
  not touch the Mac. The helper now asks macOS how long the user was idle, and the
  quiet time is 0.4 s. The watch for user input stays on for 60 s after the last
  call. A touch of the user still stops the input. Live in TextEdit, median of 5
  calls: a click took 89 ms, and a text of 11 characters 229 ms. One shortcut took
  192 ms, and 2.2 s before. The stop on a mouse move and on a key also passed live.
  Not proven: if 0.4 s is sufficient for a person who types slowly.
- `14:19:06 -0500` **A `Computer` snapshot is now a short text**
  (`ma-computer-use-plugin`). The default gives one line for each control, with its
  element id. `format: "text"` gives the content, and `format: "json"` the full tree
  as before. On a synthetic tree of 459 nodes, the list has about 2,700 characters,
  and the JSON 105,000. `find` by title also matches the description, and the help of
  an element with no other label. `matchedBy` says which one agreed.
- **The helper version is now 15** (`ma-computer-use-plugin`). Versions 10 to 13 were
  never installed alone. Live test of 14, 2026-12-24, 20:01 to 20:05 EST: a held Fn key
  and the stop on a mouse movement passed (button up after 11 ms), and 13 of 13 password
  cases passed. The version 9 control failed, as it must. `path` lost 31 of 120 points in a
  test window and 35 of 120 in Excalidraw. Live test of 15, 23:28 to 23:31 EST: `path` lost 0
  of 120 points in the test window (3 of 3 runs) and in Excalidraw (1 run). With the old pause
  of 8 ms, the test window lost 1 of 120 in 3 of 3 runs, not 31. A picture shows the status
  badge with its text. From source, run
  `bun run bin/cud.ts build --if-needed`. The next `Computer` call then replaces an
  older helper.
- **The kill switch error tells the agent to ask the user**
  (`ma-computer-use-plugin`). It no longer names the file or a command. The
  `secure_input` stop has a hint for a browser that keeps secure input on after a
  password field.
- `13:02:41 -0500` **`Computer` can refuse keys in some apps**
  (`ma-computer-use-plugin`). Some apps with weak Accessibility support can now
  refuse `type` and `key`, because the helper cannot read their focus.
- `13:41:41 -0500` **The delta protocol is now in core**
  (`ma-llm-generic-endpoint-plugin`). The plugin uses
  `@minimal-agent/core/plugin-api/llm/delta-proxy` and has no copy of its own.
  With a proxy that sends `provider_code` and `provider_type`, a billing error in
  a stream stops the turn, and a known overload is retried. Needs a core with
  this export.

### Fixed

- `20:57:57 -0300` **An abort during a Cursor tool call stops the calls that wait**
  (`ma-llm-cursor-plugin`). This is for the default bidi path.
  - Before, the next prompt could run an old call that waited on the open connection. Now an
    abort during a tool closes the connection, so waiting calls do not run. This needs a core
    with `RunContext.turnSignal`. With an older core, the plugin uses the abort mark of the core.
  - If the connection fails after a tool result but before the reply ends, core applies its retry
    policy. Before, the close could look like an empty reply. A completed call does not run again
    after a retry.
  - Blank call ids, id conflicts and reused exec numbers do not run.
- `20:57:57 -0300` **Damaged Cursor tool input no longer runs a tool**
  (`ma-llm-cursor-plugin`). Before, bytes that could not be decoded became `{}`, a null or a
  missing argument. Now the call does not run: the unary reply ends with a permanent error, and
  the default connection returns an error for that call. When its exec number or call id is
  damaged too, the default connection stops the reply and sends nothing for it. A KV request or
  an interaction query with a damaged id also stops the reply.
  - This is stricter than protobuf: a message field that must occur one time and comes two times
    is a fault, and the call does not run. Repeated list and map entries stay valid.
- `19:18:20 -0300` **Overlapping tool calls of Cursor keep their own input on the unary path**
  (`ma-llm-cursor-plugin`). The unary path is not the default: it runs only with
  `MA_CURSOR_BIDI=0`.
  - Before, the translator had one slot for a pending call and did not compare call ids. With
    two open calls, the second call ran with the input of the first one, and the first call was
    lost. A call that started with no arguments ran at once with `{}`.
  - Now each call has its own entry. The full wire id, the tool, the provider and the input of
    all its events must agree. If not, or if an event can be for two calls, the reply stops with
    the error `cursor_tool_call_mismatch`, and no call runs.
  - An exec request for a started call ends the step, and only the call that it names runs. If
    the stream ends first, an open call does not run. An event with no arguments never replaces
    the arguments of an exec request.
  - With `MA_CURSOR_BIDI=0`, core waits before it retries a request after a tool call timeout. A
    request that this connection can never answer still stops with an error.
  - A started call times out when it gets no arguments in 30 s (`cursor_tool_call_timeout`).
    Nothing starts these 30 s again.
  - After an exec request for no started call, the reply goes on. It times out after 30 s with no
    new text or thinking (`cursor_exec_timeout`), and no call runs. Heartbeats and a repeated
    request do not start the 30 s again. The connection can never answer a request that is not an
    MCP call, for example `mcp_state_exec_args`. Before, the reply waited for the limit of the core.
  - Known limits of the unary path:
    - Use the default bidi path for tools.
    - An interaction query, a KV request or an unknown tool start with nothing after it has no
      limit of its own. With heartbeats, only the 30 min limit of the core ends such a reply.
    - The reply ends at a complete tool step or at the end of the turn. Text, usage or an error
      that the server sends in a later frame is not read. This is as before.
    - A reply that is cut after some text, with no end frame, can look complete. This is as
      before.
- `21:07:00 -0300` **Broken tool arguments no longer run a tool with `{}`**
  (`ma-llm-anthropic-plugin`, `ma-llm-ollama-plugin`, `ma-llm-antigravity-plugin`,
  `ma-turn-recovery-plugin`). The model gets an error result for that call, and the other calls of
  the reply run. This includes an explicit `null` in an Anthropic reply that is not a stream.
  Ollama and Gemini now tell core if the server sent the input or if it is a default. The
  error text says what the arguments were, also when they arrived two times with different values.
  Needs the core of the same release.
- `21:07:00 -0300` **A lost frame in the other reply formats no longer lets a tool run**
  (`ma-llm-anthropic-plugin`, `ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`,
  `ma-llm-antigravity-plugin`, `ma-llm-ollama-plugin`, `ma-llm-generic-endpoint-plugin`). This is for
  Anthropic Messages, Gemini, Ollama and the delta codec. No tool call of such a reply runs. A lost
  frame after `message_stop` does not send an Anthropic reply again. Needs the core of the same
  release.
- `21:07:00 -0300` **Ollama keeps the output limit of a reply with a tool call**
  (`ma-llm-ollama-plugin`). Before, the stop reason became `tool_use`.
- `20:14:08 -0300` **OpenAI Responses blocks incomplete tool batches** (`ma-llm-openai-plugin`).
  No tool in the batch runs if a frame is malformed before completion or if call identities
  conflict or are ambiguous. An unindexed repeat must match one closed call. Repeated final input
  must match the original text exactly. In strict and non-strict modes, the first nonempty source
  takes priority: `output_item.done`, `arguments.done`, then accumulated deltas. This includes an
  explicit `{}`. Each open call permits 1,024 empty deltas. A separate limit of 1,024 discarded
  events applies across the response. The adapter ignores later stream events after the first
  terminal event. Cancellation during the grace period takes priority over completion.
- `19:26:01 -0300` **Streamed tool arguments no longer go to a different call**
  (`ma-llm-grok-plugin`, `ma-llm-meta-plugin`, `ma-llm-opencode-go-plugin`,
  `ma-llm-opencode-zen-plugin`). Before, two open calls with one item id could run with the
  arguments of the other call, and a call could run with `{}` although the server sent an input.
  Now each identity field of an event (`item_id`, `output_index`, `call_id`) must agree with one
  known call. A call that had no id keeps the first id that fits only that call. The forms in
  this list now end the reply with a nonretryable error, and no tool of the reply runs. These
  forms have only synthetic test coverage.
  - Argument events with no `item_id` and no `output_index`, when the reply has a second call.
  - Argument events with only an `item_id` that two calls share.
  - A known id with the index of a different call, or with a wrong index.
  - A correct index with an id that is not the known id of that call.
  - An argument event before the opening item of its call.
  - Two or more open calls with no id, and argument events with no index.
  - Two calls at one index, open or closed, and a final item with no ids.
  - A repeated final item with a different input text, status, `call_id` or name. An identical
    repeat, or one with no input, is ignored.
  - A final item with no index that fits no call, or more than one call, also when all of them are
    closed. When the reply has a second call, the first final item of a call must also have the
    known id or `call_id` of that call.
  - An opening item with a nonempty input, when the final item has no input and the streamed
    input is absent or does not start with the input of the opening item. An explicit final `{}`
    is valid.
  - Arguments that are not empty after the final item of their call, when no event gave that call
    an input before. After an explicit `{}` or a different input, they are ignored.
  - More than 1,024 ignored or repeated events in one reply, or too much text in them.
  - More than 1,024 empty argument deltas for one open call.

  Also: a nonempty `function_call_arguments.done` replaces the collected deltas when the final
  item has no arguments, and later deltas of that call are ignored. The first terminal event
  decides the result, so a later event cannot change a `max_tokens` stop into an error. A user
  abort in the short wait after that event is still an abort.
  The final value of the server now wins over different streamed deltas. When a malformed frame
  is lost before the end event of a reply with a tool call, no call of that reply runs, and the
  request goes again at most 3 times. If a temporary network failure closes the connection before
  the end event, the usual retry rules apply. This needs the matching core change.
- `16:10:35 -0500` **Tool calls of GPT models on OpenCode are no longer refused**
  (`ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`). A tool with no `strict` value
  now goes out with `strict: false` for the `gpt-*` models on the Responses format. Before, the
  key was absent, and the server made the tool strict with each optional parameter required. The
  model then had to send fillers, and `Task` refused the calls. An explicit `strict` value stays.
  Requests for the other models do not change.
- `20:09:18 -0500` **An Antigravity token refresh that hangs now ends after 10 s**
  (`ma-llm-antigravity-plugin`). The host holds the refresh lock of the credential during the
  request, so a request with no limit made the other sessions wait up to 30 s. The quota probe
  also reads the store again after a refresh. Before, a login at that moment could send the new
  token with the project of the old account.
- `19:55:53 -0500` **The Antigravity quota probe no longer refreshes a token by itself**
  (`ma-llm-antigravity-plugin`, todo 030). Before, a probe with an expired token sent its own
  refresh with no lock and then dropped the new token. Now it uses the refresh of the host
  (`refreshStoredOAuth`), which holds the lock of the credential and stores the token. Two
  sessions that start at the same time send one refresh. With an older core, the status bar
  shows no quota until the next model request refreshes the token.
- **The `Computer` helper no longer hangs on a Mac with no WindowServer**
  (`ma-computer-use-plugin`). On such a Mac, for example a headless Mac with the service
  disabled, macOS never returns from a call that makes an input event. Now each input and
  `open` stop at once with the code `no_window_server`, and a `batch` stops there too.
  `--selftest` stops with the exit code 69, and `cud build` fails and names the cause.
  Tested on a real Mac with no WindowServer. Not tested: a locked screen and a session over
  SSH. `helperVersion` is `17`.
- `15:29:24 -0500` **A late end of an old delta turn does not change a newer turn**
  (`ma-llm-generic-endpoint-plugin`). Each turn of the `openai-chat-delta` format now has an
  owner id. The store can remove the state of a session while its turn is open (more than 256
  sessions). Before, the old turn could then end, reset or commit the state of the newer turn.
  A parallel `:fork:` turn with no `delta.done` also does not shorten the wait of the session
  any more. An abort now ends a reply that is silent, also when the body does not react to it.
  Needs the `signal` option of `readDeltaSse` from core.
- **`Computer` `path` makes sharp corners in Excalidraw** (`ma-computer-use-plugin`). Tested
  offline only, with a model of the Excalidraw pen. No change of the helper.
  1. A corner of 45 degrees or more now gets 8 points of 1 pixel, each with the 20 ms pause.
     Before, it got 3 fast steps, and Excalidraw lost some of them and cut the corner. This adds
     about 0.18 s for each corner (calculated). When the time is short, a corner gets 6, then the
     3 fast steps, then none. Smooth curves and smaller bends do not change. The corner where a
     closed shape starts and ends gets the slow points too, and so does a point given two times.
  2. All `path` steps of one `batch` now share the 20 s for small steps. Before, each had 20 s,
     so a third path could get `path_too_long_for_time`. A slow start of the helper, or slow steps
     before a `path`, now give fewer small steps. The plan also counts a long `type` and a `key`
     with `holdMs`. A path that drew nothing gives its time to the others, if all later steps
     still fit. Known limit: each other slow step between two paths, for example `activate`,
     `screenshot` or `perform`, can still cause that error. So can a `find` or a `snapshot` of
     more than 8 s: a `json` `snapshot`, or a very slow app.
  3. When the Accessibility tree was cut and no bad start was found, the result now has
     `startCheck`. The text asks for `windowId` only when the call had none.
  4. When a session cannot read or write its lease file, the call gives a tool error with the
     path and the cause. Before, it failed with a raw `EACCES` error.
- **The `Computer` helper stops after the last session closed** (`ma-computer-use-plugin`).
  Before, it continued for 10 minutes or more. Now it stops after 10 s with no session and no
  request, also after a crash or a `kill -9` of the session. Measured with a private helper:
  10.2 to 11.7 s. While one other session is open, it stays. `CUD_IDLE_MS` still sets a
  different time. The time while the Mac sleeps does not count for the 10 s. It counts for the
  24 hours after which a lease with no call ends. There was no test with a real sleep. A web
  server has one lease for all its sessions, until the server stops. `helperVersion` is `16`.
- **A `Computer` call that comes while the helper stops is not lost** (`ma-computer-use-plugin`).
  Before, such a call could fail with `request failed: ENOENT`. Now the first call of a session
  writes its lease and pings again, and a helper that stops refuses the ping. Then a new helper
  starts and waits for the lock of the old one. A session with older plugin code can still lose
  such a call.
- `22:10:00 -0500` **More than 20 images in a request no longer stop an Anthropic session**
  (`ma-llm-anthropic-plugin`). The plugin now declares the limit of the API: with more than
  20 images in a request, also images in tool results, no side can be over 3000 px
  (https://platform.claude.com/docs/en/build-with-claude/vision#request-limits). Core then
  resizes the images that are over it before each send. An image that is only over the 5 MB
  value of the plugin does not change before a send. The other limits do not change. This
  needs a core with `manyImages` in `MediaLimits`.
- `22:10:00 -0500` **A `Computer` screenshot of a large display keeps a correct `scale`**
  (`ma-computer-use-plugin`). A `screenshot` with no `maxSize` now has at most 3000 px on its
  long edge, also in a `batch`. The helper makes the image, so `scale` is correct for it if
  the file is under the byte limit of the model. Core makes a larger file smaller.
  Without this, core makes an image over 3000 px smaller for an Anthropic model, and a click
  from its pixels can be wrong. A given `maxSize` does not change. With a value over 3000,
  core can still make the image smaller. The helper does not change.
- `18:47:50 -0500` **A reader never sees a part of the job list**
  (`ma-background-plugin`). The job index `<sid>.bgjobs.jsonl` is now written to a temporary
  file and renamed, so another session that shows the jobs gets the old list or the new one.
  Not fixed: two processes with one session id can still lose records, or use one job id two
  times.
- **The brightness, volume and mute keys no longer stop `Computer`** (`ma-computer-use-plugin`).
  The helper took each key as "the user is active", so a change of the display brightness
  stopped a drawing. It now compares the code of a key with a short list and forgets it. It
  never keeps or logs a key. The list also has F14 to F18, because an app such as BetterDisplay
  changes the keys into these. With Command, Option, Control or Shift, they still stop the
  agent. So do typing, a click, a scroll and a mouse move. Live test with a person: a drawing of
  40 strokes continued during the brightness and volume keys. It stopped after a mouse move and
  after the space bar.
- **`Computer` `path` gives each point more time** (`ma-computer-use-plugin`). Helper 14
  waited 8 ms after each point, and apps lost about a quarter of the points. The probable
  cause, not proven: moves that come in one frame are joined. Now the pause is 20 ms after each
  point that the model gave, and 8 ms after a point that `curve` adds. The time plan uses the
  same pauses, so fewer strokes fit in one call: 60 strokes of 12 points need 17.4 s, and
  9.5 s before (calculated). In a long stroke, the helper checks the window after each 11
  moves, about as often in time as before. `helperVersion` is `15`. Live test: 0 of 120 points
  lost in Excalidraw, see "The helper version is now 15".
- `17:45:59 -0500` **The status file of a background job is never half written**
  (`ma-background-plugin`). The runner now writes a temporary file in the same folder and
  renames it. Before, it wrote into the file, so a reader could find it empty. This failed
  a plugin test in CI.
- **A stale Fn flag no longer blocks `Computer` input, and a refusal names the class of your input**
  (`ma-computer-use-plugin`). Tested offline.
  1. macOS can keep the Fn flag on with no key down, and then each input stopped with
     `yielded_to_human`. Fn now counts as held only while one of its keys is down. When a
     modifier key or a mouse button is held, the error names it. For a different key it says "a key".
  2. With `yielded_to_human`, `userInput` is `pointer_move`, `click`, `scroll`, `key`, `modifier`,
     `held` or `unknown`, and `hint` tells when to try again. It never has the character, the
     point or the app.
  3. The first input after a pause no longer misses your last keys. The helper trusted an idle
     time of macOS that can be about 0.5 s old, so it could move an app to the front while you
     typed. Now it watches for 0.4 s itself.
  4. For input that the watch did not see while it was on, the helper now adds 0.5 s to the time
     that macOS gives. This makes the gap smaller, and does not close it: macOS can give an older
     time after a pause. What remains: you type during secure input, and the agent makes a call in
     the next 0.4 s.
- `15:30:27 -0500` **`Computer` scrolls what is at the given point**
  (`ma-computer-use-plugin`). Before, a `scroll` with `x` and `y` could scroll
  what was below the old place of the pointer, and the result was still `ok`. The
  helper made the scroll event before it moved the pointer, so the event kept the
  old place. Now the event has the given point. `helperVersion` is `9`. Tested
  live in Chromium: 11 of 11 scrolls at a point were correct, and 0 of 11 without
  the fix. Known limit of this test: the two places were two panes of one window,
  not two windows or apps.
- **A pull no longer makes `Computer` stop a helper that it cannot replace**
  (`ma-computer-use-plugin`). Before, a newer client stopped the older helper and
  then started the old binary from the disk, so all sessions lost their helper.
  `cud build` now writes a stamp next to the binary. The client, the recovery and
  `cud restart` stop a helper that answers only when the stamp shows that the
  binary is new enough. The recovery and `cud restart` can also restart a helper of
  the correct version that runs the file on the disk. `cud restart --force` skips the check.
  Without a good binary, an older helper of the same protocol serves reads, and all input
  is refused before it is sent. The error gives the agent one command,
  `cud build --if-needed`. This command is safe to repeat. It gives exit code 0 for a
  good or a new binary, 3 for no Swift compiler, and 1 for another failure. A
  helper that does not answer can still be stopped.
- `13:02:41 -0500` **`Computer` combos, shutdown and user input**
  (`ma-computer-use-plugin`). A combo with an unknown modifier, for example
  `cmd+shfit+q`, is an error, and no key is posted. Before, the helper ignored
  the unknown part. A SIGTERM no longer causes a stall of about 200 ms, which
  occurred when an input step waited for the main thread. When the tool replaces
  an old helper, it sends no SIGKILL while another live session uses that helper.
  `cud stop`, `cud restart` and the recovery after a screenshot timeout can still
  send it. The recovery does not stop the helper while another call of the same
  session is active, and the agent sees "The helper is busy with another call of
  this session". After a `type` with no answer, the error says that part of the
  text can already be typed. A number that is not finite in a request, for example
  `-1e999`, no longer aborts the helper when it writes the action log. When the
  main thread of the helper is busy, a key of the agent does not stay down: after
  100 ms the helper releases it and stops the input. All input events use one shared event source with no local event
  suppression, so the events of the agent do not block the keyboard and mouse of
  the user.
- `13:41:41 -0500` **A full context behind the delta proxy starts a compaction**
  (`ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`). The proxy gives
  each provider error the type `upstream_error`, and the plugins read the type
  before the code. For this type they now use the code, for example
  `context_length_exceeded`. The class of a direct reply does not change.
- `13:31:17 -0500` **A failed turn no longer costs a full resend through the delta
  proxy** (`ma-llm-generic-endpoint-plugin`). After an abort, a timeout, a lost
  connection to the proxy, a missing `delta.done`, a 429 or a 503, the next
  request continues from the last stored prefix. Before, it sent the full
  history, which lost the reasoning that only the proxy holds, so the provider
  read a large part of the prompt again. The full history still goes out when the
  proxy rejects the prefix, when it stored nothing, after an upstream 400, 413 or
  422, after 2 failed requests with an unknown cause and no stored turn between
  them, and after 3 with a 507. A 500 has an unknown cause, and so has a reset or
  a cut reply of the provider. A provider error in a stream has a known cause only
  when the proxy sends `provider_code`, `provider_type` or `type`. The automatic
  retries of one turn count too. A 413 of the proxy itself (`max_body_mb`) and its
  400 `bad_headers`, `bad_upstream` and `bad_envelope` keep the prefix. Images of
  a failed turn are uploaded again. If the provider rejects the full history too,
  or if it fails three times with a 507 or two times for another cause (for example
  a 504 or a proxy 413), the next request uses the stored prefix again. Before, a provider that requires
  the reasoning of earlier replies rejected each request after any failed turn, and
  the session was stuck. The statuses 521, 523, 525 and 530 keep the prefix. The
  rules are in `@minimal-agent/core/plugin-api/llm/delta-proxy`, so the native
  proxy speedup of core has them too. Needs a core with `openDeltaSession`.
- `14:33:06 -0500` **A new model, endpoint, upstream or credential no longer gets
  the stored prefix of the old one** (`ma-llm-generic-endpoint-plugin`). The
  first request after such a change sends the full history. Before, a new model
  got the reasoning of the old model. The client keeps only a digest of the
  credential.

## [0.1.2] - 2026-12-24

The `Computer` input changes in this version are tested offline only. No live input test ran.

### Security

- `todo 003` **Plugin subprocesses read the project folder from
  `MINIMAL_AGENT_CWD`.** Core starts every plugin subprocess in a neutral
  empty folder, so Bun reads no `tsconfig.json`, `jsconfig.json`,
  `bunfig.toml` or `.env` of the project. `ma-env-info-plugin/gather.sh`
  takes `cwd` and its git probes from `MINIMAL_AGENT_CWD` (falls back to
  `$PWD` outside the agent). `ma-intercom-plugin` reads
  `MINIMAL_AGENT_CWD` before `PWD`. Any other plugin subprocess that needs
  the project folder must read `MINIMAL_AGENT_CWD`; `$PWD` is the neutral
  folder.
- `17:06:15 -0500` **Diagnostics no longer runs the `typescript` package of the
  project in the agent process.** After an edit of a TypeScript file, the
  check for "is this file in the tsconfig" loaded `node_modules/typescript` of
  the project, so a cloned repo could run its own code there. The check now
  reads `tsconfig.json` itself, with the same `files`, `include` and `exclude`
  rules as `tsc`. It does not follow `extends`: with a base and no own
  `include`, a file counts as in the project. A crafted pattern can no longer
  stop the agent. Not changed: diagnostics still
  starts the tools of the project, for example `node_modules/.bin/biome`, as
  separate processes (umbrella todo 002).
- `15:22:00 -0500` **Plugin scripts from source ignore the Bun files of the
  project.** The shebang of each plugin script that is not a development
  script (`cli.ts` of file-lock,
  history, memory, tasks and web-search, `cdpd.ts`, `cud.ts`, the runner, the
  CDP server, the backends and the slash menu preview) starts Bun with
  `--config=/dev/null --no-env-file --no-install --tsconfig-override=/dev/null`,
  so the `tsconfig.json` or `jsconfig.json` `paths`, the `bunfig.toml` preload
  and the `.env` of the project have no effect. The scripts that the
  agent starts get the same flags from core `selfSpawn`. A `bun` override in
  `MINIMAL_AGENT_BG_RUNTIME` or `MINIMAL_AGENT_BIN` must carry the flags
  itself. Bun does not install a missing package for these scripts: run `bun
  install` in the plugin. Needs a core with `BUN_ISOLATION_FLAGS`.
- `17:39:41 -0500` **A project skill no longer runs its `scripts/register.ts`
  at session start** (`ma-skills-plugin`, todo 011). The import ran project
  code in the agent process. It is skipped for skills in `.agents/skills` and
  `.claude/skills` of the project, with one warning in the log and a note in
  `Skill info`. The skill and its `metadata.tools` still load. There is no
  approval step yet: to load the script, move the skill to `~/.agents/skills`.
- `18:50:50 -0500` **`Computer` protects passwords and marks screen text as
  untrusted** (`ma-computer-use-plugin`). The value of a password field is
  always `[redacted]`, and `setValue` on it fails with `secure_field`. The
  action log keeps no typed text, value or character key. Text from the screen is
  marked as untrusted for the model. Not filtered: screenshots, window titles
  and a field that shows its password.

### Added

- `17:28:44 -0500` **Thinking-history keep mode Phase 2**
  (`ma-llm-anthropic-plugin`, `ma-sub-agents-plugin`). `thinkingHistoryKeep:
  true` is an explicit 5.x allowlist: Opus 5/5.5/5.6, Sonnet 5/5.5/5.6,
  Haiku 5.5 and Fable 5.2; 4.x models (including Opus 4.8), Fable 5/5.1 and
  all ad-hoc fallbacks stay false. The `withoutThinkingBlocks` heal tags
  `message_start` with `thinkingStripped: true` (stateless plugin, no plugin
  latch). `ma-sub-agents-plugin` overrides `--thinking-history` to `strip`
  when the lead session has a persisted failure latch. On an older core
  without this record, the plugin still loads and changes nothing. Added real
  `claude-opus-5-6` HTTP 400 fixtures and tests.
- `18:14:59 -0500` **Cache misses are sorted by cause and one summary is
  reported** (`ma-cache-plugin`, todo 009). Each break is sorted into the
  action group `fixable`, `expected`, `external` or `unknown` (new
  `summary.ts`). A miss is a cost, not an error: the per-turn
  `cache.anomaly` lines for `prefix_changed` and `server_miss` are now info.
  Each session says ONE `cache.didSummary` bus event and ONE `cache.summary`
  diagnostic at 1, 3, 10, 30, 100, ... misses, loud only for a `fixable`
  miss with a cost of 0.5 USD or more. After 3 `fixable` misses with the same
  cause, one log line names the intended strategy: `keep_thinking_history` for
  a thinking cause, `inspected_by_owner` for any other cause. It is recorded
  only: nothing saves or applies it, and there is no resend.
  `ma-acp-plugin` sends a warning notice for a loud `cache.summary`, one for
  each top cause on a connection. A quiet summary gives no notice.
  Needs the `cache.didSummary` contract of core.

- `13:28:26 -0500` **Config hooks on plugin events** (`ma-hooks-plugin`).
  `hooks.json` accepts `event.NAME` keys, for example `event.title.saved`,
  for a public EventBus event. Five events at the start or the end of a session
  are not supported, for example `agent.willStart`. These hooks only observe: they cannot block,
  rewrite or add context. Runs of one hook in one session keep their order, and
  at most 32 wait (then the oldest is dropped). `/hooks list` shows private and unsupported events with a
  reason, and the exit code of a hook that failed. `examples/rex` sets the
  label of a Rex block from the session title. Needs a core with
  `ctx.hookEvents`. On an older core, event hooks show as unsupported.
  Config warnings and hook errors now reach the log also when `startup.rows`
  builds the engine first, so an existing hook that fails can now show
  warnings.
- `19:06:06 -0500` **`Computer` stops when the user touches the Mac**
  (`ma-computer-use-plugin`). Before its first input, a call waits for 2 s with
  no user input, 5 s at most. A key, click, scroll or mouse move of the user
  stops the input with `yielded_to_human`, and this always stops a `batch`. The
  helper keeps no key and no pointer position. Trackpad gestures and media keys
  do not stop it.
- `17:03:03 -0500` **`Computer` gets `batch`, `wait` and viewable screenshots**
  (`ma-computer-use-plugin`). `batch` runs 1 to 20 steps, and a step can use a
  result of an earlier step, for example `$prev.el`. `wait` waits for
  `element`, `gone`, `title` or `focused` (default 5 s, at most 30 s). A
  screenshot is attached as a PNG image of at most 32 MiB, and a `batch` gives
  its last 3 images. `windowId` now also works for `activate`, `snapshot`,
  `find`, `mouse`, `type` and `key`.
- `20:01:16 -0500` **Notice for removed media** (`ma-acp-plugin`). When a model
  rejects media and core sends the turn again with text in its place, the
  editor shows the notice "Media input replaced with text".

### Changed

- `15:36:04 -0500` **System prompt 2-marker cap goldens** (`tests/request-golden/`,
  `tests/ste/`). Updated request goldens and `cache-anchor-append-only.test.ts`
  for core emitting at most 2 system cache markers, so multi-turn requests carry
  the F1 rolling anchor marker alongside the tail marker (2 system + 2 message =
  4). Added the narrow `isAfterInstructionsMarkerRemoval` allow-rule in
  `tests/ste/golden-anchor-marker.ts` (with unit tests in
  `tests/ste/golden-anchor-marker.test.ts`) for the removed `cache_control` on
  `system[2]` (`afterInstructions`) when a marked `sessionContext` follows and
  at most 2 system markers remain.

- `13:10:23 -0500` **Claude Opus 5.6 and Sonnet 5.6** (`ma-llm-anthropic-plugin`).
  Both are registered from the live `GET /v1/models` data and the
  platform.claude.com pages: 1M context, 128k output, adaptive thinking,
  default effort `medium`, no fast tier on the Claude API, 128k batch output.
  Opus 5.6 is $4/$20, Sonnet 5.6 is $2/$10 (cache read 0.05x). The provider
  default model is now `claude-opus-5-6`, and the `balanced` and `deep`
  sub-agent roles resolve to the 5.6 models. The per-turn-control and
  mid-conversation tool-change betas include the 5.6 ids (live probe passed).
- `19:06:06 -0500` **`Computer` input needs the Input Monitoring permission**
  (`ma-computer-use-plugin`). Give it to the terminal app, or `mouse`, `type`,
  `key`, `activate`, `setValue` and `perform` fail. The helper protocol is now
  3 and the helper version 6, so an older helper is replaced: from source, run
  `bun run bin/cud.ts build`. A mouse `down` works only in a `batch` that also
  has the `up`. Numeric fields have limits, and `type` takes at most 10,000
  characters.

### Fixed

- `todo 005` **A complete reply is not sent again when the connection resets
  or stays open.** The provider adapters stop at the end event of their
  stream (chat, Responses, Anthropic, Gemini, Ollama, delta) and pass the
  request signal, so a user stop is still a stop. Cursor does not change. The
  generic endpoint sends `message_stop` before it waits for `delta.done` and
  keeps content that comes after `finish_reason`. It uses the 4 s wait only for
  a server that sends the `x-delta-proxy` header.
- `19:49:34 -0500` **A complete reply on a connection the provider kept open is
  no longer retried (todo 005).** Before, the chat stream and the delta stream
  waited for EOF, the stream watchdog fired `stream_idle`, and the request was
  sent again (the provider can bill it twice). Now a chat stream (`parseSse` in
  core, with `chatReplyComplete`) stops at most 250 ms after `finish_reason`
  and cancels the wire. The delta stream (`readDeltaSse`) ends at `delta.done`,
  or when a wait from the first `finish_reason` or `[DONE]` ends: 4 s for the
  delta proxy, else at most 2 s for usage or `[DONE]` and then 250 ms. After
  one 4 s wait with no `delta.done`, the next turns of the session use the
  short wait. A stream cut before its end is still an error.
- `14:53:53 -0500` **Delta proxy errors, cut streams and resume**
  (`ma-llm-generic-endpoint-plugin`). An SSE `error` frame is now an error, and
  a stream that closes with no `finish_reason` and no `delta.done` counts as
  cut. Before, both looked like a normal end. An error after a complete reply
  keeps the reply. The client resumes from the stored prefix only when the
  tool call ids, names and arguments match, and when the image type and
  `detail` did not change. When the proxy stored nothing (`prefix_len` 0), the
  next turn sends the full history.
- `17:49:25 -0500` **Limited retries for an unknown provider error**
  (`ma-llm-generic-endpoint-plugin`, todo 004). An `error` frame of the delta
  stream with a code that core does not know is retried 3 times at most, then
  the run stops with a message that names the code. Known temporary errors, for
  example `overloaded_error` and `upstream_timeout`, still have no limit.
- `08:53:14 -0500` **Images in a failed tool result no longer break the
  request** (`ma-llm-opencode-zen-plugin`, `ma-llm-opencode-go-plugin`). The
  Anthropic Messages API takes only text in an error `tool_result`. Images and
  documents now go after the tool results, with a text marker in their place.

- `13:10:23 -0500` **Self-heal of a thinking-binding error**
  (`ma-llm-anthropic-plugin`, Claude 5.5, 5.6, Haiku 5.5, Fable 5.1 and 5.2). On the
  400 "thinking block is bound to a different conversation", the adapter sends
  again one time with `thinking.block_binding.prefix_mismatch_behavior:
  "drop_block"` and the `thinking-binding-controls-2026-08-01` beta (also on
  api-key auth). The session stays latched, so each later request sends
  `drop_block` too. A second such 400 on a latched session does not loop. When
  `drop_block` cannot apply (another model, or thinking is off), the adapter
  sends again one time without the old thinking blocks.
  `ma-acp-plugin` maps the new `schema_enforcement_failed` stop reason.
- `18:38:31 -0500` **`Computer` sends input only to the named target**
  (`ma-computer-use-plugin`). A `windowId` or `el` must select exactly one
  window. The point of a click or scroll, and the keyboard focus for keys, must
  be in the target. If not, the call fails and sends no input. A stale element
  id gives `stale_element`.
- `17:44:54 -0500` **`Computer` never repeats a click or typed text after a
  timeout** (`ma-computer-use-plugin`). Core ran the same call again after a
  recovery. A call that sent input is now not run again. One call has a
  budget of 35 s.
- `15:20:08 -0500` **A more stable `Computer` helper**
  (`ma-computer-use-plugin`). Screen capture runs in a short-lived worker, only
  one helper runs for each socket, and a helper that hangs is restarted. It
  stops after 10 minutes with no request and no live session
  (`CUD_IDLE_MS` changes the time).

## [0.1.1] - 2026-12-23 and earlier

### Fixed

- `15:06:34 -0500` Core `9bde081` restores child process launches after a Bun upgrade.

- `14:51:57 -0500` ChromeCDP now finds headless Chrome on a fixed port and falls back to `DevToolsActivePort`. After a disconnect, the daemon reconnects on the next request without repeating the failed command.

- 2026-12-12: **Task TUI spacing** (`ma-tasks-plugin`). Removed the extra
  leading spaces from `renderTopLevelRowBody`, `renderSubtaskRowBody`, the
  empty list hint, and the footer in `lib/render.ts`. Each body row and
  closer now starts one space after the tool chrome (`╭ `, `│ `, `╰ `),
  instead of two or three spaces. Both `renderToolDisplay` (agent
  transcript) and `renderBlock` (standalone CLI) match.

### Changed

- 2026-12-12: **Refresh LLM model catalogs from live lists**
  (`ma-llm-ollama-plugin`, `ma-llm-openai-plugin`,
  `ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`,
  `ma-llm-openrouter-plugin`, `ma-llm-cursor-plugin`,
  `ma-llm-wafer-plugin`). Ollama 22 to 27, OpenAI adds `gpt-6.3-astra`
  plus chat sibling, Zen 87 to 118, Go 32 to 37, OpenRouter swaps
  `ling-3.0-tiny` to `ling-3.0-flash`, Cursor static catalog 460 to 540,
  Wafer 13 to 14 with `Ergo` plus live price drift. Anthropic stays 14,
  HuggingFace stays curated 8, Meta stays 14, Grok stays 13, Antigravity
  stays 23 static, Generic stays runtime only. Target tests updated.
  Gate: plugins typecheck plus target tests pass.

- 2026-12-06: **Live clocks render from the host frame time**
  (`ma-background-plugin`, `ma-sub-agents-plugin`, `ma-schedule-plugin`).
  Display text (clocks, blink frame, countdowns) uses the new optional
  `ctx.nowMs` from the live-area host, else `Date.now()` floored to the
  second (`lib/frame-now.ts`). Logic keeps `Date.now()`. All clocks on
  screen then change in the same frame, with no skip and no repeat.
  The frozen clock of a finished Jobs row is `floor(E - S + 400 ms)`, so
  the clock does not go back when a job ends in the prefetch lead.
- 2026-12-06: **Jobs live-test polish** (`ma-background-plugin`,
  `ma-sub-agents-plugin`). Every running dot blinks at 1 Hz with a phase
  of 0 or 1 from its id (no 2-5 s periods). The bar normalizer finds
  `[## ] 10%`, `[##> ]`, `[==== ]`, `|█ |`, `######` at each fill level.
  A finished row stays on screen for at least its hold (8 s / 60 s) and
  at most 1 s more. The final clock of a finished job adds the 400 ms
  prefetch lead and floors (it rounded up before): it is at most 0.4 s
  over the real run time, and its last step is +0 or +1, not +2.
- 2026-12-06: **The fleet widget has no truecolor fade.** The dot is a
  plain 1 Hz `●`/`○` blink, the same as the Jobs widget and the CLI tool
  tree.

### Added

`ma-sub-agents-plugin` now supports `--subagent-unclamped-tools` on the lead.
It lets specialists use their role tools outside the lead's list on spawn
and resume. Mode and plugin limits still apply. Workers without a role list
still inherit the lead's tool selection.

- 2026-11-27 `94f0edd`: **STE gate reads the prose of each prompt fragment
  handler** (`tests/ste/ste-fragment-prose.test.ts`). The test fails on a
  string literal, or an `echo`/`printf` literal of a shell handler, of 4 or
  more words in a `promptFragments` handler that does not come from a
  `prompts/*.md` file. The env-info shell header is a new `shell-echo` STE
  surface, because a subprocess cannot read a prompts file in the compiled
  binary. New prompt files: `ma-agent-identity-plugin/prompts/identity.md`,
  `ma-skills-plugin/prompts/catalog-intro.md` and `catalog-cap.md`,
  `ma-memory-plugin/prompts/inject.{summary,latest,verbatim}.md`.
- 2026-11-27 `94f0edd`: **golden gate: block lists**
  (`tests/ste/golden-removals.ts`). `BLOCK_REMOVALS` lets a request golden
  lose a whole listed `<ma::sys::ROLE name="N">` block, and `BLOCK_TRIMS`
  lets a listed block change its words. Each entry needs a source. Text out
  of the listed blocks must stay byte-identical.
- 2026-11-27: **`ma-chrome-cdp-plugin`: media comes to the model as tool
  attachments** (`lib/media-extract.ts`). Known fields: `result.data` of
  `Page.captureScreenshot` (MIME type from `params.format`, png by
  default) and of `Page.printToPDF`, and `params.data` of each
  `Page.screencastFrame` event. Generic: any other string over 1024 chars
  that is plain base64 or a `data:<mime>;base64,` URI with a full png,
  jpeg, gif, webp or pdf header (`sniffHeader`: PNG needs `IHDR`, JPEG
  needs a real marker byte). The cap is 8 for each response, and the
  newest stay. Each taken string becomes a plain placeholder value, for
  example `attachment 1 (image/png, 40 B): sent as an image or a saved
  file` or `frame dropped (2.0 KB)`.
- 2026-11-27: **`ma-fetch-plugin`: an image URL comes as an attachment.**
  A png, jpeg, gif or webp body goes to core as a tool attachment, and
  Fetch writes no `.bin`. With `binary: true` the old base64 path stays. A
  PDF keeps the saved `.bin` path.
- 2026-11-27: **request goldens: the `cdp-screenshot` golden** (fixture
  `tests/request-golden/fixtures/cdpshot`) records the wire form of a
  ChromeCDP screenshot attachment.

- 2026-11-23: **`ma-paste-plugin`: a display handler for the `paste`
  kind** (`handlers/display.ts`, manifest `sideband[0].display`). A dump
  shows each paste ref as its chip label and, in full mode, the file text
  in a fenced block. The cap is `plugins.paste.display.maxBytes` (default
  65536). A cut text ends with `[... N more bytes]`. On a host with no
  `readHead`, the plugin also cuts the text of `read` to the cap, on a UTF-8
  boundary (`utf8Head`), because an older host can ignore `maxBytes`.
- 2026-11-23: **`ma-session-history-plugin`: the dump shows sideband refs.**
  User text goes through `sideband.display` in full mode. A display handler
  gives the label and the text, so the plugin knows no kind. The label and
  the text go through `neutralize`, because the dump goes to the model. The
  text cap is 8192 bytes. A block with a `sideband` mark (not `undefined`
  and not `null`) keeps its raw text, the same rule as the cli dump and the
  paste send hook. `lib/paste-refs.ts` is removed.

### Changed

- 2026-11-27 `94f0edd`: **BREAKING: plugin usage text moves out of the system
  prompt.** 13 plugins with tools no longer add a system prompt section:
  background, chrome-cdp, computer-use, diff-view, fetch, intercom, prompts,
  schedule, speak, sub-agents, tasks, web-search and agent-cloud. Their
  facts are in their own tool and param descriptions (500 chars or less
  each), or they are gone as a copy of a tool text. The system prompt is
  about 7,600 tokens smaller here (31,412 to 23,813 in the in-repo
  estimate), and the tool text about 700 tokens larger. A live A/B probe
  (12 scenarios, 4 of them safety, 5 runs each) gives 12 of 12 OK against
  the old main. The prompt cache misses one time after the update.
- 2026-11-27 `94f0edd`: **Shorter system text** for the plugins that keep a
  section. `ma-skills-plugin`: the catalog has one heading for each root
  and `- name: desc` rows clipped to 120 chars (19.4 KB to 9 KB on a host
  with 64 skills), no broken or shadowed rows (`Skill` with `list` shows
  them). `ma-memory-plugin`: `PROMPT.md` is gone, the save rules are in the
  `MemoryTool` params, the entries stay. `ma-ask-mode-plugin`: 4 short
  sentences that apply only while the mode is active (no claim that the
  model "can only read"), and `refusalHint` has the diff rule.
  `ma-env-info-plugin`: `plugin_dir`, `date_iso`, `term_cols`, `term_lines`
  and `model` are gone. `ma-agent-identity-plugin`, `ma-emit-output-plugin`
  and `ma-file-lock-plugin` (1 shell-write rule stays): STE rewrites.
- 2026-11-27 `94f0edd`: **Tool text facts.** `Task` says that most operations
  give the board (start, done and status give only the OK line).
  `ma-agent-cloud`: the "stub transport" text is gone (the transport uses
  graphql-ws), and its `PROMPT.md` is now `README.md`. `WebSearch`: a
  missing or wrong API key tells the user to set the key.
- 2026-11-27 `94f0edd`: **STE budget raise** (`tests/ste/tool-budget.ts`): a
  RAISES row with a reason for each tool that grew, because facts moved
  from the system prompt into the tool text. The pending dictionary debt
  shrinks from 743 to 607 words.
- 2026-11-27: **STE budget raise** (`tests/ste/tool-budget.ts`): ChromeCDP
  340 to 360 words, Fetch 396 to 417 words, and the tool block 6842 to
  6884 words, for the new attachment text.
- 2026-11-23: **`ma-session-history-plugin`: the XML dump removes each char
  that XML 1.0 does not allow** (`xmlSafe` in `escapeXml`): C0 controls
  other than TAB, LF and CR, U+FFFE, U+FFFF and a lone surrogate. This is
  the same as the cli dump, so the two XML texts stay equal. Before, these
  chars went into the XML as they were.

- 2026-11-20: **`ma-token-estimate-kit`: fitted token-estimate presets.** A
  new kit (not a plugin) with one `CharClassEstimatorParams` preset for each
  tokenizer family (`claude-5x`, `claude-legacy`, `openai-o200k`,
  `openai-cl100k`, `gemma`, `llama3`, `llama4`, `qwen`, `deepseek`,
  `mistral`, `glm`, `kimi`, `minimax`, `grok`, `meta-muse`, `generic`), a
  family map from a model id (`familyForModelId`, with aggregator prefixes,
  `org/name`, Hugging Face cache names and Ollama tags), and memoized
  estimators (`estimatorForFamily`, `estimatorForModelId`). The estimator is
  the core `makeCharClassEstimator`. Held-out MAPE goes from 13% to 35%
  (old fixed ratios) to 4% to 15% (see the kit `README.md`).
- 2026-11-20: **Calibration script** `scripts/token-estimate-calibrate.ts`.
  It fits the presets from a reference sample file and from local session
  and net-dbg logs (coordinate descent on 80% of the samples), and reports
  the held-out MAPE of the real core estimator. The input data stays outside
  the repo.
- 2026-11-20: **`MINIMAL_AGENT_TOKENIZER`** (`ma-llm-generic-endpoint-plugin`).
  It sets the tokenizer family of the generic endpoint model. An unknown
  name throws when the plugin reads the config, and the error lists the
  valid names. Absent: the family of the model id, then of the provider
  model id, then the codec estimator, else `generic`. New plugin
  `README.md` documents the config.
- 2026-11-20: **Estimator coverage test** (`tests/estimator-coverage.test.ts`).
  Each static model entry of the `ma-llm-*` plugins with
  `outputTokensShareContextWindow: true` must set `estimateTokens`. Without
  one, the core `max_tokens` clamp uses a UTF-8 byte upper bound (3 to 4
  times too high) and can clamp to the 1024 floor.

### Removed

- 2026-11-27 `94f0edd`: **Prompt fragments and files with no use.** The tasks
  `planning` fragment (`handlers/planning_fragment.ts`,
  `prompts/planning.md`, `prompts/results-compact.md`,
  `prompts/results-full.md`), the prompts `prompts-catalog` fragment, and
  the reflection-checkpoint `loop_safety` fragment with its 5 prompt files.
  Their facts are in the tool text, or in the checkpoint attachment.
- 2026-11-21: **BREAKING: remove the tool-output-conventions system-prompt part.**
  Removed: the tool-output-conventions system-prompt part, its slot, the
  `--system-tool-output-conventions` / `-file` / `--no-` flags, the env vars
  and the config keys. Breaking: old flags now fail as unknown flags; the
  system prompt bytes change (one prompt cache miss).
  The startup systemHash changes. The first resume of an old session shows
  the drift warning one time. After that, the hash does not depend on the
  blob-store setting.
  `ma-base-prompt-plugin` has no `prompts/tool-output-conventions.md` and
  declares only the `instructions` slot. `ma-sub-agents-plugin` has no
  `toolOutputConventions` system-prompt part (the inherit summary has no
  `-toolconv` code). The request goldens, the text-parity fixture, the
  template parity fixture, the STE lock and the sideband baseline lose the
  part. The raw-output footer and the output-preview annotation stay.

- 2026-11-20: **The core reflection references** (BREAKING). Core
  1268672 removed the loop-safety slot, the reflection texts and the
  `reflection_ack` notice kind. The plugins now follow: `ma-acp-plugin` has no
  `reflection_ack` notice title or text, `ma-sideband-plugin` has no
  `reflection-ack` and `reflection-checkpoint` level rows, and
  `ma-sub-agents-plugin` has no `loopSafety` system-prompt part (the inherit
  summary has no `-loop` code). The request goldens lose the
  `# Tool loop safety` section, and the `round-50-reflection-checkpoint`
  scenario and its golden are gone. The text-parity, template-parity and STE
  data lose the rows of the deleted prompt files. The STE golden-shape guard
  has a new allowlist for intended removals (`tests/ste/golden-removals.ts`:
  whole `#` sections and deleted goldens). It allowed this one section
  removal and this one deleted golden until main had the new goldens. Now
  both lists are empty again. The opt-in checkpoint is now in
  `ma-reflection-checkpoint-plugin`.

### Changed

- 2026-11-20: **`ma-title-plugin` uses `ctx.sideband` to strip internal
  tags.** `stripMaTags` and `hasMaTag` call the codec (`strip` with
  `lenient`, and `has`). The tag regexes are gone. With no codec (an old
  host), the handler makes no title and writes one debug line.
- 2026-11-20: **Each `ma-llm-*` plugin uses the kit estimators.** Core has
  no default ratio, so each provider sets the estimator of each model.
  - `ma-llm-anthropic-plugin`: `claude-5x` for Claude 4.7 and later (all
    5.x), `claude-legacy` for 4.6 and earlier; an unknown id gets
    `claude-5x` (`estimatorForAnthropicModel`).
  - `ma-llm-openai-plugin`: `openai-o200k` (gpt-4o, gpt-4.1, gpt-5+, o1,
    o3, o4, gpt-oss; also an unknown id) and `openai-cl100k` (plain gpt-4,
    gpt-3.5) (`estimatorForOpenAIModel`).
  - `ma-llm-grok-plugin`: `grok` (fit on grok-4.x sessions).
  - `ma-llm-meta-plugin`: `meta-muse` (fit on muse sessions).
  - Aggregators (`ma-llm-clinepass-plugin`, `ma-llm-cursor-plugin`,
    `ma-llm-huggingface-plugin`, `ma-llm-ollama-plugin`,
    `ma-llm-opencode-go-plugin`, `ma-llm-opencode-zen-plugin`,
    `ma-llm-openrouter-plugin`, `ma-llm-wafer-plugin`): the family of the
    upstream model id, with `generic` as the fallback for an id that the
    family map does not know. Ad-hoc models get the same rule.

- 2026-11-20: **The Intercom footer paints the session title faint**
  (`ma-intercom-plugin`). `renderFooter` wraps the title in the `dim` style
  (SGR 2, closed with SGR 22). The title is sanitized first, so it cannot
  close the faint style early or start a style of its own. The other
  segments keep their styles. The footer text and its width do not change.
- 2026-11-20: **A new title shows in the Intercom footer at once**
  (`ma-title-plugin`, `ma-intercom-plugin`). After `setTitle` wrote an AI
  title, the title plugin sends one `title.saved` event
  (`{sid, title, source: "ai"}`) on the plugin bus. It sends no event when it
  wrote no title, and an error in the emit does not change the result of the
  write. The `intercom_beat` slot now has `"refreshOn": ["title.saved"]`, so
  the host scheduler runs it again at once and the footer shows
  `⇆ intercom · N online · <title>` with no wait of up to 5 s. The 5 s timer
  stays: it shows the title of a resumed session, which has no event. There
  is no core or CLI change: the scheduler already supports `refreshOn`. A
  test in `tests/` checks that the event name and the `refreshOn` list stay
  equal.
- 2026-11-20: **Background jobs: a headless run waits for its jobs**
  (`ma-background-plugin`, `ma-sub-agents-plugin`). A headless run (`-p`,
  `stream-json`, a sub-agent worker) exited when its turn ended, and the
  runner then killed its jobs ("harness exited"). A new `turn.willStop`
  hook (`handlers/on_turn_will_stop.ts`, `lib/headless-wait.ts`, priority
  40, `timeoutMs` 25 min, permission `hooks:turn.willStop`) acts only when
  `ctx.run.interactive` is false and the mode is `one-shot`, `stream-json`
  or `subagent` (fallback with no `ctx.run`: payload `agentId` or
  `MINIMAL_AGENT_WRAP_UP_TOOLS`). It polls the reconcile pass each second
  (unref'd timers) until the session's jobs end, then halts with their
  digests, so the model gets one more round. It stops at once on the hook
  abort (the turn signal on a core that gives it), SIGTERM, SIGINT or SIGHUP
  (fan-out tagged listener, owner-count rule). The max wait
  `MINIMAL_AGENT_BG_HEADLESS_WAIT_MS` (default 20 min, max 24 min) is a
  total for each turn and session (reset on a new turn and on an allow with
  no running job); a worker also stops at its budget deadline minus 60 s.
  At the deadline one "continues to run" halt (singular and plural forms),
  then an allow when nothing changed. Opt out:
  `MINIMAL_AGENT_BG_HEADLESS_WAIT=0` or `MINIMAL_AGENT_DISABLE_BGJOBS=1`.
  BackgroundLogs now reconciles the job it reads (`runReconcile` gets an
  optional `onlyId`). In a headless run the BackgroundRun result says that
  the turn stays open (core `TUIContext.run`; an older core: workers only).
  The worker result protocol gets one sentence (prompt-bytes fixtures
  updated). PROMPT.md and the request goldens do not change.
- 2026-11-20: **Fetch: concurrency-safe calls without a named session**
  (`ma-fetch-plugin`, SPEC D6-D8). The manifest sets
  `trigger.tool.concurrencySafe: true`. The handler export
  `concurrencySafe(input)` gives true only when `session` is absent or
  `""` and the config sets no `defaults.session`. Calls with a named
  session stay serial. At most 4 one-shot processes run at the same
  time (env `MINIMAL_AGENT_FETCH_MAX_CONCURRENT`, an integer of 1 or
  more; an incorrect value gives 4). Other calls wait in arrival order.
  The reason: 10 calls at the same time had a measured peak RSS of
  3.7 GB, and nytimes.com alone used 2.3 GB. The time budget and the
  watchdog start after the call gets its slot. An abort while a call
  waits removes it from the queue. When the persistent worker is busy, a
  concurrency-safe call uses the one-shot path, so at most 5 processes
  render at the same time (the worker plus 4 one-shot processes). The
  plugin reads the env one time for each process. The tool `durationMs`
  includes the slot wait.
- 2026-11-19: **Intercom footer shows the session title** (`ma-intercom-plugin`).
  The footer line is now `⇆ intercom · 2 online · 1 busy · <title>`. The title
  is the saved title of this session (user, then AI, then derived). The beat
  slot reads it on each beat (every 5 s) with the new `sessions:read` method
  `title(sid)`, so a new or renamed title shows at the next beat. It also
  shows when no peer is online (`⇆ intercom · 0 online · <title>`). The title
  loses control characters and escape sequences before it is painted. It is
  never written to the presence record and never goes to a peer. A host with
  no `title` method gives the footer as before.
- 2026-11-20: **Sub-agents: soft budget tags, SIGTERM grace and salvage**
  (`ma-sub-agents-plugin`). A worker gets a `budget` sideband tag in a tool
  result at 75 % (`warn`) and 90 % (`final`) of its deadline, or near its
  `maxTurns` (env `MINIMAL_AGENT_SUBAGENT_BUDGET` and
  `MINIMAL_AGENT_SUBAGENT_STARTED_AT`). At the deadline or at `maxTurns`, the
  supervisor sends SIGTERM one time and gives a 60 s grace. The worker runs
  one wrap-up turn that can call only `SubAgentsReportResult` (env
  `MINIMAL_AGENT_WRAP_UP_TOOLS`), then the supervisor sends SIGKILL. A
  `maxTokens` trip gets no grace (SIGKILL at once). A worker that ends in the
  grace with no result is `failed` with the limit text, and its final message
  (max 8000 characters) is kept as `salvage` for `AgentResult`. The digest and
  the canceled linked task tell the lead about the salvage. `AgentStatus` and
  `ListAgents` show `stopping` in the grace. The probe reads the stream before
  the sentinel, so a sentinel written at the run end is not missed. The
  ma-hooks and ma-background READMEs now name the core file-lock listener as a
  fan-out listener.

- 2026-11-19: **Titles: same request layout as Claude Code**
  (`ma-title-plugin`). The system prompt keeps all the rules. The user
  message is the `<session>` block, then one language line. Default line:
  the main language of the text. New optional key `plugins.title.language`
  and env `MINIMAL_AGENT_TITLE_LANGUAGE` (env wins; letters, spaces and
  hyphens, 40 characters maximum; a bad value is ignored).

- 2026-11-19: **Titles: default ON in the interactive REPL** (`ma-title-plugin`,
  SPEC P1b). `DEFAULT_ON_MODES` is now `["repl"]`. With no env and no config,
  the plugin makes a title in the interactive REPL only. One-shot,
  stream-json and host stay off by default. A sub-agent is always off, also
  with an inherited `MINIMAL_AGENT_TITLE=1`. To stop it: `MINIMAL_AGENT_TITLE=0`
  or `"plugins": { "title": { "enabled": false } }`. `plugins.title.modes`
  replaces the default list.

- 2026-11-19: **Titles: the provider title profile only; Anthropic reads
  non-stream replies** (`ma-title-plugin`, `ma-llm-anthropic-plugin`). The
  title plugin uses only `host.models.utilityFor(<session provider>)`. A
  provider with no title profile gets no title request (`stopReason:
  "no-model"`). The `utility` and `haiku` tag steps, the session model step,
  `allowSessionModel` and `allowOtherProvider` are removed. The model
  override must be a model of the session provider. The effort comes from the
  profile; the new key `plugins.title.effort` replaces it. The output limit is
  256 tokens (it was 128). The Anthropic `recommendUtilityModel()` now gives
  `effort: "low"` and `stream: "off"`. The Anthropic adapter reads a
  non-stream JSON reply when the request has `stream: false` (new
  `response-message.ts`); before, it read only SSE.

- 2026-11-19: **New `ma-title-plugin`: a short AI title for each session**
  (`ma-title-plugin`, `ma-llm-anthropic-plugin`). On the first typed prompt
  (10 or more characters, not a `/` command, `source: "user"`), the plugin
  sends one request to the utility model of the session provider with a JSON
  schema, thinking off and effort low. It saves the title as a `kind:
  "title"` line in `index-meta.jsonl`; `ma sessions` shows it with `✦`.
  Default OFF: turn it on with `MINIMAL_AGENT_TITLE=1` or
  `plugins.title.modes`. Kill switch `MINIMAL_AGENT_TITLE=0`. Sub-agents make
  no title. It sends only the first prompt (max 2000 characters) to the
  session provider; a model of another provider needs
  `allowOtherProvider: true`. Max 2 requests for each session in each
  process; a price ceiling of $1 for each million input tokens. Cost on
  `claude-haiku-5-5`: about $0.0001 for each title. Each attempt sends one
  `title.attempt` event. The Anthropic plugin declares its utility model:
  new `recommendUtilityModel()` (`ANTHROPIC_UTILITY_MODEL_ORDER`:
  `claude-haiku-5-5`, then `claude-haiku-4-5-20251001`) and the tag
  `utility` on these two models. Details in `ma-title-plugin/README.md`.

- 2026-11-18: **The cache plugin reports every prompt-cache break as a fact,
  and frontends show breaks from that fact, not from the log severity**
  (`ma-cache-plugin`, `ma-acp-plugin`). Before, the cause chose the log
  level and each frontend dropped info, so a break that the plugin called
  expected was not shown: a 63 min idle turn rewrote 26,426 tokens with only
  an info log line and no token count. A replay of 42 recorded Anthropic
  sessions found 113 breaks (19.2M tokens rewritten); the TUI showed a
  warning for 36 of them, so 77 (13.8M tokens) were hidden.
  - Each break sends one `cache.didBreak` bus event and one `cache.break`
    notice diagnostic (for a host without bus access), with no once-per-code
    or milestone limit. The fields are in the `README.md`.
  - The prefix check runs before the TTL check, so an idle gap does not hide
    a client change: a changed prefix after an idle time is `prefix_changed`
    with `idle: true`, not `ttl_expired`.
  - New breaks with cause `unknown`: a warm turn followed by a request with
    no cache markers, and a warm turn followed by a turn that neither read
    nor wrote the cache. A small `messages_changed` write after the thinking
    removal is now a break event (not actionable), and still has no
    diagnostic.
  - `server_miss` is a warning (was info), with the request id. The warning
    comes at 1, 3, 10, 30, ... server misses in a row; the break event comes
    each time. `ttl_expired` stays info and now gives `written` and `lost`.
  - ACP: a client with `session.notices` gets a notice for each break
    (`warning` when actionable, else `info`). A client without notices gets
    the break as answer text only when an actionable run starts. The
    `cache.anomaly` codes that are also a break (`prefix_changed`,
    `server_miss`, `ttl_expired`) give no notice now, so one break is one
    notice.
  - Not decided yet: whether the client should remove the thinking of the
    previous latest assistant message. In the replay, the breaks after that
    removal are 90 of 113 and 62% of the tokens rewritten. They are
    `actionable`.

- 2026-11-18: **Request goldens: the prompt-cache anchor marker is on by
  default.** Core now sends the anchor marker unless a layer turns it off
  (`--no-cache-anchor`, `MINIMAL_AGENT_CACHE_ANCHOR=0`, or config
  `"cacheAnchor": false`). 11 request goldens change only by one added
  `cache_control` on the last block of the message before the latest
  assistant turn. The wire cap of 4 markers still drops that anchor when the
  system prompt has 3 markers. `cache-anchor-append-only.test.ts` now checks
  the default (anchor on) and `cacheAnchor: false` (one marker).
  `thinkingHistory` is unchanged and stays `strip` by default.

### Fixed

- 2026-12-08: **Fresh typed sub-agents had no WebSearch or Fetch**
  (`ma-sub-agents-plugin`). Since `ed00a769` (2026-11-27), the role tool
  lists had no web tools. The lead could not see the cut, because the
  record said `tools:all`. A scan found 29 hurt child sessions from
  2026-11-28 to 2026-12-08: `curl` or `urllib` workarounds, incomplete
  results, and new spawns. Now each role gets tool groups
  (`lib/library.ts`): read, edit, web and comms. `explorer`, `reviewer` and
  `worker` get the web tools. `log-miner` and `integrator` do not, because
  they read private data or run only the gate. The record shows
  `tools:role(N)`, and the spawn result and AgentStatus list the tools. A
  resume computes the list and the record again. Every sub-agent prompt
  (`prompts/result-protocol.tmpl.md`) has a new rule: when a necessary tool
  is missing, send a `blocker` and set `incomplete`. Do not use `curl` or a
  script in its place.
- **The Antigravity quota in the status bar did not refresh.** The host
  primes the quota cache one time, at boot, and `fetchSessionInfo` only read
  that cache. So the footer showed the boot snapshot for the full session,
  also after a window reset. `fetchSessionInfo` now starts a background
  re-prime when the cache is older than 60 s or a window reset time is past.
  It gives the old snapshot at once, and the next redraw shows the new data.
  The re-prime uses the credential of the boot prime, and it does not use the
  abort signal of the slot. A failing backend gets at most one probe in each
  60 s. `session-info.test.ts` has the regression test and line coverage of
  100% for `session-info.ts`.
- 2026-11-27 `98c8e0a`: **The per golden removals test failed on main after
  the prompt diet.** It pinned 798 removals against the merge base, a count
  that is true only on a branch. The count now comes from the list, and a
  new test fails on a listed block that is not in the merge base.
  `BLOCK_REMOVALS` and `BLOCK_TRIMS` are empty again.
- 2026-11-27 `6e5cf6f`: **tool_result images reach the model in every
  encoder that takes only text in a tool output.** 8 encoders call core
  `hoistToolResultMedia` (`@minimal-agent/core/plugin-api/llm/tool-result-media`)
  at the start of their message loop: OpenAI Chat (`ma-llm-openai-plugin`
  `chat/request-body.ts`), the Responses encoders of openai, grok, meta,
  opencode-go and opencode-zen (`responses/request-body.ts`), Ollama
  (`request-body.ts`) and Antigravity (`request-body.ts`). A marker such as
  `image 1 is attached after the tool results` stays in the tool output,
  and the image goes after all the tool outputs: `image_url` in a user
  message (Chat), `input_image` in a user item (Responses), `images[]` on a
  user message (Ollama), `inlineData` after every `functionResponse`
  (Antigravity). Anthropic, the opencode anthropic lib and cursor have no
  change. New tests: `request-body.tool-media.test.ts` in each plugin, and
  an E2E case in `antigravity.e2e.test.ts` (runs only with `E2E=1`).

- 2026-11-20: **Title fixes** (`ma-title-plugin`). (1) An injected prompt
  (`source: "inject"`, from core `PromptSource`) makes no title. Before, an
  intercom or background-job wake could become the title. (2) A fork gets
  the title of its parent session, with no model call. The plugin has the
  new capability `sessions:read` for this. (3) A `/name args` line gives the
  args as the title text, when the args have 10 characters or more.
  (4) No model (`no-model`, `over-ceiling`) does not use one of the 2
  attempts. The debug line and the `title.attempt` event come one time for
  each session. (5) Each attempt and retry sends the text of the first good
  prompt, not the text of a later prompt. The new fix tests are in
  `handlers/on_prompt_submitted.fixes.test.ts`.
- 2026-11-18: **A skills test no longer fails on a busy machine**
  (`ma-skills-plugin/lib/tool-registry.test.ts`, "timeout kills the script and
  its background child"). On macOS the first run of a new executable file
  takes about 220 ms, and the test gave the handler a 300 ms timeout, so the
  script could be killed before it wrote its pids. The test now runs the
  script once first (the next start takes about 15 ms) and uses 500 ms. Only
  the test changes.
- 2026-11-18: **A session id in a plugin comes from the handler context first**
  (`ma-tasks-plugin`, `ma-base-prompt-plugin`). The Task tool read the session
  id from `ctx.env.MINIMAL_AGENT_SESSION_ID` only; it now takes
  `ctx.agent.sessionId` first, so each web session keeps its own board. The
  MA-02 line no longer says that every session has a transcript file: a host
  may keep the session in memory, and `SessionInfo` gives the id. The request
  goldens and the core system-prompt byte fixtures change in that line only.
- 2026-11-18: **The gate now runs in a standalone clone.** Five test files
  imported core source from a checkout next to this repo
  (`../../minimal-agent-core/src/...`). That path exists only in the umbrella
  monorepo. In a standalone clone the typecheck failed, and with a core
  checkout placed next to the clone, the process had two copies of core and
  core refused to load the second one. The tests now import through the
  installed package directory (`../node_modules/@minimal-agent/core/src/...`),
  which is the one core this repo installs in both layouts. Three type imports
  that have a public subpath use it
  (`@minimal-agent/core/plugin-api/types/synthetic-text`). New guard
  `scripts/no-sibling-core-imports.test.ts` rejects the old form. No plugin
  code changes, only tests.
- 2026-11-18: **The STE audit finds core in a standalone clone.** The audit
  (`bun run ste:gate` and `tests/ste/`) read the core text files only from a
  checkout next to this repo, and stopped when it was missing. It now uses
  that checkout when it is there, else the installed `@minimal-agent/core`.
  In the umbrella monorepo the two are the same directory.

- 2026-11-18: **SessionInfo and SessionHistory read the calling session, not
  the process** (`ma-session-info-plugin`, `ma-session-history-plugin`). In
  the web host (many sessions in one process) SessionInfo showed
  "Session: unknown" and the boot default model, and SessionHistory's default
  `last` opened the newest file on disk, an other session. SessionInfo now
  reads the session id, version, model, effort and fast flag from the handler
  context (`ctx.agent`, then `ctx.env`), and only then from `process.env`.
  SessionHistory's `last` is the calling session (`ctx.agent.sessionId`); a
  session with no saved transcript gets a clear error, not an other session.
  The old behavior is `sid: "newest"`. The request goldens change only in the
  SessionHistory `sid` description. Core gives each web session its own
  identity through the new session plugin scope.

### Added

- 2026-11-20: **New opt-in plugin `ma-reflection-checkpoint-plugin`**
  (id `reflection-checkpoint`, off by default). The reflection checkpoint
  and the loop-safety text were in core. Now this plugin has them. After
  each `interval` tool rounds of a run (default 50), the `tool.didBatch`
  listener waits `cooldownMs` (default 60000) through `ctx.countdown` (Esc
  stops the wait, an abort ends it with no text). Then it returns
  `<ma::agent::reflection-checkpoint round="N" cooldown-applied-seconds="S" />`
  and the reflection prompt as `additionalContext`. An `afterInstructions`
  prompt fragment adds the "Tool loop safety" section with the configured
  values. The model writes
  `<ma::emit::reflection-ack silence-for="K" reason="..." />` to skip the
  next K checkpoints. The scanner removes the tag, and the user sees one dim
  line with K and the reason. The silence count is in the plugin, one for
  each session. Config: `plugins["reflection-checkpoint"].interval` and
  `.cooldownMs`, or `MINIMAL_AGENT_REFLECTION_INTERVAL` and
  `MINIMAL_AGENT_REFLECTION_COOLDOWN_MS`. `interval` 0 turns it off. Unit
  tests and a test through the real `PluginLoader` and `PluginStream`.
- 2026-11-19: **The sub-agent plugin stamps the worker role and the worker
  sid in the worker env** (`ma-sub-agents-plugin`, `lib/spawn-plan.ts`).
  `MINIMAL_AGENT_SUBAGENT_ROLE` is now always set: the agent type (for
  example `worker` or `explorer`), or `""` for an inline task, so a depth-2
  worker does not keep the role of its parent worker. New
  `MINIMAL_AGENT_SUBAGENT_SID` is the child session id (the same value as
  `--session-id`); core gives the sub-agent lineage only to the session with
  this sid. Both are set after `extraEnv`, so a caller cannot change them.
  Core writes them to the session index (`role`), and the CLI `sessions`
  view shows the role under the lead.

- 2026-11-18: **The cache plugin tells a likely server-side cache miss
  apart from a client-side prompt change** (`ma-cache-plugin`). The wire
  watcher keeps a small prefix fingerprint for each request: a hash of
  `tools`, a hash of `system`, a hash of the other request options (with
  the sorted `anthropic-beta` header, without `max_tokens`, `stream`,
  `metadata` and `diagnostics`), one hash for each message (without
  `cache_control` and without assistant thinking blocks), the index of the
  last marked message, the indexes of the messages that had thinking, and
  the response `request-id` when the host gives it. A read of 0 inside the
  TTL with an unchanged prefix is the new code `server_miss` at info level
  ("likely a server-side miss: the prefix up to the previous marker is
  unchanged and the previous request read its cache"), but only when no
  thinking was removed or the previous request read at least 90% of its
  prompt. It does not start a `prefix_changed` streak. Else it is
  `prefix_changed` ("thinking removal + cache lookback: no reachable cache
  entry"). A partial read after the expected thinking removal is silent only
  when the turn wrote at most 10% of its prompt; a larger write is
  `prefix_changed` ("thinking removal; the read stays on an older entry").
  A real `prefix_changed` names the changed part: the tools, the system
  prompt, the request options, the first changed message, or a thinking
  removal from an older message. The server's `cache_missed_input_tokens`
  is now the "server-reported miss size", not "tokens missed": it is not the
  loss, the tokens written are. Replay of session cc84c125 requests
  080-095: request 087 (read 0, 213,492 written) was a false
  `prefix_changed` warning and is now `server_miss` with its request id;
  the other 15 requests give no diagnostic. Replay of session ffcf4115
  R1-R26: `prefix_changed` warnings at R3, R5, R8, R10 and R17 (streak 1,
  3, 1, 3, 10), R16-R26 attributed to the thinking removal + cache
  lookback; R2 (no thinking removed) is `server_miss`.
- 2026-11-18: **The cache plugin names the cause of a cache miss and no
  longer says "evicted" or "prefix likely changed" by guess** (`353ed8f`,
  `ma-cache-plugin`). The detector takes one `CacheFacts` record for each
  request, built from the wire bytes: the marker count, the longest marker
  `ttl` (no `ttl` is 5 minutes), the prefix size, the start and end times, the
  usage counts, and the server's own reason
  (`message.diagnostics.cache_miss_reason`, sent with the
  `cache-diagnosis-2026-04-07` beta). Codes: `markers_ignored_cold` and
  `below_min_block_size` as before; `ttl_expired` at info level (a read of 0
  after a gap above the TTL, so an idle time is not a warning);
  `prefix_changed` at warning level (a read of 0 inside the TTL, or a server
  miss larger than the read), with the server's reason in the text. The
  codes `no_read_after_write` and `cache_evicted` are removed: the first said
  "prefix changed" for a 485 s expiry, and the second said "evicted" for a
  0.8 s miss. A run of misses warns again at 3, 10, 30, 100, ... misses with
  the tokens written since the first, where before one warning per code hid
  an 11-request run (about 2.1M tokens written). The turn number keeps
  counting (it stopped at 4). Replay of 79 recorded session folders: every
  warning was a real miss inside the TTL with a server reason. Not changed:
  the reset on `target.didSwitch` (only the CLI sends it), so the web host
  can still show one false `prefix_changed` after a credential or effort
  switch. A later host event with the same facts can replace the wire
  watcher: `research/team/walter/2026-11-18-cache-anomaly-per-provider.md`.
- 2026-11-18: **`ma-acp-plugin` sends no notice for a diagnostic below warning
  severity** (`353ed8f`, `diag-notices.ts`), so the cache plugin's info
  `ttl_expired` stays out of the editor. The notice titles follow the new
  cache codes (`prefix_changed`: "Prompt cache not read").
- 2026-11-18: **Anthropic models declare whether they keep the thinking of
  earlier turns, and the opencode go/zen Anthropic builders apply the cap of 4
  `cache_control` markers** (`5ef298f`, Matthew). Part of the prompt-cache fix
  in core (`00b1ac1`), behind flags that are OFF by default, so requests are
  unchanged.
- 2026-11-18: **A replay harness and six scrubbed worker fixtures for the
  sub-agent lane view** (`0d6d56c`, `ma-sub-agents-plugin/lib/lane`, Frank).
  Test code only. The fixture scrub test matches the user name only as a path
  segment or before an `@` (`5061470`), because on a CI runner the user is
  `runner`, an ordinary word in four fixtures.

- 2026-11-18: **`ma-acp-plugin` sends the structured data of a tool result as
  `rawOutput`.** The last `tool_call_update` of a call now carries
  `rawOutput` when the tool outcome has `data` (core `tool_result` wire event,
  M3). It does so also for a failed call. A tool result with no `data` gives
  the same update as before. The plugin sets no size cap on `rawOutput`: core
  caps the stored data at 16000 bytes.

- 2026-11-18: **`ma-llm-cursor-plugin` reads the stored outcome of a tool
  result for the wire text, only where the bytes stay equal.**
  `toolResultToWireText` takes the body and the plain-text annotations
  (`[truncated: ...]`, `[note: ...]`) from the stored `outcome` (core
  `viewPersistedOutcome`), then runs the same strip regex as before. It uses
  this path only when the result is provably the same as the old path: the
  outcome fits, the only text block is the first one, the spans cover the
  text to its end, the body and the plain-text annotations hold no harness
  opener or closer (`<ma::agent::`, `</ma::agent::`, any letter case), and
  every tag annotation is removed completely by the strip step with no white
  space left. In every other case (no or bad outcome, a plugin annotation, a
  harness tag in the body, an edited text, a tasks board in the body) the old
  path runs. The text sent to Cursor is byte-equal to the old path: an
  in-repo differential test (a frozen copy of the old function, the
  adversarial inputs of the review, a 300-case grammar fuzz, and 5 MB and 1 MB
  bodies) and a reviewer fuzz of 300000 cases found no difference.

### Fixed

- 2026-11-18: **`ma-chrome-cdp-plugin` answers 503, not 400, when Chrome quits
  during a request, and the fetch watchdog test no longer uses a fake process
  id that could signal a real process group** (Frank).
- 2026-11-18: **OpenAI tools are sent as strict, with nullable optional
  properties** (`8de6c35`, Donald). The nulls of unused optional fields are
  dropped before the tool runs, so the model no longer invents `""`, `offset`
  or `timeout` values. `Task` `id`, `parent`, `after` and `order` accept a
  string or an integer. 53 request goldens change only in those four Task keys.

- 2026-11-18: **A target switch is visible to the model and in the
  footer.** Reported by the owner: after `/provider` to an other credential,
  the model answered "nothing changed", and the footer showed an old effort.
  - `ma-session-info-plugin`: the model now gets one line at its next turn
    (`turn.willStart` context) that names each value that a switch changed
    (`/provider`, `/credential-name`, `/model`, `/effort`; event
    `target.didSwitch`). Several switches before one turn give one line,
    from the first to the last target; a switch there and back gives none.
    The line has names only (credential name, provider id, model id,
    effort), no secret.
  - `SessionInfo` shows the credential of the live target on a
    `Credential:` line, and takes the effort from the live target
    (`ctx.queryTarget`) instead of the env copy.
  - `ma-quota-status-plugin`: the footer reads the effort at each draw (it
    read it once at load, so it kept the boot effort), and it draws again on
    `target.didSwitch` (it waited for the next model response).

- 2026-11-15: **`ma-llm-openai-plugin` removes citation markers from the
  answer text.** OpenAI models write a marker made of the private-use
  characters U+E200, U+E202 and U+E201 around `cite` and references like
  `turn0search0`. With a custom search tool nothing resolves it, so the user
  saw unprintable glyphs and `citeturn0search0`. The Responses path of the
  adapter now runs `stripCitationMarkers` on the canonical events. It drops
  only a well-formed marker, also when the marker is split across deltas, and
  it leaves thinking and tool input unchanged. The strip runs after the
  network client, so the net-dbg capture keeps the raw bytes.

- 2026-11-01 `c19b4ad`: **Responses usage counts cached tokens once.** Core
  now treats canonical `inputTokens` as uncached input only. The Responses
  `input_tokens` field includes `input_tokens_details.cached_tokens`. So the
  five Responses adapters (openai, grok, meta, opencode-go, opencode-zen)
  counted cached tokens twice, in `used` and in cost. They now subtract them.
  Each adapter has a golden usage test.

- 2026-11-01 `79013c1`: **`ma-acp-plugin` sends no `config_option_update`
  for a client config change.** `session/set_config_option` answers with the
  complete option list, with the new value selected. The ACP spec keeps
  `config_option_update` for changes the agent makes itself (for example
  `model_adopted`). This removes the push that `2673aab` added.

- 2026-11-01 `2673aab`: **`ma-acp-plugin` accepts a symlinked cwd on
  `session/new`.** The check compared paths as plain strings. On macOS,
  `/var/folders/...` is a symlink to `/private/var/...`, so `session/new` gave
  `-32602`. The check now compares real paths.

- 2026-11-01: **`ma-llm-anthropic-plugin` keeps thinking blocks after a model
  switch, with no ask.** The adapter had a preflight check that asked the user
  and offered "strip" as the default. The API docs say to send thinking blocks
  back unchanged, also after a model switch. Remove the check
  (`thinking-preflight.ts`, its exports and its tests). The adapter now has no
  `preflight()` and no `applyResolution()`. Re-pin core to `4a7717b`. Core now
  scopes the preflight model lookup to the session provider.

- 2026-10-31: **Biome pinned to `2.5.15` in the catalog.** `bun.lock` is
  gitignored here, so the old `^2.5.15` range let every fresh install take the
  newest Biome. Biome 2.6.4 formats Markdown code blocks and failed
  `format:check` on 20 plugin `.md` files that 2.5.15 accepts. Core's lockfile
  already pins 2.5.15. Bump the pin on purpose, together with a reformat.

### Added

- 2026-11-17: **`ma-acp-plugin` tells the client about a retry or quota
  wait, and names what a target switch changed.**
  - A wait. The encoder sent nothing for the `status` phases `retrying` and
    `waiting_for_quota`, so an ACP client showed nothing while the session
    waited, also for hours. Now a wait of 10 seconds or more gives one
    notice (or its text fallback): the cause code, the time to the next try
    as a duration, the reset time when core has it, the number of the next
    try, and "To continue now, change the provider or the model." A shorter wait gives
    nothing. A retry wait of one minute or more is a `warning`. After the
    first retry notice of a prompt, only a wait of one minute or more gives
    one more. All rules and text are in the new `wait-notice.ts`; the
    encoder calls one function. No new ACP method and no `_meta` key.
  - A switch. The notice of a target switch now names each changed value in
    the order credential, provider, model, effort, for example `[target]
    Changed credential to "second" (was "full")`. The title is "Credential
    changed", "Provider changed", "Model changed", "Effort changed", or
    "Target changed" for two or more. Before, a credential-only switch said
    `Adopted model "m" (was "m")`. This needs the `fromTarget` and
    `toTarget` fields of core; with an older core, and for an automatic
    model adoption, the text is the same as before.
  - The words of the wait notice are not the words of the TUI status row
    for the same wait ("Retrying after ... — sleeping Ns"). The STE gate of
    this repository reads each `description:` literal and does not accept
    "waiting", "reset", "attempt" or "retrying" there. The notice has the
    same facts: the cause code, the wait, and the number of the next try.
  - A 429 with `Retry-After` is the phase `retrying`, not
    `waiting_for_quota` (core `sdk/run-recovery.ts`). So the two phases get
    the same treatment, and the wait time decides the severity of a retry.
  - Not tested: a real client during a real wait of hours (the tests use a
    mock endpoint with `Retry-After: 3600` and end the wait with a switch
    after less than a second); a switch of the `provider` or `effort`
    option during a wait in the real-process test (only `model`); an older
    plugin with the newer core (by reading: it ignores the two new fields).
    There is no update when a wait ends with no switch: the next update of
    the prompt follows it.

- 2026-11-17: **`ma-sub-agents-plugin`: a RUNNING worker follows a target
  switch of its lead, in place.** When the lead switches its credential,
  provider, model or effort, the plugin (event `target.didSwitch`) appends
  one signed line to `<sessionsDir>/<childSid>.control.jsonl` for each
  running worker. The worker's CLI reads it and switches its own core, so
  it keeps its process, its history and its work, and a worker in a quota
  wait continues at once. A worker that the user put on a different
  credential or provider does not follow.
  - Each worker gets its own key at spawn (HMAC of a lead secret that is
    in memory only). A line needs a correct mac, the lead's session id and
    a newer sequence number. It has no token, key or endpoint.
  - Any tool can put a file at the control path first. The lead's open
    does not block and does not follow a symlink, and it writes only to a
    regular file of this user, which gets mode 0600 (also a file that was
    there with a wider mode). A FIFO, a symlink or a directory at the path
    counts as a failed write for that worker; the other workers get their
    line.
  - After a lead restart, the workers of the earlier lead process cannot
    be reached. The plugin says how many keep their old target.
  - Limit: this stops a one-step "append a line to this file" instruction.
    It does not stop a process that already runs commands as the same user.

- 2026-11-17: **A target switch during the session.** Follows core
  `feat/target-switch-anytime`.
  - `ma-sub-agents-plugin`: a new worker gets the lead's live credential,
    provider and effort (`ctx.queryTarget`). Before, it got the values of
    the lead's boot, so after a switch it had the new model with the old
    credential. A host with no `queryTarget` keeps the env and argv sources.
  - `ma-acp-plugin`: `session/set_config_option` during a retry or quota
    wait now takes effect at once. The same prompt continues on the new
    target, with no cancel (e2e test k2).
  - `ma-llm-anthropic-plugin`: the thinking-switch test has the new rule.
    No thinking block of the old target goes to the new one.
  - `ma-session-history-plugin`: a summary line for the `target_switch`
    record.

- 2026-11-02 `b592d92`: **`ma-llm-anthropic-plugin` reads plan, seat, and
  usage for a stored credential.** New `account-plan.ts` gives the provider a
  `fetchAccountPlan` hook. It reads `GET /api/oauth/profile`,
  `/api/oauth/claude_cli/roles`, and `/api/oauth/usage`. It makes no
  inference call, so it spends no model quota. An API key resolves `null`.
  The roles and usage calls are optional. A failed profile call rejects.
  `rate_limit_tier` tells seats apart: `default_raven` is a Team member with
  no seat, `default_claude_max_<n>x` is a seat or a personal Max plan. An
  unknown tier shows raw and leaves `hasPlan` unset. The contract types are
  mirrored locally until the core pin has the hook.

- 2026-11-01 `098dec4`: **Live model catalogs refreshed for five
  providers.** Each new id has pricing and capabilities.
  - Anthropic: `claude-sonnet-5-5` and `claude-haiku-5-5`, each with a
    `[1m]` alias. Haiku 5.5 joins the 1M context families in
    `list-models.ts`.
  - OpenAI: `gpt-6.1-terra` (Responses) and `gpt-6.1-terra-chat`.
  - Cursor: static catalog goes from 375 to 443 rows (68 new ids), from the
    2026-11-01 AvailableModels probe.
  - OpenCode Zen: adds `gemini-4-argon`, `muse-wonder-1.0`,
    `deepseek-v4.1-flash-free`, `glm-5.3-flash-free`, `beam-free`,
    `flint-40b-free`, and `nemotron-3.5-super-vl-free`. `LIVE_MODEL_IDS` goes
    from 82 to 78.
  - OpenCode Go: adds `beam-free`, `gemini-4-argon`,
    `iceman-contributor-free`, `kimi-k3.1-pro`, `minimax-m3.1-flash`, and
    `step-5-preview` (Chat).

- 2026-11-01 `2673aab`: **`ma-acp-plugin` `--approval-timeout-ms`.** A
  host-mode argument (`--approval-timeout-ms <n>` or `=<n>`) sets the
  approval gate deadline. The default stays 10 minutes. A value that is not
  a positive integer is a startup error: a stderr message, no stdout, exit
  code 2. See [`ma-acp-plugin/README.md`](ma-acp-plugin/README.md).

- 2026-11-01 `8b353f8`: **`bun run pin:core` and a core pin guard.**
  `scripts/pin-core.ts` sets one core SHA in every `package.json` dependency
  field, shows `old -> new` per file, and runs `bun install`. With no SHA it
  uses core `main`. `scripts/core-pin.test.ts` (part of `bun run check`)
  fails when a `package.json` or `bun.lock` core ref differs from the root
  pin or is not a full 40-char SHA. See [`AGENTS.md`](AGENTS.md).

- 2026-10-31: **`ma-acp-plugin` session/update encoder.** New modules
  `encoder.ts`, `stop-reason.ts`, `notices.ts`, `config-options.ts`, wired
  into `host-mode.ts`. ACP stop-reason refinement on top of core's
  `deriveStopCause` (pause_turn, context_window_exceeded, completed-turn
  error; never `max_turn_requests`). Core notices map `warn` to `warning`
  and go out as `notice` only when the client advertised `session.notices`,
  else as an `agent_message_chunk`. `usage_update` sends `used` (last turn's
  input + cache tokens, a proxy) and `size` (the model's context window).
  `configOptions` for model (same provider) and effort (left out when the
  model has none), `session/set_config_option`, and a
  `config_option_update` push on every `model_adopted` notice. Tool updates
  carry an ACP `kind`, `status`, and file `locations`.

- 2026-10-14: **OpenCode Go and Zen catalogs refreshed (live `/v1/models`
  2026-10-11).** Go adds `claude-haiku-5-5` (Messages), `gpt-6-luna` and
  `grok-4.7` (Responses), and `longcat-2.5-preview-free`, `mimo-v2.6-flash`,
  `mimo-v2.6-pro`, `space-bunny`, `step-5-preview-free` (Chat). Zen
  `LIVE_MODEL_IDS` goes from 64 to 82. Pricing comes from docs/go first, then
  models.dev. Coverage in each package's `opencode.test.ts`.

### Removed

- 2026-11-20: **The unused Haiku 5.5 long-prompt pricing gate is gone**
  (`ma-llm-anthropic-plugin`). No code called `haiku55PromptTokens`, its
  helpers, `ANTHROPIC_HAIKU_55_LONG_PROMPT` or
  `HAIKU_55_LONG_PROMPT_THRESHOLD`: Haiku 5.5 has no `pricingForRequest`, and
  core does not call `pricingForRequest`. Their tests in `pricing.test.ts` are
  also gone. The base Haiku 5.5 rate does not change.

- 2026-11-01 `098dec4`: **More OpenCode ids gone from the live catalogs.**
  Zen drops `gemini-3.1-pro`, `gemini-3-flash`, `deepseek-v4-flash`,
  `jev-1.13`, `jev-1.13-free`, `step-5-preview-free`, `space-bunny-free`,
  `longcat-2.5-preview-free`, `ling-3.1-flash-free`,
  `muse-spark-1.3-contributor-free`, and `muse-spark-1.2-contributor-free`.
  Go drops `deepseek-flash`, `deepseek-v4-flash`,
  `deepseek-v4-flash-vision-exp`, `glm-5.1`, `kimi-k2.6`,
  `longcat-2.5-preview-free`, `omen-alpha`, `mimo-v2.5`, `mimo-v2.5-pro`,
  `space-bunny`, `step-5-preview-free`, `grok-4.6`, `minimax-m2.7`,
  `minimax-m2.5`, `qwen3.7-max`, and `qwen3.6-plus`. Their `CAPS_*` and
  `PRICING_*` exports are gone too. A saved config or `--model` that names
  one of these no longer resolves under that provider.

- 2026-11-01 `4734d3a`: **Vendored terminal helpers and tool chrome keys.**
  `ma-config-plugin` and `ma-usage-plugin` drop their `lib/term-width.ts`
  copies, and `ma-config-plugin` drops `lib/ansi.ts`. Tool manifests drop
  `icon`, `color`, and `headerKey`. The CLI presentation map holds them now.

- 2026-10-14: **OpenCode ids gone from the live catalogs.** Go drops `glm-5`,
  `kimi-k2.5`, `grok-4.5`, `hy3-preview`, `mimo-v2-pro`, `mimo-v2-omni`, and
  `qwen3.5-plus`. Zen drops `claude-sonnet-4`, `x-preview-f-free`,
  `deepseek-v4-flash-free`, `mimo-v2.5-free`, `hy3-free`,
  `nemotron-3-ultra-free`, and `laguna-s-2.1-free`. A saved config or
  `--model` that names one of these no longer resolves under that provider.

### Changed

- 2026-11-01 `4734d3a`: **Terminal styles move to `ui/setup.ts` modules
  (S41).** Headless plugin code reads display styles from plain style slots
  (`lib/style.ts` or `lib/style-slots.ts`). Each slot is plain text until the
  CLI runs the plugin's `ui/setup.ts` (manifest `ui.setup`), which installs
  the CLI terminal kit. Strip sites use the core `stripAnsi`.
  `ma-quota-status-plugin` code moves to `ui/`. New headless-bytes golden
  tests pin the model bytes of `ma-skills-plugin` and `ma-fetch-plugin`.

- 2026-11-01 `7dec392`: **Every manifest splits into `headless` and `ui`
  blocks (S31).** Core loads only the `headless` block. The CLI loads the
  `ui` block. Tools (was `tuis`) and every other contribution move into
  `headless`. `liveAreaSlots` move into `ui.liveAreaSlots`.

- 2026-11-01 `2728cb3`: **Core pinned to `438b211` in every package.** The
  pin moved through `f008ae8`, `e52ddb1`, `95fc2b3`, `9df9fde`, `9464aa1`, and
  `b94f184` in this range. Core no longer holds the Anthropic plan OAuth
  client (decision 39). `ma-llm-anthropic-plugin` now owns it and claims the
  same store key, so a stored login still works.

- 2026-10-14: **Model-facing plugin prose follows the writing-style rules.**
  PROMPT.md files, manifest descriptions, tool result and error strings in
  about 30 plugins, the identity fragment, env-info `gather.sh`, and
  `result-protocol.tmpl.md` drop semicolons, em dashes, unicode arrows,
  ellipses, warning glyphs, and filler words. Stream translators now format
  error `cause` as `X: msg` (it was `X — msg`). No other behavior change.
  `scripts/prompt-audit.test.ts` masks code and URLs, reads only manifest
  `description` values, and enforces no semicolons, no emoji, no sycophancy
  or signposting, and no `---` before a heading. Work by Edward (`dc78a09d`).

- 2026-10-04: **`ma-llm-meta-plugin` is Responses-primary for Muse Spark.** Bare
  ids (`muse-spark-1.3` default, `1.2`, `1.1`, contributors) use
  `openai-responses` with Chat companions (`*-chat`). Defaults: `store:false`,
  `include:["reasoning.encrypted_content"]`, drop `previous_response_id` unless
  store is true. `prompt_cache_key` from vendor / `metadata.sessionId`, then
  `ctx.sessionId` fallback (OpenAI parity). Catalog refreshed for live
  `muse-spark-1.3` (+ contributor). Effort: Standard 1.3 includes `max`;
  Contributor omits it. Offline: `bun test` in the package 26 pass. Live:
  encrypted Responses + key on wire with Muse Code OAuth. See
  [`ma-llm-meta-plugin/README.md`](ma-llm-meta-plugin/README.md) and
  [`ma-llm-meta-plugin/docs/prompt-cache.md`](ma-llm-meta-plugin/docs/prompt-cache.md).

- 2026-10-04: **`ma-diagnostics-plugin` checks PHP syntax and Laravel Pint style
  after Edit/Write.** Detects PATH `php` for `php -l` (type gate) and
  `vendor/bin/pint` or PATH `pint` for check-only
  `pint --test --format=json -v -- <file>` (format gate). Activates on
  Composer/Laravel roots (`composer.json` / `artisan`, plus `pint.json` or a
  `laravel/pint` dep for Pint). No PHP/Pint version pins: the project binary
  wins. Exit 1 from Pint is treated as findings, not a runner failure. See
  [`ma-diagnostics-plugin/docs/php-linting.md`](ma-diagnostics-plugin/docs/php-linting.md).

- 2026-09-29: **OpenAI provider: GPT-6.1 Sol, GPT-6 Sol, GPT-6 Luna, Ultrafast, and
  the older models the API still serves.** Work by Fernando (`57a0596e`).
  - New models (Responses plus `-chat` where the API allows it): `gpt-6.1-sol`
    ($2/$10), `gpt-6-sol` ($2/$10), `gpt-6-luna` ($0.10/$0.50). Data comes from the
    model cards and live probes with an API key.
  - Live effort ladders: `gpt-6.1-sol` low to max (no `none`). `gpt-6-sol` and
    `gpt-6-luna` none to max. Chat Completions: `gpt-6.1-sol` rejects function
    tools at every effort. `gpt-6-sol` and `gpt-6-luna` take tools only with
    effort `none`. The `-chat` caps flag tools off to match.
  - `service_tier: "ultrafast"` is sent only for `gpt-6-astra` on Responses. The API
    returns 400 for it on every other model. Chat drops it. `speed:"fast"` still
    maps to `priority`.
  - `ultra` effort stays in the Codex-listed ladders (`gpt-6.1-sol`, `gpt-6-astra`,
    `gpt-6-sol`, `gpt-5.6-sol`, `gpt-5.6-terra`). Both the API and the Codex wire
    rejected it on the test account (2026-09-29). It may be gated to higher plans.
  - Ids the API lists but that return 404 (removed 2026-07-23 and 2026-08-10) are
    not registered. The list is in `models.ts`.
  - Sub-agent scout pick is unchanged: `gpt-6-luna-chat` has no `fast` tag because
    its tools work only with effort `none`.

### Changed

- 2026-10-04: **`ma-skills-plugin` caps only the Level-1 prompt catalog.**
  `plugins["ma-skills"].maxSkills` (default 64) still bounds the system-prompt
  table. `Skill list` / `info` / `read` scan every valid pack. Overflow emits one
  `ctx.log.warn("skill-catalog", ...)` and a short fragment note. Broken SKILL.md
  files still warn via `skill-load`.

- 2026-10-04: **`ma-skills-plugin` warns through the host logger when a SKILL.md
  fails to load.** Boot discovery still skips the broken pack. It now calls
  `ctx.log.warn("skill-load", ...)` once per failure (name + first parse error +
  structured `dir`/`scope`/`reason`). Core owns the TUI last-warn slot. The
  plugin does not write stderr or extra ANSI for this. The catalog fragment and
  `Skill list` still list broken skills for the model.

- 2026-09-28: **Cursor models now see only minimal-agent tools.** Work by Eric
  (`b60c1ceb`), reviewed by Margaret (`d7828f6e`).
  - What changed: with MA tools on, the plugin sends
    `x-cursor-agent-allowed-tools: mcp_tool_call,get_mcp_tools_tool_call` and no
    exclude header (`eb1c76f`).
  - Why: the exclude header blocked native calls, but the server still described
    every native Cursor tool to the model, so the model listed Shell, StrReplace,
    TodoWrite and others. With the allowlist, the model lists only
    GetDynamicTools, CallDynamicTool and minimal-agent tools.
  - `get_mcp_tools_tool_call` (GetDynamicTools) is required. Without it the server
    rejects the Run with "Required tool GET_MCP_TOOLS not found in allTools".
  - Self-heal (`eb1c76f`, `3faf97a`):
    - When the server demands another tool before any output reached the host,
      the plugin learns the tool, retries the Run once with it allowed, and keeps
      it allowed for later Runs in the same process.
    - A second error, or a tool name that is not in the catalog, is shown as an
      error.
    - A leading `message_start` does not block the retry.
  - Kill switch: `MA_CURSOR_TOOL_FILTER=exclude` restores the old exclude list.
    Runs with tools off (toolChoice none) still send the exclude list.
  - Evidence:
    - Live A/B of 5 header variants:
      - The exclude list alone left the model listing 6 base and 13 "cursor"
        native names.
      - The allowlist with only `mcp_tool_call` made the server reject the Run
        (twice, with and without the exclude list).
      - The allowlist with `get_mcp_tools_tool_call` worked in 3 of 3 runs.
    - Live matrix on cursor-auto, Claude Opus 5.5, GPT 5.6 Sol, Grok 4.7 and
      Composer 2.5, in agent, ask and plan modes, with the full 42-tool MA set.
      0 "Required tool" errors, 0 unsupported execs.
    - A real TUI session with the full tool set.
  - This corrects the earlier 2026-09-28 entry "Cursor provider no longer gets
    stuck after one or two prompts". Its snake_case exclude fix (`c6c7823`)
    blocked native calls, but it did not hide native tools from the model's
    listing. The allowlist does.

- 2026-09-28: **Cursor model catalog refreshed to CLI 2026.09.28.** Work by Debra
  (`13a44806`) and Adrian (`8820999b`), reviewed by Margaret (`d7828f6e`).
  - Registry: 298 to 375 static rows, 471 registered ids. All 246 ids that the
    Cursor CLI lists now resolve (42 did not before).
  - When the server sends only one variant of a model, the plugin synthesizes the
    effort and fast SKUs. Probed live with HTTP 200: grok-4.7-low,
    gemini-3.8-flash-low, claude-sonnet-5-5-low, muse-spark-1.3-minimal.
  - Hidden and long-context models are requested and registered. They are left
    out of the live model list but are still selectable with `--model`.
  - `cursor-kimi` and `cursor-kimi-latest` now resolve to kimi-k2.7-code.
    kimi-k3 is a separate model.
  - A bare model id sends the server's default non-max SKU. grok-4.5 and
    grok-4.6 stay on medium.
  - The muse-spark `minimal` effort is recognized.
  - A CLI drift fixture and test guard the catalog. Regenerate with
    `bun run generate:static-catalog`.
  - Commits: `b6e84a3`, `e5a9bfa`, `fbed672`, `1e5e8d2`, `b9dad15`, `fbc8482`,
    `35dcac0`, `9652ec9`.
  - Known nit: a bare grok-4.7 with speed fast and no effort sends the
    `-medium-fast` SKU.

### Fixed

- 2026-10-10: **Quota footer identity no longer gets ellipsis-cut at full terminal width.** The host live area paints every footer row at `cols - 1` (wrap-safety clamp). The quota renderer budgeted the full `COLUMNS`, so the bar ladder kept wide bars and the editor then cut the trailing session name. `footerReservedWidth` now always includes that wrap cell (plus suffix and tails). The handler subtracts `max(1, reserve)` so an older host that reports `0` or omits the field still shrinks by one cell. Regression: 111-col two-window footer keeps the sid and name with leaner bars.

- 2026-10-04: **Prompt cache behavior documented per provider.** Work by Matthew (`881e40c3`) with Jonathan (`7759fa49`) and Donna (`1c36f86d`).
  - Meta: automatic prefix KV cache, no `cache_control`. Responses maps `input_tokens_details.cached_tokens`. Live session hit 29.5 percent. `prompt_cache_key` is sent. `prompt_cache_retention` is declared but NOT wired on meta Responses (OpenAI sibling does wire it). Doc updated. See [`ma-llm-meta-plugin/docs/prompt-cache.md`](ma-llm-meta-plugin/docs/prompt-cache.md).
  - OpenAI: automatic prefix cache, routing keys only. One live hit at 63 percent then drop on prefix churn. See [`ma-llm-openai-plugin/docs/prompt-cache.md`](ma-llm-openai-plugin/docs/prompt-cache.md).
  - Cursor: reports no cache counters. Wire can carry `cache_read` at 79 percent but mapper drops it. `cursor-auto` rejects effort flags. See [`ma-llm-cursor-plugin/docs/prompt-cache.md`](ma-llm-cursor-plugin/docs/prompt-cache.md).
  - Grok: sticky `prompt_cache_key` routing, reads `cached_tokens`, create stays empty. No live data: quota dead plus 3 creds dead. See [`ma-llm-grok-plugin/docs/prompt-cache.md`](ma-llm-grok-plugin/docs/prompt-cache.md).
  - Full probes: `research/2026-10-04-subagent-bugs/findings.md`.

- 2026-10-04: **Sub-agent fleet token count is last-turn contextSize, not a
  billed integral.** Work by Donna (`1c36f86d`) with Matthew (`881e40c3`).
  - Before: `parseProgress` did `tokens += input + output` on every assistant
    turn. On Cursor, `input_tokens` is checkpoint `used_tokens` (absolute
    conversation size, output always 0), so 7 tools in ~47s showed `248k`
    (`247833`) while the window was `36718`. A 48-tool explorer showed `2.76M`
    with last context `90724`. Net-dbg on that A5 worker had **one**
    `AgentService/Run`, so the UI was not counting 7 prefills.
  - After: `tokens = input + cacheRead + cacheCreate`, replaced each turn with
    `usage`. Matches host `session-tokens.ts` `contextSize`. Fleet footer still
    sums those last footprints across workers (concurrent windows).
  - Meta/OpenAI still report per-turn prefill plus `cached_tokens`. The old sum
    was closer to billed work there and still not footprint (Matthew:
    lead last window ~98k with ~69k cache read, widget factor ~4-5).
  - Not in this patch: billed growth sum, cache overspend, Cursor usage mapping,
    tokens on stopped/failed handles, extra Runs after bidi drop.
  - Tests: `ma-sub-agents-plugin` `bun test` 293 pass, 0 fail.
  - Write-up:
    [`ma-sub-agents-plugin/docs/fleet-token-count.md`](ma-sub-agents-plugin/docs/fleet-token-count.md).

- 2026-10-04: **Quota footer keeps session id and name while shrinking bars.**
  Squeeze order now shortens separators and effort, then shrinks bars 8 to 4
  cells with `withSid: true`, and only drops sid/name after `BAR_CELLS_MIN`.
  Identity stays visible longer under tight host TPS budgets.
  - Code: `ma-quota-status-plugin/render.ts`.
  - Tests: `ma-quota-status-plugin/render.test.ts`.

- 2026-10-04 14:18:57 -0400: **Cursor MCP bridge and history fold no longer
  break tool calls.** Work by George (`cb1ff578`).
  - `CallDynamicTool` is a real server bridge, not a missing MA tool. Structured
    calls unwrap to a registered target after namespace, name, and argument
    checks. Recursive wrappers and unknown targets fail on the wire. Assistant
    prose that looks like a tool call is never executed.
  - Advertised MCP targets are validated against their schemas before host
    dispatch (example: Task `{id:"6a"}` without `action`). Read still accepts
    `path` as an alias for `file_path`. Custom tools get no inferred aliases.
  - When conversation carry is absent, folded history labels past tool_use and
    tool_result as non-executable data. Fake `CallDynamicToolnamespace...`
    assistant text is stripped. The latest user text is kept.
  - The GetDynamicTools catalog still prints full schemas. The catalog prompt
    states that the server bridge exists and still prefers direct MA names.
  - Coverage in `mcp-contract.test.ts` and `bidi-unregistered-mcp.test.ts`.
    Offline: `bun run check` exit 0. Live E2E still skipped without `E2E=1`.

- 2026-10-04: **Cursor raw response streams are saved when network debugging is
  enabled.** Removed the provider's response-capture veto in both bidi and unary
  paths. `MINIMAL_AGENT_NET_DBG=1` now records the original binary Connect frames
  in `*-04-res-body.txt`, allowing inspection of discovery, tool, checkpoint and
  KV events that are absent from the transcript. Logging still follows the host
  debug flag.

- 2026-10-03: **Cursor tool discovery now returns full input schemas and
  descriptions.** The earlier `GetDynamicTools` bridge fix returned only short
  name/description rows, so asking for schemas still left the model guessing
  Read's `file_path`, Task's `id` and string children, and subagents' `task`.
  Both discovery and unknown-tool recovery now include the exact registered
  JSON schemas and complete descriptions. Offline regression coverage checks
  the actual bidi MCP result. See
  [`tool-discovery-schema-postmortem.md`](ma-llm-cursor-plugin/docs/tool-discovery-schema-postmortem.md).

- 2026-10-01: **Cursor calls to the GetDynamicTools bridge no longer end in
  "Unknown tool".** The allowlist keeps `get_mcp_tools_tool_call` on, so the
  server shows the model its GetDynamicTools / CallDynamicTool bridge, and the
  model sometimes calls those names. They arrive as MCP execs for a tool MA
  never registered, and the host answered "Unknown tool". The plugin now
  answers them on the wire (`mcp-exec-guard.ts`): GetDynamicTools gets the real
  MA tool list, and any other unknown name gets an error plus the list, so the
  model calls the real tool next. Coverage in `bidi-unregistered-mcp.test.ts`.

- 2026-10-01: **Cursor no longer writes fake tool calls as text on long
  sessions.** Work by Nancy (`9a8d3ead`).
  - Root cause: each new user prompt opened a fresh Run with an empty
    `conversation_state` and the whole transcript folded into one user text.
    In one session that text was about 500k characters with about 160 past
    tool calls. The model copied that pattern as plain text
    (`[tool_use id] Name {...}`) and ran no tool.
  - Fix: keep the server's checkpoint (`conversation_checkpoint_update` #3)
    and KV blobs from the last clean turn, and send them back on the next
    fresh Run with only the new user text, as the official CLI does. The
    state persists under `~/.minimal-agent/cursor-carry/`. Falls back to the
    fold when the transcript does not match. Kill switch `MA_CURSOR_CARRY=0`.
  - Proof: a live end-to-end test makes a real tool call and recalls an
    earlier tool result from a fresh Run.

- 2026-09-28: **Cursor requests without tools no longer hang.** Context
  compaction, titles and summaries no longer stall. Compaction is part of what
  users saw as "stuck after one or two prompts". Work by Eric (`b60c1ceb`),
  reviewed by Margaret (`d7828f6e`).
  - Root cause: a Run with no tools took the unary path. The server sends
    KvServerMessage set_blob and waits for the ack before turn_ended, and only the
    bidi wire can answer, so these turns hung until the host watchdog. In one live
    session, compaction stalled for about 8 minutes and the user had to interrupt.
  - This bug is older than this week's regression. The live e2e "cursor-auto text
    round-trip" timed out at 60 s in both baseline runs, including the one pinned
    to client version `cli-2026.07.23`.
  - Follows the earlier 2026-09-28 entry "Cursor provider no longer gets stuck
    after one or two prompts", which fixed Runs with tools.
  - Fixes:
    - `1be6890`: use the bidi wire whenever a network client exists, tools or not.
      The unary path stays as the fallback without a network client, or with
      `MA_CURSOR_BIDI=0`. mcp_state on a tool-less Run is answered with an empty
      server list. Read-loop acks are skipped when the server already closed its
      side.
    - `6a31f1d`: each tool-less Run gets a unique session key, so a compaction
      and a title call at the same time do not close each other, and neither
      closes an open tool session with a pending exec.
    - `0d07aad`: the session is cleaned up when the caller stops early (Esc, a
      watchdog, a host retry), unless a pending exec must survive for its
      continuation. Before this, each abandoned tool-less Run leaked an open h2
      wire and its heartbeat timer.
  - Evidence: the live e2e "cursor-auto text round-trip" passes in 3.4 s (it was
    a 60 s timeout), and a real `/compact` finished in about 5 s.

- 2026-09-28: **Cursor provider no longer gets stuck after one or two prompts**,
  and the model now sees and calls MA tools again. Tested against Cursor CLI
  build `2026.09.28-64d2043` wire. Work by Eric (`b60c1ceb`) and Margaret
  (`d7828f6e`). One fix per commit, and each fix has a test that failed
  before the change.

  Root cause: the Cursor server now sends
  `ExecServerMessage.mcp_state_exec_args` (#36). It asks the client for its
  MCP servers and tools before it exposes them to the model. The plugin
  dropped this frame as an unknown exec. So the server waited, the model got
  no MA tools, and it fell back to Cursor native tools. A tool-result
  continuation then sat silent until the host 120 s watchdog fired.

  Ruled out:
  - Client version stamp: `cli-2026.07.23` fails the same way as `cli-2026.09.28`.
  - Usage cap: `cursor-auto` still had quota.
  - Dead pooled h2 connection: the stalls were continuation writes on the
    open stream, not new requests.

  - `4703a05` mcp_state reply (main fix). Answer #36 with
    `mcp_state_exec_result` success: one `minimal-agent` server, status
    `connected`, our `McpToolDefinition` rows, then `stream_close`. This
    matches the official `mcp-state-executor`.
  - `c6c7823` Exclude header uses snake_case proto names (`shell_tool_call`).
    The official CLI validates and sends `ToolCall.fields[].name`. We sent
    camelCase oneof cases, which matched nothing.
  - `7c37cc7` Exclude catalog refreshed from 58 to 69 oneofs, adding 70-80
    (goals, agents, canvas, PR code tour). A drift test checks the catalog
    against a checked-in CLI snapshot.
  - `c2e4bf2` Any other exec MA cannot answer gets
    `exec_client_control throw {id, error}` then `stream_close {id}`, as the
    official CLI does when it has no handler. The log line
    `read.exec-unsupported` names the oneof.
  - `b487322` `interaction_query` (#7) is answered with a rejection
    (`interaction_response` #6) instead of being ignored.
  - `3703b97` A Run stream that ends with no content (for example the usage
    cap, HTTP 200 then an instant close) now shows an error instead of an
    empty turn.
  - `f3f4269`, `ddd2ad3` A tool-result continuation with no progress for 30 s
    closes the stream. It emits a retryable `stream_idle` error, so the host
    retries with a fresh Run at once instead of after 120 s. Any frame larger
    than a heartbeat counts as progress. Set it with
    `MA_CURSOR_BIDI_CONTINUE_IDLE_MS` (`0` turns it off).
  - `2446193` A fresh Run that rebuilds history now keeps `tool_use` and
    `tool_result` blocks, paired by id. The result is capped at 20000 chars.
    Before this, a retry lost the tool result.

  Proof:
  - Offline: `bun run check` passes (4237 pass, 0 fail).
  - Live e2e "bidi MCP tool round-trip": passes in 5.9 s. Before the fixes it
    hung for 35 s.
  - Live 3-prompt TUI session with the full tool set: 4 MA tool calls, no
    stall, no retry, no native tool calls.
  - Live forced continuation timeout: one retry after 95 ms. The retry body
    holds the tool pair, and the answer used the tool result.

  Not done, or Assumed:
  - Skipped on purpose: we still send `RequestedModel.is_variant_string_representation`
    (#8). It is gone from the 09.28 descriptor, but we have no evidence that
    the server rejects it.
  - The model still lists Cursor native tool names when asked. It did not
    call any. Next test: `x-cursor-agent-allowed-tools: mcp_tool_call`.
  - Assumed: a throw is a safe reply for housekeeping execs
    (`request_context_args`, allowlist prechecks, `git_diff`). None appeared
    live.
  - Assumed: rejection is safe for interaction kinds other than web search.
  - Assumed: `stream_close` after the mcp_state reply is correct. The server
    accepted it live.
  - Unknown: when the server began to require mcp_state. On 2026-09-25, MA
    tools still worked without it.
  - Open: the plugin files `connect/bidi-http2.ts` and `connect/bidi-stream.ts`
    are dead code (not imported). We did not remove them.
  - Open: core counts a continuation with no data as "pre-headers" for the
    full 120 s. The plugin guard works around this, and core is unchanged.

- 2026-09-15 (this session): WSL OAuth device-code polls no longer stall forever
  when a connect/fetch hangs. Cursor poll uses a 15s AbortSignal timeout.
  OpenAI, Grok, Muse, and ClinePass set `timeoutMs: 15000` on device request
  and poll. Host races `complete()` against `expiresInMs`. Prefer IPv4 DNS.

### Known issues

- Cursor debug mode (`cursor-agent-mode: debug`) fails with "The debug
  configuration was not set up properly", with either tool header. The tool
  filter does not cause it. It is not fixed.
- With the allowlist, a server-required tool that is not in the plugin catalog
  fails the Run with the raw server error and no retry. Use
  `MA_CURSOR_TOOL_FILTER=exclude` as the fallback.
- Update 2026-10-01: MA now carries Cursor `conversation_state` and checkpoints
  across fresh Runs (see Fixed, "fake tool calls as text"). Whether Cursor
  server-side auto-compaction now applies to MA sessions is not yet measured.
  Original note: MA did not send Cursor `conversation_state` or store
  checkpoints, so Cursor server-side auto-compaction never applied. Cursor staff
  have said it starts at about 90% of the window (forum post, cited in the CLI
  2026.09.28 reverse-engineering report 04). We did not measure this.
  - MA compaction is host-side. Core compacts on its own only when the provider
    returns a context-length error (`src/host/context-exceeded-recovery.ts`). There
    is no percentage threshold in core.
  - With Cursor, MA's own compaction is a tool-less Cursor request. That is why
    the tool-less fix above matters for long sessions.
  - There is no per-provider switch for MA auto-compaction yet. Only the global
    `MINIMAL_AGENT_AUTO_COMPACT=0` exists.
- The allowlist and exclude behavior is verified against server behavior at CLI
  2026.09.28 only. A server change could reject the allowlist.
  `MA_CURSOR_TOOL_FILTER=exclude` is the fallback.
- The plugins CI lint step fails on a fresh install (oxlint 1.86 with
  oxlint-tsgolint 0.24, `bun.lock` is gitignored). It passes locally with oxlint
  1.73.0.

### Changed

- 2026-09-12 (this session): Grok provider aligned to official grok CLI 1.0.30
  (`04b7ffed98c6`) + grok-build 1.0.24 + docs.x.ai. Client version
  `1.0.5` → `1.0.30`. OAuth inference now sends session/conv/req/agent
  headers, `x-grok-client-mode`, and compaction headers
  (`x-compaction-at` = 80% of ctx, `x-compactions-remaining: 1`).
  Responses `reasoning.effort` accepts `xhigh`. Always send
  `reasoning.summary=concise` and `include=["reasoning.encrypted_content"]`.
  Sticky `prompt_cache_key` from session id. `--fast` / `speed:"fast"`
  maps to `reasoning_effort=low` (not `service_tier`). Dropped the
  incorrect `grok-build-latest` alias of grok-4.5. grok-4.6 cutoff
  `2026-02-01`. Server tool `web_search` uses xAI `{type:"web_search"}`
  (not OpenAI `web_search_preview`). Collab with Sebastian on grok-build.

### Added

- 2026-09-08 (this session): OpenAI GPT-6 Astra. Live Codex catalog
  (`GET chatgpt.com/backend-api/codex/models?client_version=1.0.0`,
  credential `openai-chatgpt-oauth-4`, plan plus) + public model card list
  `gpt-6-astra` as flagship (1.05M context, 128K max out, cutoff
  2026-04-30, Fast 2x). Dual-registered Responses + Chat Completions
  (`gpt-6-astra` / `astra`, `gpt-6-astra-chat` / `astra-chat`). Effort
  `low|medium|high|xhigh|max|ultra` (default `low`; no API `none`).
  Pricing $10 / $50 (cache write $12.50, cache read $1). Subagent
  flagship tags now resolve to Astra. Hidden Codex `gpt-reserve` /
  `codex-auto-review` stay unregistered.

### Changed

- 2026-09-12 (this session): Grok status bar no longer paints `rpm` / `tpm`
  quota windows. xAI `x-ratelimit-*` headers are still cached, but those bars
  sit at 0% (remaining==limit) and waste space. `week` / `month` / `ondemand`
  stay.

- 2026-09-08 (this session): GPT-5.6 Sol short-context Standard pricing
  updated to the current promo ($4 / $20, cache write $5, cache read
  $0.40; promo through at least 2026-11-21 per pricing page).

### Added

- 2026-08-31 (this session): Cursor OAuth login/refresh best-effort enrichment
  via `DashboardService/GetMe` + `GetCurrentPeriodUsage`, persisted as display-
  safe account metadata on the secret bag. `inspectCredential` projects
  `AuthCredentialInfo.details` (user id, email, plan, on-demand, usage note)
  for host `auth-status`. Probe failures never block login/refresh and never
  erase prior metadata. New `account.ts` + tests; oauth-login / auth.test
  coverage.

### Fixed

- 2026-08-31 (this session): Cursor bidi ignored mid-turn queued prompts and
  could hang forever on "Sending request" after a silent mcp_result continue
  (BUG #293802). (1) Host `drainQueuedUserText` already appended the follow-up
  as a `text` block next to `tool_result`s, but `runCursorBidi` only wrote
  `exec_client_message` on the keep-open AgentService/Run stream. Official
  Cursor Agent CLI (`2026.08.25-3e8eec8`) writes
  `AgentClientMessage.conversation_action` (`source:"queued_action"`) on
  that same stream; continuation now encodes that field-4 frame when trailing
  user text is present. (2) `readBidiUntilPauseOrEnd` reused `envelopeGen`
  bound to attempt-1's AbortSignal, so the per-attempt TTFB/idle watchdog
  could not close the keep-open wire on continue — attach the current
  `opts.signal` → `wire.close()` instead. Offline tests: `bidi-kv.test.ts`,
  `bidi-tool-results.test.ts`, `proto/client-message.test.ts`.

- 2026-08-29 (this session): Fetch/obscura-worker orphans after agent exit.
  `defaultParentExitHook` no longer installs SIGINT/SIGTERM/SIGHUP listeners
  (those disabled Node/Bun default terminate-on-signal, so a supervisor
  SIGTERM after `ReportResult` killed nothing useful and left the bun
  worker — plus its detached `obscura-worker --fetch-protocol` child —
  alive under launchd for hours). Hook now listens to `exit` only.
  Sub-agent stop / deadline / lead `agent.willStop` use SIGKILL so any
  remaining signal swallower cannot strand the fleet; forced parent death
  still reaps obscura-worker via stdin EOF. Fetch also shuts the
  persistent worker down on `agent.willStop`. Sub-agents keep `lastPid`
  across `ReportResult` finalize so `stopAllAgents` / `stopAgent` can
  SIGKILL done-but-alive leftovers (status stays terminal; pid is reaped).
  Obscura spawn still uses `detached: true` for Chromium process-group kill.

### Added

- 2026-08-18 (this session): OpenAI Fast mode. Live Codex catalog
  (`GET chatgpt.com/backend-api/codex/models`, credential
  `openai-chatgpt-oauth-3`, plan prolite) catalogs Fast as
  `service_tiers[{id:"priority", name:"Fast"}]` and
  `additional_speed_tiers: ["fast"]` on gpt-5.6-sol/terra/luna, gpt-5.5,
  and gpt-5.4 — not gpt-5.4-mini. The wire value is still `priority`.
  `speedFast` is now true on those models and their Pro/Chat siblings.
  `--fast` / `speed:"fast"` (and `serviceTier: "fast"`) map to
  `service_tier: "priority"`. gpt-5.4-mini/nano and gpt-4o stay off;
  sticky `--fast` on those models degrades instead of failing. Sol/Terra
  also advertise Codex effort `ultra` (Luna does not).

- 2026-08-18 (this session): Cursor quota-status bar now reads
  `DashboardService/GetCurrentPeriodUsage` (JSON Connect) into the same
  `month` / `ondemand` windows as Grok. Prime on boot, cache-only
  `fetchSessionInfo`, fire-and-forget refresh after each AgentService/Run.
  Enterprise fallback is `GET /auth/usage` as a `req` window when included
  cents are missing. `displayMessage` is not parsed.

### Fixed

- 2026-08-17 (this session): Cursor AgentService/Run chat no longer dies with
  Connect `not_found` / `resource_exhausted` (“Too many computers”). Root
  cause was IDE fingerprint headers (`x-cursor-checksum`, `x-client-key`,
  …), not exploded SKUs. Default headers now match Cursor Agent CLI
  (`fingerprint: "cli"`, no IDE checksum). Parameterized AvailableModels
  (`use_model_parameters=true`) dual-registers parent API names (`grok-4.6`)
  and exploded host ids; Run `RequestedModel` prefers exploded legacy SKUs
  (`cursor-grok-4.6-high`). Default agent host is
  `agentn.global.api5.cursor.sh` (GetServerConfig `agentn_url`); client
  version is `cli-*`. See
  `ma-llm-cursor-plugin/docs/agent-run-too-many-computers-postmortem.md`.

- 2026-08-17 (this session): Cursor bidi turns no longer leave the TUI on
  “Receiving stream ⋯ stalled” after text already arrived. MA now answers
  `kv_server_message` get/set-blob with `kv_client_message` and sends
  `client_heartbeat` every 5s (`MA_CURSOR_BIDI_HEARTBEAT_MS`; `0` disables).
  Skipping either left the keep-open HTTP/2 read hanging so
  `requestStatus` never cleared.

- 2026-08-14 (this session): Cursor's offline registry now includes all 207 visible
  authenticated AvailableModels parents plus their namespaced alias/legacy rows
  (236 host ids total), including non-fast Grok variants. Capabilities preserve
  the live 128K context / 16K output defaults, modality and thinking flags, and
  closed effort semantics when Cursor exposes no wire effort parameter. The
  generated catalog is sourced from the authenticated `cursor-oauth-2` probe.

- 2026-08-13 (`1f55da0`): `ma-quota-status-plugin` no longer invents a wire
  effort when none is set. The model segment still renders a bare bold
  `modelLabel` (e.g. `cur-auto`) for haiku / cursor-auto, and only suppresses
  the segment when both effort and label are absent. README and regression
  coverage match the new bare-tag path.

### Changed

- 2026-08-07 (this session): `ma-web-search-plugin` retries are now visible
  and smarter, and the model learns when retrying is worth it. Brave's retry
  backoff spreads across a few seconds (`baseDelayMs` 500→1000,
  `maxDelayMs` 5s→8s, `maxTotalMs` 15s→20s) and 429s without a
  `Retry-After` header get a 1s minimum floor, so the 3 attempts land at
  ~0s/~1s/~2s instead of re-hammering the limiter instantly. Each backoff
  emits a `retrying in ~Ns (attempt 2/3)` notice that the chain forwards to
  the per-plugin logger — retries are visible to the user, not a silent
  delay. `WebSearchProviderError` gains a `transient` flag (true for
  rate-limit/upstream/network, false for auth/validation); the chain records
  it on each failure, and when EVERY provider failed transiently the tool's
  error message now tells the model the failure was transient, that retries
  were already attempted with backoff, and to retry in a few seconds (or use
  a different query) rather than treating it as a final answer. CLI mirrors
  the same hint. Root cause from session `393c0fb4`: 4 concurrent agents
  shared one Brave free-plan key (1 req/sec); 17 requests in a 4.4s window
  saturated the limiter, so every retry re-joined a full queue. Tests: 9 new
  (classifyError floor/header cases, onRetry notice, transient marking,
  registry propagation + forwarding, handler transient/permanent message).
  Also adds the package-local `tsdoc.json` (extending root) so oxlint
  recognizes `@module` — the web-search package lint was failing before this
  change (12 errors) and now passes.

- 2026-08-05 (this session): `ma-fetch-plugin` no longer pins an obscura build
  epoch in `setup.ts`. Setup resolves the rolling `gastonmorixe/obscura-dist`
  `latest` release at boot (sha256 from sidecar), then asks the host to
  provision/update. Falls back to `/releases/latest` if the rolling tag is
  missing, and keeps an already-installed binary when resolve fails offline.
  New `lib/resolve-obscura-release.ts` + tests. `scripts/sync-obscura-release.ts`
  is now an informational dump (no longer rewrites setup).

### Added

- 2026-08-05 (this session): `ma-llm-meta-plugin` landed. Meta Model API
  (Muse Spark) via `https://api.meta.ai/v1` OpenAI Chat Completions. API-key
  auth (`meta-api-key` / `MODEL_API_KEY`), static + live catalog
  (`muse-spark-1.2`, `1.1`, `1.2-contributor`), effort
  `minimal|low|medium|high|xhigh`, rate-limit header session info, 12 unit
  tests. Research: monorepo `private/MA-49282-meta-provider/`.
- 2026-08-05 (this session): Husky + Commitlint (Conventional Commits) —
  `commitlint.config.js`, `.husky/commit-msg`, `prepare` → `husky`, scripts
  `commitlint` / `commitlint:last`. CI `commitlint` job on push/PR.
  Agent-gated `scripts/check-agent-coauthor.sh` on `commit-msg` when
  `MINIMAL_AGENT_SESSION_ID` is set (humans unaffected).
- 2026-07-23 (this session): `ma-llm-cursor-plugin` landed as a self-contained Cursor provider on the custom `cursor-agent-run` Connect/protobuf surface. Authentication stays in the minimal-agent provider store: pasted API keys are exchanged at request time, while browser login uses Cursor's `loginDeepControl` challenge/poll flow; credentials never fall back to environment variables or macOS Keychain. Request identity includes Cursor-compatible checksum, machine/client IDs, and Connect headers with only non-secret `MA_CURSOR_*` overrides. The authenticated `AvailableModels` catalog decoder maps aliases, variants, context windows, thinking/image support, and effort levels into the live model refresher, with a namespaced offline static seed. ASK-mode streaming translates Cursor token/thinking/usage/error events into canonical events while minimal-agent retains tool ownership.
- 2026-07-15 (this session): `ma-llm-clinepass-plugin` landed. ClinePass provider (OpenAI-compatible open-weight catalog via `api.cline.bot`). API key + WorkOS device-code OAuth, 10 `cline-pass/*` models, session quota windows from rate-limit headers, package-local `tsdoc.json`. 14 unit tests.
- 2026-07-15 01:45:31 -0400 (this session): `ma-intercom-plugin` `@`-mention peer autocomplete + dual representation. Typing `@` opens a slash-menu-style fuzzy peer list (footer overlay) sorted online-first with status colors, name/short sid/pid/model/cwd. Matching `@tokens` paint live via `editor.buffer.styles` (violet/purple bold). On the model path, `turn.willStart` rewrites uniquely resolved tokens to peer XML while scrollback/queue keep the styled `@token`. Wire form in `lib/mention/PROMPTS.ts`. `resolvePeer` matches display names. Handlers: `on_key` (prio 65), `on_buffer_changed`, `on_turn_will_start`. Package-local `tsdoc.json`. 41 pure-lib tests. README section.
- 2026-07-12 22:32:03 -0400 `cd047cd`: `ma-tasks-plugin` `Task` `add_many` accepts tree-shaped `items: [{title, children?}]` so parents and depth-2 subtasks can be created in one call. `titles` XOR `items`; `parent` only with flat `titles`. Schema, handler validation, README, one-line PROMPT note, tests.
- 2026-07-12 14:53:36 -0400 (this session): `ma-agents-md-plugin` landed. Injects [AGENTS.md](https://agents.md) into the system prompt at session start: user-global from the resolved agent home (`MINIMAL_AGENT_HOME/AGENTS.md`, never hardcoded `~/.minimal-agent`), then project from `<cwd>/AGENTS.md`. Order is global first, project second; missing/empty/oversized files are silent. Shared `promptFragments` seam so both legacy `Agent` and modern `AgentCore` pick it up via `getPromptBlockAsync`. Disable with `--no-agents-md` / `--no-agents` / `MINIMAL_AGENT_NO_AGENTS_MD=1` / `--disable-plugin agents-md` / `plugins["agents-md"].enabled = false`. Config knobs: `global`, `project`, `maxBytes` (default 100k per file). Unit + PluginLoader integration tests.
- 2026-06-04 (this session): `ma-background-plugin` landed. Four tools (`BackgroundRun`, `BackgroundStatus`, `BackgroundLogs`, `BackgroundStop`) that run bash-like commands in the background and let the model check status, read output, and cancel, without blocking the conversation. It is "sub-agents for raw bash": it copies the sub-agents plugin's proven shapes (Repository over a per-session JSONL, discriminated-union job state, a pure reconcile reducer plus an imperative shell, injected dependencies for every OS touch, a once-a-second heartbeat slot that injects a completion digest between turns) but models a raw OS process rather than an LLM worker. Persistence is durable and colocated with session history: an index at `~/.minimal-agent/sessions/<sid>.bgjobs.jsonl`, plus per-job `<jobId>.log` (full raw combined stdout+stderr, ANSI preserved, never truncated on disk) and `<jobId>.status.json` sidecars under `<sid>.bgjobs/`. Model-facing log reads are bounded (tail / line range / grep / a `since` byte cursor for streaming) and ANSI-stripped by default. Timeouts default to 10 minutes, are model-settable to any friendly duration (`"90s"`, `"2h"`, `"1d"`), clamp to a 1-day ceiling, and gate an operator-only infinite escape hatch. The load-bearing piece is a three-process model: the plugin handler spawns one detached supervised runner per job (`bin/runner.ts`) with `stdin: "pipe"`, and the runner spawns the actual `bash -c` in its own process group. The harness holds the runner's stdin write end open; when the harness exits by ANY means including SIGKILL, the OS closes that pipe, the runner sees stdin EOF, group-kills the job and its descendants, records the outcome, and exits, so no job ever leaks. Defense in depth adds a graceful `process.on(exit/SIGINT/SIGTERM/SIGHUP)` fan-out (one shared listener, not one per job), a ppid poll, and startup reconciliation of orphans. 199 tests: pure logic with injected fakes (no real process), plus three integration suites running real sub-second jobs through the real runner, including a test that proves closing the runner's stdin kills the job and its grandchild.
- 2026-06-04 (this session): `ma-chrome-cdp-plugin` landed. One tool (`ChromeCDP`) that drives an already-running Chrome over the DevTools Protocol, inside the user's real logged-in browser. Convenience actions cover tabs, JS eval (page and cross-origin iframe), navigation, and downloads. The `send` action is a generic passthrough to ANY CDP method (`Network.*`, `Performance.*`, `Tracing.*`, `Profiler.*`, `DOM.*`, `Emulation.*`, and the rest), so the whole protocol is reachable without hand-coding each domain. A persistent background daemon holds ONE connection to the browser over a unix socket, so macOS prompts for Local Network access once, not per command. CDP events are async pushes with no reply, so the daemon buffers them in a bounded ring: enable a domain via `send`, then drain with `events` (filter, `since` cursor, limit, clear). Protocol errors come back as `{__error}` values rather than throwing. 117 tests across client / connection / dispatch / evaluate / events / input / profile / protocol / render / routes and the handler, all against a fake transport so no real Chrome runs.
- 2026-06-03 22:57:38 -0400 (this session): `ma-speak-plugin` landed. Three tools (`Speak`, `SpeakStatus`, `SpeakStop`) that read text aloud through a swappable speech backend (default `macos-say`, wrapping `/usr/bin/say`). The model controls only `text` + `wait`. Voice, rate, and binary are operator config, so the tool is backend-agnostic and the model never learns which engine speaks. Lifecycle is the inverse of a normal tool: speech OUTLIVES the call. The handler spawns the backend detached (own process group), registers the job in an in-process module-singleton registry, and returns a short handle (`s1`) immediately while audio plays in the background. A reaper settles the job on exit. `SpeakStop` group-kills (SIGTERM then SIGKILL after a grace window) so the underlying speech CLI dies with the wrapper, and a parent-exit hook SIGKILLs any in-flight utterance if the agent exits (macOS does not propagate parent death). Backend-agnostic failure taxonomy keeps raw stderr and engine identity off every model-facing surface. 80 tests across config / registry / backend / render / macos-say / three handlers, all injecting a fake `spawnFn` so no real `say` runs (fast, offline, silent).

### Fixed

- 2026-08-10 (this session): `ma-history-edit-plugin` now enters a synchronous
  staging state before beginning a selected prompt's asynchronous rewind
  transaction. Repeated Enter is deduplicated, Escape invalidates an in-flight
  request, failed staging restores the picker, and a late success cannot reopen
  a canceled editor.

- 2026-08-10 (this session): `ma-history-edit-plugin` no longer mistakes a
  short tail of assistant/tool records for an empty prompt history. The picker
  now pages backward through the active session until it finds all saved user
  prompts, then shows newest first. Regression coverage reproduces a tail with
  no user rows followed by an older prompt.

- 2026-08-09 17:01:27 -0400 `0ae2701`: OpenAI / Grok / OpenCode Responses stream translators now delete the text block on `response.output_text.done`, so the later `response.content_part.done` for the same part does not emit a second `text_stop`. Observed on Judy `64a910f8`: assistant messages stored two identical `content[]` text parts and `onTextStop` fired twice. Fixture coverage in `ma-llm-openai-plugin/openai.stream-fixtures.test.ts`.
- 2026-07-31 11:45:59 -0400 (this session): `ma-web-search-plugin` accepts Cursor-style `search_term` (and `q` / `search` / `searchQuery`) as aliases for the canonical `query` field. Cursor-trained models (observed on Kevin `c3c3401b`, `cursor-grok-4.5-high-fast`) were calling `WebSearch` with `{search_term, explanation}` and getting `` `query` is required `` even though a usable search string was present. `explanation` remains ignored. Schema/PROMPT still teach `query` as the required arg. Regression tests replay Kevin's exact payloads.
- 2026-07-31 11:43:42 -0400 (this session): `ma-fetch-plugin` no longer rejects plain page fetches when the model dumps every optional schema field with `eval: ""` and `eval_mode: "value"|"page"`. Empty/`missing` `eval` now ignores `eval_mode` (same as empty `selector`), so Terra-style full-arg calls succeed as normal markdown fetches instead of `` `eval_mode` requires a non-empty `eval` expression ``. Observed on Karen `744c345b` (Proxmox / Docker / Dokku research).
- 2026-07-30 18:11:15 -0400 (this session): OpenAI-compatible Chat stream translators (`ma-llm-*/lib/openai-chat.ts`, synced from core `plugin-api`) now emit `thinking_stop` **before** the first `text_delta` when a transition chunk carries both `content` and `reasoning_content: null` (DeepSeek / OpenCode Go). Previously `text_delta` ran first, so the host REPL's `onThinkingStop` blank-line separator orphaned short bright prefixes mid-word (`Pre` / `Plug` / `All`) in scrollback. Also closes open thinking before tool-call deltas. Fixture assert in `ma-llm-openai-plugin/openai.stream-fixtures.test.ts`; core unit coverage in `plugin-api` `openai-chat.test.ts`.
- 2026-07-29 03:20:00 -0400 (this session): `ma-tasks-plugin` `add_many` no longer rejects `children: []` on an `items` entry. Empty arrays are now silently ignored (treated as absent) instead of returning `` `items[N].children` must be non-empty ``. Models often emit `children: []` on leaf items, and killing the whole plan for a vacuous field was gratuitous.
- 2026-07-29 01:52:03 -0400 (this session): Grok (and ClinePass) session-info prime no longer picks the first `auth.jsonc` OAuth entry or a stray env API key when the session used `--credential-name` / OAuth. Host now forwards `credentialName` + `authKind` into `primeSessionInfo`. Free accounts with `monthlyLimit: 0` cache billing without painting a bogus `month` bar (and stop re-GETting `/billing` every turn); `ondemand` window when `onDemandCap > 0`. Weekly CLI `creditUsagePercent` still not on raw `/v1/billing`.
- 2026-07-24 (this session): `ma-env-info-plugin` host snapshot (`cwd=`, os, git, session id, …) no longer disappears when the operator launches with `--no-system-session-context` / omits `systemPrompt.sessionContext`. The `snapshot` fragment now uses `placement: "afterInstructions"` (plain markdown, with a short `# Environment` heading + fenced `ini` block from `gather.sh`) instead of riding only in the XML-wrapped sessionContext slot that that flag strips. Framing moved out of `PROMPT.md` into the fragment so GPT/Claude sessions do not get a duplicate empty Environment section. Root cause observed on Grok monorepo sessions (e.g. Leon `132dc3c3`) that grepped a stale `~/Projects/minimal-agent` symlink into `minimal-agent-core` because absolute `cwd=` was never in the system prompt.
- 2026-07-24 (this session): `ma-llm-cursor-plugin` now sends AgentService/Run through the host-injected `NetworkClient`, explicitly pinned to `protocol: "h2"`, instead of bypassing observers with a private per-call HTTP/2 session. Cursor turns therefore participate in the shared connection pool, policies, activity reporting, and `MINIMAL_AGENT_NET_DBG=1` capture. Connect/protobuf request bytes are captured losslessly as base64 while response status/headers remain visible without duplicating streamed model output on disk; raw `node:http2` and curl remain explicit developer-only fallbacks because the Bun-fetch stream issue does not apply to the host's node:http2 transport.
- 2026-07-23 (this session): `ma-fetch-plugin` L0 strip of oversized `data:*;base64,…` URIs from `markdown` / `text` / `html` output (`lib/data-uri.ts` + handler post-cleanup). Matches core `<ma::agent::redacted-asset>` stubs so TUI `display` is clean before tool-round; core re-scrubs as safety net. Unit tests for keep-tiny / scrub-large / no-op.
- 2026-07-23 (this session): `ma-fetch-plugin` no longer dumps binary bodies (PDF / images / zip) into model context as UTF-8 mojibake when `format: "original"` (or any format) hits a non-text resource. Bytes are sniffed (magic + NUL/control heuristics), persisted under the session blob dir, and replaced with a `<ma::agent::binary-result mime size path sha256 tool="Fetch" />` summary unless the model passes `binary: true` (base64 under a 48 KiB raw cap). Manifest declares `mayReturnBinary: true` so core injects the `binary` opt-in arg. `lib/binary.ts` + handler/backend tests cover PDF withhold, base64 opt-in, and text passthrough. Does not touch multimodal Read image blocks or user file uploads.
- 2026-07-23 (this session): `ma-tasks-plugin` dual ALL DONE / token waste on redundant parent `done`. After last-child auto-promote, models (e.g. Grok) often also `done` the parent in the same turn; both calls returned full boards + identical `✔ ALL DONE` frames (Lisa sid `fe87cc3c`). `done` / `status→done` on an already-`done` id now short-circuits to compact `already_done` (self-closing `<ma::agent::tasks … />`, empty display body, dim "already done #hash" header, no celebration). PROMPT + tool description harden "do not also done the parent". Regression tests cover Lisa path + render header.
- 2026-07-16 (this session): `ma-intercom-plugin` TUI chrome (#592820 / #58482 / #84819). Distinct tool icons (`◎` Peers / `→` Send / `↓` Inbox). Send header is destination-only (`→ Sergio (c3c85e2d)`); body is message only. Arrival: one toast per message (`↓ Intercom  from Name (short)`), body = text only, footer = model; interrupt puts palette-red urgency in the title. Host `displayHeader` gap is single-space for plugin overrides (core). Named peers as `Name (short)`. Optional `from.name` on envelopes.
- 2026-07-16 09:06:41 -0400 (this session): `ma-tasks-plugin` parents now reflect subtree progress. Starting a child auto-starts its parent; completing a child while siblings remain open keeps/marks the parent `doing`; the last done child still auto-promotes it to `done`. Canceled parents are never revived. Parent duration rendering uses `max(parent span, summed child work)` to avoid double-counting the auto-started parent and child interval.
- 2026-07-15 02:54:25 -0400 (this session): `ma-tasks-plugin` `Task` `start` no longer demotes other `doing` tasks back to `todo`. Previously started rows stay `doing` until explicitly `done`, `canceled`, or set to `todo`. `parallel` remains accepted as a compat no-op. Store, tests, PROMPT/README/manifest/CLI docs updated. Package-local `tsdoc.json` extends the repo root so package-dir `oxlint` loads the `@module` tag definition.
- 2026-07-12 22:38:39 -0400 (this session): `ma-tasks-plugin` review follow-ups for tree `add_many`: preflight max 26 children (items + titles+parent) so overflow never leaves a partial write; reject `after` with `add_many`; reject unknown keys on `items[i]` (mirror schema `additionalProperties:false`); reject `items` on non-`add_many` actions; tiny `items` example in PROMPT.
- 2026-07-12 21:40:02 -0400 `c48e6af` (+ `225a370` format): `ma-diagnostics-plugin` stopped inventing false type errors on clean in-project edits. Root cause: when the project typecheck returned empty, the out-of-scope fallback ran `tsc --ignoreConfig <file>`, which drops `jsx`, `paths`, and every other project option — so `@/…` imports became TS2307 and `.tsx` Storybook/UI files became TS17004 / TS6142 ("`--jsx` is not set"). Fixes:
  - Type providers (`TscSpawnProvider`, `TsLspProvider`) implement `inScope()` via new `lib/tsconfig-scope.ts` (classic TS ≤6 program parse when available; lightweight include/exclude match for TS 7). Clean in-project files no longer fall through to ad-hoc.
  - `TscDirectProvider` no longer uses `--ignoreConfig`. It writes a temp config that `extends` the nearest `tsconfig.json` and `include`s only the target file, preserving project options. No-tsconfig fallback defaults include `--jsx react-jsx`.
  - Regression coverage: service test for the in-scope skip path, unit tests for scope matching, integration test that a `.tsx` with `@/` outside include does not invent TS17004/TS6142/TS2307.
- 2026-05-31 (this session): code-review pass across all four plugins. Six real bugs fixed (gate was already green), each fix has a regression test.
  - `ma-fetch` + `ma-skills` `lib/jsonc.ts`: trailing-comma stripping ran as a global regex over the whole stripped document, so a `,}` or `,]` **inside a string value** (a CSS selector, User-Agent, or `eval` snippet in user config) was silently corrupted. Trailing-comma elision now happens inside the scanner and never touches string spans. New `ma-fetch-plugin/lib/jsonc.test.ts`.
  - `ma-skills` `lib/skill-md.ts`: a CRLF-authored `SKILL.md` (Windows line endings) was rejected wholesale because the trailing `\r` defeated the `key: value` regex. Frontmatter lines are now CRLF-normalised before parsing.
  - `ma-skills` `lib/skill-md.ts`: duplicate keys inside a nested `metadata:` map were silently overwritten; now flagged, mirroring the top-level duplicate-key guarantee.
  - `ma-fetch` `handlers/fetch.ts` + `lib/backend.ts`: the wall-clock watchdog kill (backend wedged past its own `--timeout`) was reported to the model as "aborted by user". The abort reason now travels out and produces a time-budget timeout message; parent-exit shutdown is also distinguished.
  - `ma-fetch` `lib/errors.ts`: `newTraceId` could emit a too-short / empty random suffix; now a fixed 6-hex-digit suffix.
  - `ma-slash-menu` `lib/render.ts`: `overlayHeight()` under-counted by one row when the list was scrolled (it ignored the `↑ N more` affordance row), contradicting its own "maximum rows" contract.
  - `ma-slash-menu` `manifest.json`: declared the unused `hooks:editor.buffer.set` permission and omitted `hooks:editor.footer.set`, the channel it actually emits on every render. Swapped.
  - `ma-slash-menu` `lib/tokens.ts`: token estimate counted UTF-16 code units instead of UTF-8 bytes, contradicting its documented `bytes / 4` heuristic; now measures bytes.

### Changed

- 2026-08-05 (this session): GitHub Actions — `actions/checkout@v7` (was v6);
  CI/release install steps set `HUSKY=0`.
- 2026-05-22 (this session): `.gitignore` extended with `.*-dbg/`, `.*-debug/`, `.*.dbg/` patterns. Catches debugger scratch folders like `.net-dbg/` without per-folder rules.

## 2026-05-22

### Added

- 15:11:44 -0400 `2bc53eb`: `ma-agent-writing-style-plugin` landed. Pure prompt fragment, no tools. Hard bans em-dashes and semicolons, kills the AI vocabulary, suppresses sycophancy and significance inflation.

### Changed

- 15:12:05 -0400 `aff2598`: `ma-skills-plugin` PROMPT.md and README scrubbed of em-dashes and prose semicolons.

## 2026-05-20

### Fixed

- 10:54:07 -0400 `d1abcc1`: `ma-skills-plugin` SKILL.md frontmatter parser now accepts multi-line scalars.

## 2026-05-19

### Added

- 18:07:35 -0400 `31ddf2f`: `ma-skills-plugin` phase 7. Registered in parent README. Final wrap.
- 18:03:38 -0400 `bd0f65f`: `ma-skills-plugin` phase 6. Manifest, PROMPT.md, README.md.
- 18:00:41 -0400 `e027017`: `ma-skills-plugin` phase 5. `Skill` tool handler (`list` / `info` / `read`).
- 17:57:47 -0400 `48e4bbb`: `ma-skills-plugin` phase 4. Prompt-fragment producer that emits the Level 1 skill catalog into the system prompt.
- 17:55:55 -0400 `184f8bc`: `ma-skills-plugin` phase 3. Skill discovery walker and `allowed-tools` support.
- 17:53:11 -0400 `8be9172`: `ma-skills-plugin` phase 2. SKILL.md parser and validator.
- 17:49:34 -0400 `7f5644e`: `ma-skills-plugin` phase 1. Foundation (types, jsonc reader, config).

## 2026-05-18

### Added

- 17:43:24 -0400 `bb77eae`: Initial commit. `ma-fetch-plugin` with the `Fetch` tool and a headless-browser backend (default: [obscura](https://github.com/h4ckf0r0day/obscura)).
