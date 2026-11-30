# ma-jobs-plugin

The job service of minimal-agent (plugin id `ma-jobs`). It is the library
half of the design "promote any blocking tool call to the background"
(`minimal-agent-cli/research/background-promotion/PROPOSAL.md`, sections 8
and 9).

Status: phase 3a, library only. The manifest has no tools and no hooks, and
ships with `enabled: false`, so the loader skips it quietly. The core
`BackgroundPort` does not exist yet. `lib/types.ts` is a local copy of the
port types, to be replaced by `@minimal-agent/core/plugin-api/types/background`.

## What is in it

| module               | purpose                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `lib/model.ts`       | Branded ids, `Result`, the status union, `JobRecord` with a `spec` per kind                                  |
| `lib/types.ts`       | Local copy of the core port types (`AdoptRequest`, `JobCompletion`, `JobResultSink`, `JobsClient`)           |
| `lib/store.ts`       | `active.jsonl`, the append-only archive, `meta.json` (`nextSeq`, pinned `idsPerFile`), `<id>.result.json`    |
| `lib/log.ts`         | The log writer: open-append-close batches, rotation that keeps the head and the tail, the free disk floor    |
| `lib/supervise.ts`   | `superviseJob(spec, sinks)`: the one job host for process and in-process jobs                                |
| `lib/spawn-queue.ts` | The `queued` state: retry at each settle and a 1 s to 60 s backoff on `EAGAIN`, `EMFILE`, `ENFILE`, `ENOMEM` |
| `lib/reconcile.ts`   | Reconcile at start: a job of a dead harness is `lost`, a surviving group dies only on a start-time match     |
| `lib/service.ts`     | The record lifecycle: create (write-ahead), settle (writes `result.json`), post and archive                  |
| `lib/runner-core.ts` | The detached runner contract: spec in one env key, stdin JSONL ops, the sidecar                              |
| `lib/launch.ts`      | The harness side of the runner: start it, send ops, close stdin                                              |
| `bin/runner.ts`      | The detached host of `superviseJob`                                                                          |

## Package exports

```ts
import { superviseJob } from "ma-jobs-plugin/supervise"
import { JobStore, JobService, LogWriter } from "ma-jobs-plugin"
import type { JobCompletion } from "ma-jobs-plugin/types"
```

Other plugins must use these names, never a relative path into this
package.

## Storage

```
<sessions>/<sid>.jobs/meta.json            nextSeq and the pinned idsPerFile
<sessions>/<sid>.jobs/active.jsonl         running, queued and unposted jobs
<sessions>/<sid>.jobs/archive/<NNNN>.jsonl append-only, idsPerFile ids per file
<sessions>/<sid>.jobs/<id>.log             the log head (all of a small log)
<sessions>/<sid>.jobs/<id>.log.1|.log.2    the rolling tail segments
<sessions>/<sid>.jobs/<id>.status.json     the runner sidecar
<sessions>/<sid>.jobs/<id>.result.json     the durable result, written once
```

No count cap and no lifetime cap apply. Nothing deletes a `result.json`.

## Tests

```sh
bun test
```
