# file-lock plugin

Cooperative locking for concurrent agents in a shared worktree. When
two agent sessions edit the same file, the second one's `Edit`/`Write`
waits with exponential backoff up to 30s instead of clobbering.

## What it contributes

| Surface | Trigger      | Handler                   |
| ------- | ------------ | ------------------------- |
| Tool    | `LockStatus` | `handlers/lock_status.ts` |

Plus a transparent locking layer wired into the agent's `Edit`/`Write`
codepaths (NOT inside this plugin, lives in the agent core).

## How the lock works

`Edit`/`Write` to `/abs/path/foo.ts` atomically creates a sibling
`/abs/path/foo.ts.locked` containing:

```json
{
  "v": 1,
  "harness": "minimal-agent",
  "sessionId": "<agent session id>",
  "pid": 12345,
  "host": "devbox.local",
  "tool": "Edit",
  "callId": "toolu_01abc",
  "filePath": "/abs/path/foo.ts",
  "acquiredAt": "2026-05-10T05:45:30.000Z",
  "acquiredAtMs": 1778391930000,
  "token": "<random UUID>",
  "pidStartMs": 1778390000000
}
```

`callId`, `token` and `pidStartMs` are optional. `token` is unique for each
acquire. `pidStartMs` is the start time of the holder process, which tells a
live holder from a reused PID.

The lock is held only for the read-modify-write window (typically
<100ms). Released on success or failure. The next acquire breaks a stale lock.

A lock is stale when one of these is true. The limit is `staleAfterMs`
(default 5 minutes):

- Its PID on this host is dead, at any age.
- It is older than the limit, and its PID on this host is a different process
  now (a reused PID). Above the limit, a zombie also counts as a stopped process.
- It is older than the limit, and it is from another host or has no
  `pidStartMs` (an old record).
- Its file has only the cut start of a record, and is older than the limit.

Any other live holder on this host with a matching start time is never stale.

`Bash` calls bypass the locking convention. If you shell out (`bash -c 'sed -i ...'`,
`cat > file`), no lock is acquired and concurrent peers can race.

## `LockStatus` tool

Four actions, all addressed by file path:

- `list` (show all locks under cwd)
- `inspect path="/abs/path"` (one lock by path)
- `clear-stale` (remove the stale locks. It keeps a held lock, a recent empty
  or cut lock (`in-progress`), an old empty file (`empty`), a lock it cannot read
  (`unreadable`, for example a dangling symlink), and a file that is not a lock
  (`not-a-lock`))
- `clear path="/abs/path"` (force-remove one lock, UNSAFE. The result has a
  WARNING if the lock is held, in progress or empty. It refuses a file that is not a
  lock, a file that it cannot read, a symlink, a folder and a special file)

The `LockStatus` description tells the model when to reach for each action.

### Files that are not locks

A file of yours can have the lock name, for example `notes.locked` next to
`notes`. A file is a lock only when its content is one of these:

1. A lock record in exactly the form that this code writes or wrote: the same
   version, harness, keys, order, spaces and escapes, on one line. An old record
   with no `token` is included.
2. The start of such a record, cut at any byte.

All other content makes it a file of yours: for example a JSON file with one more
key, bytes that are not UTF-8, or a size above 256 KiB (such a file is not read).
A symlink, a folder or a pipe is never a lock. `Edit`, `Write`, `clear-stale` and
`clear` do not remove or change it, at any age. `list` and `inspect` show it as
`not a lock`, or as `unreadable` for a symlink, a folder, a pipe or a file with no
read permission. `Edit` and `Write` of `notes` fail at once until you move or
rename `notes.locked`.

An empty file can be a lock that a process is making, or a marker of yours
(`touch deploy.locked`). `Edit` and `Write` wait for it while it is recent. When it
is older than the limit, they fail at once and tell you what to do. They and
`clear-stale` never remove it.

> **Warning:** `clear` for one file removes an empty `.locked` file at any age.

### Old and new behavior

The first seven rows are about `clear-stale`.

| Case                                  | Before                       | Now                                  | Decision                        |
| ------------------------------------- | ---------------------------- | ------------------------------------ | ------------------------------- |
| Fresh empty or cut lock               | Removed                      | Kept (`in-progress`)                 | New                             |
| Old cut lock                          | Removed                      | Removed                              | Unchanged                       |
| Old empty file                        | Removed                      | Kept (`empty`)                       | New                             |
| A file that is not a lock             | Removed                      | Kept (`not-a-lock`)                  | New                             |
| Unreadable lock file                  | Removed                      | Kept (`unreadable`)                  | New                             |
| Live owner, lock older than the limit | Removed                      | Kept, if the record has `pidStartMs` | New                             |
| Reused PID                            | Removed only above the limit | Removed only above the limit         | Unchanged                       |
| Explicit `clear` on a lock in use     | Removed, WARNING if `held`   | Removed, WARNING in more cases       | Removal unchanged, warnings new |

The new `clear` warnings are for a lock of another host, a lock in progress, an
empty file, a live owner older than the limit, and a lock that changed. `clear` now refuses a
file that is not a lock, a file that it cannot read, a symlink, a folder and a
special file. Before, it removed them, except a folder.

Explicit `clear` on a lock in use stays unsafe. The owner can lose its
protection: another agent can take the lock while the owner still writes.

## Files

- `manifest.json`: tool declaration.
- `handlers/lock_status.ts`: tool entry point.
- `cli.ts`: outside-the-agent inspection (`bun run cli.ts list`).
- `PROMPT.md`: the shell-write rule for the model (a shell write gets no lock).

## Disabling

- `plugins["file-lock"].enabled = false` in `~/.minimal-agent/config.jsonc`.
- `MINIMAL_AGENT_FILE_LOCK_DISABLED=1` for one-off invocations.

When disabled, both the lock acquisition AND the `LockStatus` tool are
inactive. You won't see lock-related behavior at all.
