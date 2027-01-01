# ma-terminal-plugin

Shows the status of the agent in the terminal (manifest id `terminal`). With
many tabs open, you see which agent works, which one waits for you, and which
one completed its work or has an error.

- The plugin sends OSC 7501 (program status), OSC 9;4 (progress bar), OSC 0
  (title) and OSC 7 (directory). Where the terminal does not support program
  status, it can also send a notification.
- It operates only in the REPL of the CLI. Print mode, pipes, the web server
  and sub-agents send no sequence.
- It has no code for one specific terminal application. It does not need
  another plugin.
- The CLI examines and sends each sequence, and resets the terminal at exit.
  See "`ctx.terminal` for other plugins".

## What the terminal shows

| State     | When                                                                                   | Text                                                                           |
| --------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `working` | From the start of a turn to its end, also when the model only thinks                   | `Working`                                                                      |
| `working` | The turn ended, but sub-agents or background jobs run, and their end starts a new turn | `Waiting for 2 background tasks`                                               |
| `blocked` | The agent needs you                                                                    | `Needs your answer`, `Needs your approval`, `Needs you to log in`, `Needs you` |
| `done`    | The turn has a clean end                                                               | `Finished`                                                                     |
| `error`   | The turn stopped with an error, or its reply is not complete                           | `Stopped with an error` and three more texts                                   |
| `idle`    | No result to show, or you stopped the turn                                             | `Ready`, `Turn ended`                                                          |

- In a terminal that supports program status, `done` and `error` stay until you
  type or submit a line. In other terminals, the progress bar shows `error`, but
  some terminals hide the bar after about 15 s. The bar does not show `done`.
- After a turn, `working` stays for 1.5 s, and then the result shows. Thus two
  turns in sequence show no gap. After a stop by the user, the time is 250 ms.
- The count of background tasks comes from `ma-sub-agents-plugin` and
  `ma-background-plugin`. A job with a time limit of more than 1 hour, or with no
  limit, does not count: it is usually a server. Then the end of the turn shows.
- The texts are fixed. They never contain a prompt, a path or an error text.
- `Turn ended` is a neutral end. The plugin shows it when core does not tell
  if the turn completed its work: with an older core, or when a completed turn
  has no stop reason.

The progress bar is for terminals that do not support program status. The
plugin sends it again each 5 s while the agent works or waits, because some
terminals hide a bar after 15 s. This timer uses only the state, not the output
of the model. When the agent is at rest, no timer runs.

| Terminal                                   | Bar with `signal: "auto"`                            |
| ------------------------------------------ | ---------------------------------------------------- |
| It answers the OSC 7501 query              | No, the program status is sufficient                 |
| tmux                                       | Yes, with values that alternate                      |
| Ghostty, iTerm2, kitty, xterm.js (VS Code) | Yes                                                  |
| Windows Terminal, not through tmux or SSH  | Yes                                                  |
| Other                                      | No. WezTerm can show this sequence as a notification |

## Notifications

A terminal that supports program status makes its own notifications. The plugin
then sends none, so one event never gives two. In other terminals, the plugin
sends a notification when the agent needs you, completed its work or stopped
with an error:

| Terminal                                       | Form    | Delay for `blocked` and `error` | Delay for `done` |
| ---------------------------------------------- | ------- | ------------------------------: | ---------------: |
| It answers the OSC 7501 query                  | None    |                                 |                  |
| kitty before 0.50.0                            | OSC 99  |                             6 s |              6 s |
| Ghostty                                        | OSC 777 |                             6 s |              6 s |
| WezTerm                                        | OSC 777 |                             6 s |             60 s |
| iTerm2 before 3.7.5                            | OSC 9   |                             6 s |             60 s |
| tmux, VS Code, Windows Terminal, and all other | None    |                                 |                  |

- No notification goes out before the terminal answered the query, or before
  the limit of 2 s for the answer. A late answer also stops the notifications.
- If you type or submit a line before the end of the delay, no notification
  comes for that result.
- A question gives a notification if you do not answer it before the end of the
  delay. Other keys in the question dialog, for example the arrow keys, do not
  stop it. Thus iTerm2 and WezTerm can notify while you read the question.
- Each result and each question gives a maximum of one notification.
- The text is `Minimal Agent, <agent name>` and the text of the status, for
  example `Needs your answer`. It never contains the session title, a path or
  an error text.
- To stop the notifications, set `notifications` to `"off"`.

## Directory

The plugin tells the terminal the directory of the agent, at the start and when
a `cd` of the agent changes it. Some terminals use it to open a new tab in the
same directory. At exit, the CLI sends the start directory again. The plugin
sends no directory that has a control character or a character that changes the
text direction. If the start directory has one, the plugin sends no directory.

iTerm2 reads this signal as a new shell prompt, and then removes `idle`,
`working` and `blocked`. So the CLI sends the present status again directly
after each directory. It does not send `done` or `error` again: they stay, and a
second record can cause a second notification.

> **Privacy:** this signal contains the full path and the name of your computer.
> A terminal can show them, for example in the title of a tab or a window.
> `title: false` does not stop it. Only `enabled: false` stops it.

## Title

The title is `<session title> · <agent name>`. With no session title, it is
`<agent name> · <folder>`. It shows in the tab and in the window: in iTerm2, OSC 2
changes only the window, and OSC 0 changes both.

At exit, both titles come back in a terminal with a title stack, for example
iTerm2. In a terminal without one, the CLI sends only an empty title, and the
shell sets its title again. See "Known limits".

The session title comes from `ma-title-plugin`. That plugin is on by default in
the REPL, and it makes the title from your first prompt. So a short form of
your first prompt shows in the tab. To stop this, do one of these steps:

1. Set `MINIMAL_AGENT_TITLE=0`. Then no title is made from the prompt.
2. Set `title` to `false` in the settings below. Then this plugin does not
   change the title of the tab.

If you share the screen, `title: false` is not sufficient: the terminal still
gets the directory (see "Directory"). Set `enabled` to `false` to stop both.

## Settings

File `~/.minimal-agent/config.jsonc`:

```jsonc
{
  "plugins": {
    "terminal": {
      "enabled": true,
      "signal": "auto",
      "title": true,
      "notifications": "auto"
    }
  }
}
```

| Name            | Default  | Values                       | Description                                                                                                   |
| --------------- | -------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `enabled`       | `true`   | boolean                      | `false`: the plugin does not load. Only this setting stops the directory signal                               |
| `signal`        | `"auto"` | `auto`, `status`, `progress` | See below                                                                                                     |
| `title`         | `true`   | boolean                      | Show the session title and the agent name in the tab                                                          |
| `notifications` | `"auto"` | `auto`, `off`                | `auto`: send a notification only if the terminal does not support program status. `off`: send no notification |

- `auto`: program status, and also the progress bar where the terminal does not
  support program status.
- `status`: program status only. The plugin sends no query to the terminal, and
  thus no notification.
- `progress`: the progress bar only, also in a terminal that is not known.

The plugin reads the settings one time, at the start. A bad value gives the
default and one warning. A bad file gives all defaults and one warning.
`MINIMAL_AGENT_CONFIG` can give a different file.

## Known limits

1. **A false `done`.** A provider can say `tool_use` and send no tool call. That
   looks the same as a tool that ended the run, so the terminal shows `done`.
   The transcript has a warning.
2. **A slow formatter.** The work ends before the text formatter ends. If the
   formatter needs more time than the 1.5 s above, `done` can show while the
   reply still prints, or before the next prompt of the queue starts. An
   `error` can show before the agent repairs a full context.
3. **SIGKILL.** The program cannot send a reset. The terminal removes `working`
   when the process ends or at the next shell prompt.
4. **A terminal that is not known.** With no program status and no known name,
   it shows no bar. Set `signal` to `"progress"` if it supports OSC 9;4.
5. **Notifications.** No test confirmed how each terminal shows them, or the
   name that WezTerm gives. With a different name, WezTerm gets none.
6. **A prompt that joins a scheduled turn.** You submit a prompt while a turn
   runs and a `cron:` turn waits in the queue before it. Your prompt can then
   join the `cron:` turn. If that turn has a clean end, the terminal does not
   show it. It shows the result of the turn before it: an old `error`, possibly
   with a notification, or `Ready` if you stopped that turn. The transcript
   shows the correct result.
7. **An old error with `signal: "progress"`.** If a session crashed with a
   different setting, its `error` can stay in the tab until you press a key there.
   With `progress`, the plugin sends no program status, so it also removes none.
8. **The title after exit.** WezTerm, Windows Terminal, VS Code and the Ghostty
   app do not save the title. There, the title is empty after exit, until the
   shell sets it again. In WezTerm, a tab title that the shell set only one time
   with OSC 1 stays lost.

## `ctx.terminal` for other plugins

`ctx.terminal` is a field of the `ui.setup` context of the CLI. It is the one
way for a plugin to send a control sequence to the terminal. It is absent in an
older CLI and for a plugin with no `ui:osc:` permission.

```ts
export default function setup(ctx) {
  const slot = ctx.terminal?.claim(9)
  slot?.write("4;3;0")
  const stop = ctx.terminal?.onProbe((probe) => {
    // { settled: true, name: "ghostty 1.3.0", status: null }
  })
}
```

| Call                      | Result                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `claim(code, { crash? })` | A slot, or `null`: no permission, a code that is not known, or a code of another plugin                                            |
| `slot.write(payload)`     | `true`, or `false` if the host did not accept the payload                                                                          |
| `slot.release()`          | Sends the reset of the code and frees it                                                                                           |
| `onProbe(listener)`       | Asks for the name of the terminal and its OSC 7501 support. The listener can run more than one time, or never. The result stops it |

Give only the payload. The CLI adds `ESC ] <code> ;` and the end of the
sequence. The manifest must have the permission `ui:osc:<code>` for each code.

| Code | Type  | Payload                                                                         | Reset at exit                         |
| ---: | ----- | ------------------------------------------------------------------------------- | ------------------------------------- |
|    0 | state | The title of the tab and the window, not empty                                  | An empty title, then the saved titles |
|    2 | state | The title of the window, not empty                                              | An empty title, then the saved title  |
|    7 | state | `file://HOST/PATH`, percent-encoded                                             | The first payload of the slot         |
|    9 | state | `4;STATE;PERCENT`, with a state from 0 to 4 and a percent from 0 to 100         | `4;0;0`                               |
|    9 | event | A notification text that starts with a letter                                   | None                                  |
|   99 | event | `i=ID:d=0:e=1:o=unfocused:p=title;BASE64`. `d` can be `1` and `p` can be `body` | None                                  |
|  777 | event | `notify;TITLE;BODY`, with no other `;`                                          | None                                  |
| 7501 | state | `state=STATE`, then `:key=value` pairs. `msg` and `title` are base64            | `state=clear`                         |

- A **state** stays true. Before the editor starts, the CLI keeps the last
  state of each slot, and sends it when the editor starts. After a stop of the
  process (SIGCONT), it sends the states again, but not `done` or `error`.
- After each payload of code 7, the CLI sends the last state of code 7501 again,
  but not `done` or `error`.
- Codes 0 and 2 set the same title. So a plugin that claims one of them owns both.
  Only a terminal with a title stack has a saved title. In all other terminals,
  the title stays empty until the shell sets it.
- An **event** is true one time. Before the editor starts, `write` gives
  `false`, and the event is lost.
- A payload can have no control character. Codes 0, 2, 9 and 777 can have no
  character that changes the text direction. The full sequence has a maximum of
  4,096 bytes.
- In code 7501, a key can occur only one time. The decoded `msg` has a maximum
  of 2,048 bytes, and the decoded `title` a maximum of 192 bytes.
- `crash` is a payload that the CLI sends after a crash. Only code 7501 can have
  one.
- A payload that is not correct gives `false` and one warning for each plugin.
  It never throws.

These checks prevent errors. They are not a security boundary, because a plugin
runs in the process of the agent.

**Claim order.** Each code has one owner: the first plugin that claims it. The
load order is project, user, embedded. So a plugin in your user folder that
claims code 0, 2, 7 or 7501 replaces this plugin for that code. This plugin then
continues with its other codes.

## Files

| Path                                                         | Content                                                                                |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `lib/machine.ts`, `lib/end-state.ts`                         | The state machine. Pure, with no timer and no bus                                      |
| `lib/encode.ts`, `lib/text.ts`, `lib/title.ts`, `lib/bar.ts` | Pure encoders and rules                                                                |
| `lib/notify.ts`, `lib/directory.ts`                          | Pure: the notification rules and encoders, and the encoder of OSC 7                    |
| `lib/runtime.ts`                                             | The slots, the timers, the title, the directory and the notifications                  |
| `lib/runtime-holder.ts`                                      | The one runtime that `ui/setup.ts` and the handlers share                              |
| `handlers/`                                                  | One file for each event. Each one calls the state machine before it waits for anything |
| `__fixtures__/`                                              | The test bench: the real bus, a manual clock and a fake terminal                       |
