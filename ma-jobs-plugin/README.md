# ma-jobs-plugin

The job service of minimal-agent (plugin id `ma-jobs`). It is the library
half of the design "promote any blocking tool call to the background"
(`minimal-agent-cli/research/background-promotion/PROPOSAL.md`, sections 8
and 9).

Status: phase 3a. The library is done, and the generic job tools are
declared. The manifest has four tools (`JobStatus`, `JobOutput`, `JobStop`,
`JobWait`), no hooks, and ships with `enabled: false`, so the loader skips
it. `ma-background-plugin` still owns the old tool names, and the core wiring
is not done. The core `BackgroundPort` does not exist yet. `lib/types.ts` is
a local copy of the port types, to be replaced by
`@minimal-agent/core/plugin-api/types/background`.

## What is in it

| module                | purpose                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------ |
| `lib/model.ts`        | Branded ids, `Result`, the status union, `JobRecord` with a `spec` per kind                                  |
| `lib/types.ts`        | Local copy of the core port types (`AdoptRequest`, `JobCompletion`, `JobResultSink`, `JobsClient`)           |
| `lib/store.ts`        | `active.jsonl`, the append-only archive, `meta.json` (`nextSeq`, pinned `idsPerFile`), `<id>.result.json`    |
| `lib/log.ts`          | The log writer: open-append-close batches, rotation that keeps the head and the tail, the free disk floor    |
| `lib/supervise.ts`    | `superviseJob(spec, sinks)`: the one job host for process and in-process jobs                                |
| `lib/spawn-queue.ts`  | The `queued` state: retry at each settle and a 1 s to 60 s backoff on `EAGAIN`, `EMFILE`, `ENFILE`, `ENOMEM` |
| `lib/reconcile.ts`    | Reconcile at start: a job of a dead harness is `lost`, a surviving group dies only on a start-time match     |
| `lib/service.ts`      | The record lifecycle: create (write-ahead), settle (writes `result.json`), post and archive                  |
| `lib/runner-core.ts`  | The detached runner contract: spec in one env key, stdin JSONL ops, the sidecar                              |
| `lib/launch.ts`       | The harness side of the runner: start it, send ops, close stdin                                              |
| `bin/runner.ts`       | The detached host of `superviseJob`                                                                          |
| `lib/job-registry.ts` | `JobRegistry`: the live stop functions by job id. `JobStop` and `JobWait` read it                            |
| `lib/runtime.ts`      | `JobsRuntime`: service, registry, spawn queue and read budget per session. The wiring sets it                |
| `lib/attachment.ts`   | `renderJobsAttachment`: the pure `<ma::agent::jobs>` text, 2_048 bytes, newest first, "+N more"              |
| `lib/log-select.ts`   | Pick lines (head, tail, range, grep, since cursor), clip markers to `job-clip`, `neutralize` job text        |
| `lib/view.ts`         | Plain text rows and status words of a job record                                                             |
| `handlers/job_*.ts`   | The four tool handlers                                                                                       |

## Tools

All four work on any job (a Bash command, a promoted `Grep` call, and so on).
They read the store of the session and the `JobRegistry`. A job that is not
in the registry (another process) can be read, but not stopped.

| tool        | input                                                                             | result                                                                       |
| ----------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `JobStatus` | `id?`, `limit?`                                                                   | One job, or the open jobs first, then the last finished ones (numeric order) |
| `JobOutput` | `id`, `tail?`, `head?`, `offset?`, `limit?`, `grep?`, `since?`, `raw?`, `result?` | Part of the log (64_000 bytes at most), or the stored final result           |
| `JobStop`   | `id` (or `all`), `reason?`                                                        | Stops a running job, cancels a queued job, tells when a job already ended    |
| `JobWait`   | `id`, `timeoutMs?` (default 10 minutes)                                           | The final result, or a note that the job goes on after a timeout or an abort |

`BackgroundStatus`, `BackgroundLogs` and `BackgroundStop` are manifest
`aliases` of `JobStatus`, `JobOutput` and `JobStop`. The manifest declares two
sideband kinds: `jobs` (the attachment) and `job-clip` (a clipped log gap).
`renderJobsAttachment` is not a turn attachment yet.

Wiring that remains: build a `JobsRuntime` per session and call
`setJobsRuntime`, track each live job in the registry, give the attachment to a
turn attachment handler, replace `lib/types.ts` with the core port types, move
the old names from `ma-background-plugin`, and set `enabled` to true.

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
