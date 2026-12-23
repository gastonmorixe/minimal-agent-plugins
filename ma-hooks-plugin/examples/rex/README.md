# Use the saved session title as a Rex block name

This optional hook runs when minimal-agent saves a title. It needs Bun and a
Rex CLI that supports `rex block rename -- <block> <title>` on `PATH`.

## Install

1. Review `rex-title.ts` and copy it to `$HOME/.agents/hooks/rex-title.ts`.
   Create the directory first if necessary.
2. Merge the `event.title.saved` entry from [hooks.json](hooks.json) into the
   `hooks` object in `~/.minimal-agent/hooks.json`. If the file does not exist,
   copy the example file there. User hooks run without a trust prompt.
3. Start minimal-agent inside the Rex block. Check `/hooks list` for
   `event.title.saved`. The next title save can rename that block.

Keep the `cd / &&` in the command. A hook starts in the project folder, and
Bun reads `tsconfig.json`, `bunfig.toml` and `.env` from the folder where it
starts. Without the `cd`, a hostile project can run its own code through the
`paths` in `tsconfig.json` or a `preload` in `bunfig.toml`, with no trust
prompt.

## Limits

A session resume does not emit `title.saved`, so only a new title save
updates Rex.

The script uses only the block ID in `REX_BLOCK`. It skips subagents, events
for another session, and empty titles. It does nothing if the block ID or
`rex` is absent. The script passes the title as one argument without a shell.
It ignores Rex errors and sets a two-second timeout. It does not restore the
old name. If several main sessions share a block, each can rename it.

Run `bun test ./rex-title.test.ts` here to test with a fake Rex CLI.
The tests use a separate `HOME` and `PATH` for each hook process.
