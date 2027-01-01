# Rex plugin

The plugin gives the title of the session to the pane in
[Rex](https://www.superlogical.com/rex/docs), a terminal. You then see in the
list of panes which agent does which task. At exit, the plugin sets the
previous name again.

It needs no setup. It operates only in the interactive REPL, directly in a Rex
pane. In all other cases it starts no program.

## Which title

The title comes from the event `title.saved` and, for a session that you
resume, from the session index. The plugin makes no title.

> **Note:** The title plugin is on by default in the REPL. It makes a title
> from your first prompt. Each person who sees your screen can read it in the
> pane name.

| To stop              | Do this                                                                             |
| -------------------- | ----------------------------------------------------------------------------------- |
| All automatic titles | Set `MINIMAL_AGENT_TITLE=0`                                                         |
| Only the pane name   | Set `"plugins": { "rex": { "enabled": false } }` in `~/.minimal-agent/config.jsonc` |

With no title, the name of the pane does not change. `enabled` is the only
setting. The default is `true`.

## Names that you gave

Before each change, the plugin reads the name of the pane. It writes only in
these two cases:

1. The name is a default of Rex: `shell`, or `Block` and the last 8 digits of
   the block id.
2. The plugin wrote the name.

Each other name is yours. It stays, also at exit. If you clear it, the pane
gets the next title.

## When the plugin does nothing

1. In a sub-agent, in print mode, in a pipe and in the web server.
2. In tmux, screen or zellij, because the pane is then possibly a different one.
3. If a different agent that runs now in the same pane already gave it a name.
   The plugin examines this again at the next title.
4. If it finds no `rex` program. It examines `REX_BIN_DIR`, then `PATH`. It
   ignores a path that is not absolute and a program that a project can supply
   (see "The search for `rex`").

A problem with `rex` never stops or delays the agent. Only debug log lines
tell you about it.

## The search for `rex`

A project must not select the program that runs here. The plugin ignores a
program, by its path or its real path, in these cases:

1. It is in a `node_modules` folder.
2. It is in the git repository of the folder where you start the agent. With no
   repository, it is in that folder. This does not apply if you start in your
   home folder or a parent of it.
3. It is below your home folder, in a git repository.

The `.git` of the home folder itself does not count.

Limit: a project with no `.git` is not known as a project if you start the
agent in your home folder, in a subfolder of the project or outside the
project. The plugin then ignores only the programs in its `node_modules`, or
below the start folder.

## Limits

1. Rex does not tell who set a name. If you name a pane `shell`, the plugin
   replaces that name. If you type exactly the title of the session, the
   plugin sets the previous name again at exit.
2. If you change the name in the short time between the read and the write of
   the plugin, your change is lost.
3. After SIGKILL, the title stays in the pane. The next agent in that pane
   repairs it.
4. At exit, the plugin waits for `rex` for 500 ms or less. If `rex` needs more
   time, the title stays as in item 3.
5. If `rex` tells the plugin that the block does not exist, the plugin changes
   no more titles in that process. At exit, it still tries to set the previous
   name.
6. After a crash of the agent, the cleanup of the terminal can wait for `rex`
   for 500 ms or less. This occurs if the plugin got the record of the pane
   before the prompt was ready, for example when you resume a session or after
   a different agent in that pane died. Bun does not call an `exit` listener that is added
   during the exit, so the plugin cannot move its work to the end.
7. In Rex, the name of a pane can hide the title that a program sets with
   OSC 2.

Do not use this plugin together with the example hook in
`ma-hooks-plugin/examples/rex/`. Both change the name of the pane, and the
hook does not keep your names.

## Files

| Path                         | Content                                  |
| ---------------------------- | ---------------------------------------- |
| `lib/rex-env.ts`             | The conditions, and the search for `rex` |
| `lib/rex-cli.ts`             | The calls of `rex`                       |
| `pane-title/controller.ts`   | The rule for names, and the queue        |
| `pane-title/record.ts`       | The record file                          |
| `pane-title/exit-restore.ts` | The work at exit                         |
| `pane-title/runtime.ts`      | The connection to the events             |
| `__fixtures__/fake-rex.ts`   | The fake `rex` for the tests             |

The record is `<agent home>/rex-plugin/<block uuid>.json`. It has the previous
name, the names that the plugin wrote, and the process that owns it. The
plugin removes it after it restored the name. The record of a pane that closed
can stay.

## Development

The CLI loads the plugins of the checkout next to it. Thus an agent that you
start from a checkout in a Rex pane renames that pane. To prevent this, start
it with no `REX_BLOCK`:

```sh
env -u REX_BLOCK bun run start
```

## Tests

The tests never start the real `rex`. Each test stops if the plugin could find
a program that is not the fake one.

```sh
bun test ma-rex-plugin
```
