# ma-jobs-plugin

The job service of minimal-agent (plugin id `ma-jobs`). It is the library
half of the design "promote any blocking tool call to the background"
(`minimal-agent-cli/research/background-promotion/PROPOSAL.md`, sections 8
and 9).

Status: phase 3a. The library, the generic job tools and the background
port provider are done. The manifest has four tools (`JobStatus`,
`JobOutput`, `JobStop`, `JobWait`), the provider entry
`headless.backgroundPort` (`./lib/provider.ts`), no hooks, and ships with
`enabled: false`, so the loader skips it. It turns on in phase 3b, when Bash
is promotable and the hosts deliver job results. `ma-background-plugin`
still owns the old tool names. `lib/types.ts` re-exports the port types of
`@minimal-agent/core/plugin-api/types/background`.

## What is in it

| module                | purpose                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `lib/model.ts`        | Branded ids, `Result`, the status union, `JobRecord` with a `spec` per kind                                    |
| `lib/types.ts`        | Re-exports of the core port types (`AdoptRequest`, `JobCompletion`, `JobResultSink`, `JobsClient`)             |
| `lib/config.ts`       | `plugins["ma-jobs"]`: the job timeout (`tools.<T>`, then manifest, then `defaults`, then 10 minutes)           |
| `lib/provider.ts`     | The `BackgroundProviderFactory`: `adopt` (write-ahead record, deadline, handle, post), `JobsClient`, reconcile |
| `lib/store.ts`        | `active.jsonl`, the append-only archive, `meta.json` (`nextSeq`, pinned `idsPerFile`), `<id>.result.json`      |
| `lib/log.ts`          | The log writer: open-append-close batches, rotation that keeps the head and the tail, the free disk floor      |
| `lib/supervise.ts`    | `superviseJob(spec, sinks)`: the one job host for process and in-process jobs                                  |
| `lib/spawn-queue.ts`  | The `queued` state: retry at each settle and a 1 s to 60 s backoff on `EAGAIN`, `EMFILE`, `ENFILE`, `ENOMEM`   |
| `lib/reconcile.ts`    | Reconcile at start: a job of a dead harness is `lost`, a surviving group dies only on a start-time match       |
| `lib/service.ts`      | The record lifecycle: create (write-ahead), settle (writes `result.json`), post and archive                    |
| `lib/runner-core.ts`  | The detached runner contract: spec in one env key, stdin JSONL ops, the sidecar                                |
| `lib/launch.ts`       | The harness side of the runner: start it, send ops, close stdin                                                |
| `bin/runner.ts`       | The detached host of `superviseJob`                                                                            |
| `lib/job-registry.ts` | `JobRegistry`: the live stop functions by job id. `JobStop` and `JobWait` read it                              |
| `lib/runtime.ts`      | `JobsRuntime`: service, registry, spawn queue and read budget per session. The wiring sets it                  |
| `lib/attachment.ts`   | `renderJobsAttachment`: the pure `<ma::agent::jobs>` text, 2_048 bytes, newest first, "+N more"                |
| `lib/log-select.ts`   | Pick lines (head, tail, range, grep, since cursor), clip markers to `job-clip`, `neutralize` job text          |
| `lib/view.ts`         | Plain text rows and status words of a job record                                                               |
| `handlers/job_*.ts`   | The four tool handlers                                                                                         |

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

## Background port

Core calls the default export of `lib/provider.ts` once per session. It
reconciles the active records (a job of a dead harness is `lost`) and posts
each terminal one. `port.adopt(req)` writes the job record before it
returns, tracks the live handle in the `JobRegistry`, aborts the call with
`timeout` at the job timeout, and gives the handle text
(`req.describeHandle()` when set). When `req.pending` settles, it posts the
`JobCompletion` to `ctx.agent.jobResults` and archives the job on the
answers `accepted`, `duplicate` and `orphan`. On `retry` (core could not
write the result) the job stays active: a retry beat every 5 s and the next
settle post it again. A sink that throws keeps the job active for the next
reconcile. `dispose()` (session close) stops the retry beat.
`jobs` is the `JobsClient`: `start` runs a detached runner through the spawn
queue, `status`, `stop` and `list` read the store and the registry.

Wiring that remains (phase 3b): give the attachment to a turn attachment
handler, move the old names from `ma-background-plugin`, and set `enabled`
to true.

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
