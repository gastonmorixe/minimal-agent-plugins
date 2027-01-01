/**
 * Service Layer: the orchestration the tool handlers and heartbeat share.
 *
 * `spawnAgent` ties together the store (Repository), the guard (policy), the
 * spawn-plan (Strategy), and the spawn shell (injected OS) into one
 * application operation, returning a {@link Result}. All collaborators are
 * injected ({@link ServiceDeps}) so the orchestration is unit-testable with a
 * fake launcher and no real process. Tool handlers are thin wrappers that
 * build real deps and render the outcome.
 *
 * @module sub-agents/lib/service
 */

import { budgetEnv } from "./budget-warning.ts"
import { approvalFailureText } from "./error-text.ts"
import { DEFAULT_POLICY, evaluateSpawnGuard, type GuardPolicy } from "./guard.ts"
import type { HostPolicySnapshot, StartupProfile } from "./host-types.ts"
import {
  inheritSummary,
  needsProviderDerive,
  parseSubagentUnclampedToolsEnv,
  stripProviderSpecific,
} from "./inherit-summary.ts"
import { loginSavePid } from "./login-save.ts"
import { initReaderCursor, mailboxPathFor } from "./mailbox.ts"
import { clampMode } from "./mode-clamp.ts"
import { waitForOldProcess } from "./old-process.ts"
import { profilePathFor, writeStartupProfile } from "./profile-io.ts"
import { type PromptRender, renderResultProtocol } from "./prompts.ts"
import {
  archiveRunFiles,
  type RunFileOps,
  restoreRunFiles,
  restoreSentinel,
  takeSentinel,
} from "./run-files.ts"
import {
  ENV_EXPECT_ARTIFACTS,
  ENV_RESULT_PATH,
  launchWorker,
  type SpawnDeps,
  streamPathFor,
} from "./spawn.ts"
import { buildSpawnPlan } from "./spawn-plan.ts"
import { credentialFallbackText, ENV_CREDENTIAL_NAME, findKnownStale } from "./stale-credential.ts"
import { type SubagentStore } from "./store.ts"
import { type Effect, spendOf, terminalEffects } from "./supervisor.ts"
import { childControlOrNone } from "./target-control-lead.ts"
import {
  type LeadThinkingPolicy,
  resolveSubagentThinkingHistoryOverride,
} from "./thinking-policy.ts"
import { clampTools } from "./tool-clamp.ts"
import {
  type EndSpend,
  err,
  type Isolation,
  isActive,
  ok,
  type Result,
  type SessionId,
  type SubagentRecord,
  type SubagentStatus,
  sessionId,
  ZERO_PROGRESS,
} from "./types.ts"
import { normalizeExpectArtifacts } from "./validate.ts"

/** A resolved worker definition (from the library) the service folds into a spawn. */
export interface WorkerDefinition {
  readonly name: string
  readonly systemPrompt?: string
  /**
   * Abstract capability tier for this specialist, NOT a vendor SKU. The host
   * (via a provider's recommendation, see Phase G) or the lead maps a role to a
   * concrete model. Built-in specialists set this and leave {@link model}
   * unset so the plugin stays model-agnostic.
   */
  readonly role?: SubagentRole
  /**
   * Concrete model id. Normally UNSET for built-in specialists (they carry a
   * {@link role} instead). Present only when a definition genuinely must pin a
   * model. An unset model falls back to the lead's model (see `handler-deps`).
   */
  readonly model?: string
  /** Optional reasoning effort. Normally unset: the resolved model's own default applies. */
  readonly effort?: string
  readonly isolation?: Isolation
  readonly color?: string
  readonly budget?: SubagentRecord["budget"]
  /**
   * Optional role tool allow-list (narrowed against the lead's tools via
   * `clampTools` on `fresh` isolation; omitted on `fork` to preserve KV cache).
   */
  readonly tools?: readonly string[]
  /**
   * Operating mode the worker boots in (e.g. `"ask"` to deny Edit/Write at
   * dispatch, `"none"` for an unrestricted writer). READ-ONLY specialists
   * (explorer, planner, reviewer, log-miner) set `"ask"` so the harness refuses
   * mutating tools even though the prompt also tells them not to edit: defense
   * in depth, not prompt-only. Implementers (worker, integrator) leave this
   * unset and the service defaults them to `"none"` (writable). The mode id must
   * match a loaded mode plugin; an unknown id is a silent no-op (the worker runs
   * unrestricted), so only reference modes that ship.
   */
  readonly mode?: string
}

/**
 * Abstract worker capability tiers, decoupled from any provider/model. A
 * provider (Phase G) maps these to concrete models + settings; until then they
 * are descriptive and the worker inherits the lead's model.
 *
 * - `scout`: fast, cheap-leaning, bounded read/search work.
 * - `balanced`: general implementation / planning.
 * - `deep`: heavier reasoning — review, forensic log mining, hard problems.
 */
export type SubagentRole = "scout" | "balanced" | "deep"

/** What the model asked for (already shape-validated by the handler). */
export interface SpawnRequest {
  readonly task: string
  /** A named definition to specialize the worker, or undefined for inline. */
  readonly agent?: string
  /** Inline system prompt (used when `agent` is omitted). */
  readonly system?: string
  readonly model?: string
  readonly effort?: string
  readonly isolation?: Isolation
  readonly label?: string
  readonly budget?: SubagentRecord["budget"]
  /** Link this worker to a tasks-plugin todo; the supervisor ticks it on finish. */
  readonly taskId?: string
  /**
   * Absolute paths this worker MUST produce to count as `done`. When set, the
   * supervisor refuses to mark the worker done unless every path exists and is
   * non-empty; any missing one forces `incomplete` (FIX 4). Lets the lead make
   * "this delegation must produce findings.md" a system-enforced contract rather
   * than a thing it has to remember to check.
   */
  readonly expectArtifacts?: readonly string[]
  /**
   * A credential name for this worker only. It wins over the inherited lead
   * credential and the service never drops it. The `SpawnAgent` tool does not
   * give it: only a direct caller of {@link spawnAgent} can set it.
   */
  readonly credentialName?: string
}

/** Everything the service needs, injected for testability. */
export interface ServiceDeps {
  readonly store: SubagentStore
  readonly spawnDeps: SpawnDeps
  /** How to invoke the agent, e.g. `[execPath, entry]`. */
  readonly agentBin: readonly string[]
  /** The lead session id (this process). */
  readonly leadSid: SessionId
  /** This process's nesting depth (0 for the lead). */
  readonly depth: number
  readonly cwd: string
  /** Sessions directory (where child `.jsonl` / `.log` / `.result.json` live). */
  readonly sessionsDir: string
  /** Default model when neither request nor definition specifies one. */
  readonly defaultModel: string
  /**
   * The lead's own `MINIMAL_AGENT_DISABLE_PLUGINS` value (raw, comma-separated),
   * if set. Used ONLY when no startup profile is passed (SPEC R11 off, or an
   * older core): the plan then unions it with the worker-only disables in the
   * env, as before. With a profile the lead's disables ride in the profile.
   */
  readonly disabledPlugins?: string
  /** Mint a fresh child session id (uuid). Injected for determinism in tests. */
  readonly newSid: () => string
  readonly now: () => Date
  /** The abort of the tool call. It ends the wait of {@link resumeAgent} for the old process. */
  readonly signal?: AbortSignal
  /** Render a prompt file of this plugin (from `ctx.prompts.render`). */
  readonly renderPrompt: PromptRender
  /** Resolve a named definition, or undefined. Injected (library discovery). */
  readonly resolveDefinition?: (name: string) => WorkerDefinition | undefined
  /**
   * Resolve the ACTIVE provider's recommended model + settings for an abstract
   * role (`scout`/`balanced`/`deep`), or `undefined` when the provider offers
   * none. Injected from `ctx.recommendSubagentModels` so the plugin maps a
   * specialist's role → concrete model WITHOUT importing the registry or any
   * provider. When absent/undefined the worker falls back to `defaultModel`
   * (the lead's own model).
   */
  readonly recommendForRole?: (role: string) => { modelId: string; effort?: string } | undefined
  /**
   * Resolve the provider id that owns a given model id (e.g. `"deepseek-v4-pro"`
   * → `"opencode"`). Injected at the host level so the plugin stays model- and
   * provider-agnostic. When the model is not in the registry, returns `undefined`
   * and the model flag is still passed — the child will fail at boot and surface
   * the real error (same as today for an unknown model).
   */
  readonly resolveProvider?: (modelId: string) => string | undefined
  /**
   * Reasoning-effort levels the resolved worker model accepts (e.g.
   * `["medium","high","max"]`). When set and the spawn names an `effort`
   * outside this list, {@link spawnAgent} fails with a teaching error
   * instead of launching a child that dies at boot.
   *
   * - `undefined` → unknown capabilities: pass EXPLICIT effort through
   *   (forward-compatible), but do NOT inherit {@link defaultEffort}.
   * - `[]` → known: model does not support reasoning effort. Refuse explicit
   *   effort; never inherit lead effort.
   */
  readonly effortLevelsForModel?: (modelId: string) => readonly string[] | undefined
  /**
   * Lead's resolved reasoning effort (from its CLI/env/config). When the spawn
   * request omits `effort`, the worker inherits this so it matches the lead's
   * wire effort — BUT only when it is supported by the worker model (validated
   * via {@link effortLevelsForModel}). When unsupported or unknown, effort is
   * omitted and the spawn plan scrubs `MINIMAL_AGENT_EFFORT` so the lead's
   * published env cannot kill the child at boot.
   */
  readonly defaultEffort?: string
  /**
   * Lead's `--credential-name` (named multi-account auth). Passed through to
   * the child so dual ChatGPT OAuth entries keep the same account as the lead.
   * When the worker uses a *different* provider than the lead, this is omitted
   * (credential names are provider-local).
   */
  readonly defaultCredentialName?: string
  /**
   * Lead's live provider id (from `queryModelInfo`). Used with
   * {@link defaultCredentialName} to decide whether the named credential
   * still applies to the resolved worker provider.
   */
  readonly leadProvider?: string
  readonly policy?: GuardPolicy
  /** File moves of a continue (archive of the old stream and log). Default: real fs. */
  readonly runFileOps?: RunFileOps
  /**
   * The lead's live mode + tool policy (host `ctx.queryHostPolicy`). Read at
   * spawn time for the mode clamp (SPEC R7) and the tool clamp (SPEC R6).
   * Absent or returning undefined (older core, SPEC T8): best effort, see
   * {@link leadModeEnv}; tools come from the startup profile when present.
   */
  readonly queryHostPolicy?: () => HostPolicySnapshot | undefined
  /**
   * The lead's `MINIMAL_AGENT_MODE` env value. Used only when there is no
   * policy snapshot (older core): a restricted lead never spawns a wider worker.
   */
  readonly leadModeEnv?: string
  /**
   * Fallback `MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS` env value. Used when the
   * startup profile omits `subagentUnclampedTools`.
   */
  readonly unclampedToolsEnv?: string
  /**
   * The lead's startup profile and its file (host `ctx.startupProfile`, SPEC
   * 4.5). Absent or undefined (older core, SPEC T8): no `--startup-profile`.
   */
  readonly startupProfile?: () => { path: string; profile: StartupProfile } | undefined
  /** Fallback lead `thinkingHistory` from CLI/env when startup profile omits it. */
  readonly leadThinkingHistory?: "strip" | "keep"
  /** Read the lead session's latest `thinking_policy` record. Injected for tests. */
  readonly readLeadThinkingPolicy?: (
    leadSid: string,
    sessionsDir: string,
  ) => LeadThinkingPolicy | undefined
  /** SPEC R11 switch (env `MINIMAL_AGENT_SUBAGENT_INHERIT`). False drops the profile only. Default true. */
  readonly inherit?: boolean
  /** Write a derived profile (SPEC 6.4). Injected for tests. Default {@link writeStartupProfile}. */
  readonly writeProfile?: (path: string, profile: StartupProfile) => void
  /** Diagnostic warning sink (host `ctx.log.warn`). Optional. */
  readonly warn?: (msg: string) => void
  /**
   * Optional HookBus chain emit (host `ctx.emitChain`). Used for
   * `subagent.willSpawn` external veto/rewrite after the in-plugin guard.
   */
  readonly emitChain?: <T>(
    channel: string,
    payload: T,
  ) => Promise<{
    payload: T
    halted: boolean
    reason?: string
    failed?: boolean
    failure?: { label?: string; detail: string }
  }>
}

/**
 * The SpawnAgent tool_result text of a `subagent.willSpawn` deny. The plugin
 * reason wins. A failClosed listener failure (no reason) names the failed
 * approval hook, so the model sees why the spawn was blocked.
 */
export function spawnBlockedText(reason: string | undefined, failure: unknown): string {
  const trimmed = reason?.trim()
  if (trimmed) return trimmed
  const failed = approvalFailureText(failure)
  return failed !== undefined
    ? `Sub-agent spawn blocked by lifecycle policy hook (${failed}).`
    : "Sub-agent spawn blocked by lifecycle policy hook."
}

/** Count active + total workers for the guard. */
function counts(records: readonly SubagentRecord[]): { active: number; total: number } {
  let active = 0
  for (const r of records) if (isActive(r.status)) active++
  return { active, total: records.length }
}

/**
 * Spawn one worker. Self-enforces the guard, builds the plan, launches the
 * process, persists the handle. Returns the created record or a reason.
 */
export async function spawnAgent(
  req: SpawnRequest,
  deps: ServiceDeps,
): Promise<Result<SubagentRecord>> {
  const task = req.task?.trim() ?? ""
  if (task.length === 0) return err("task is required")

  const def = req.agent ? deps.resolveDefinition?.(req.agent) : undefined
  if (req.agent && !def) return err(`unknown sub-agent type "${req.agent}"`)

  const type = req.agent ?? "inline"
  const label = (req.label ?? def?.name ?? type).trim()
  // Model precedence (model/provider-agnostic): explicit per-spawn `model` →
  // a definition's explicit `model` → the ACTIVE provider's recommendation for
  // the definition's abstract ROLE → the lead's own model (`defaultModel`).
  //
  // The role-recommendation rung is GATED: `deps.recommendForRole` is wired by
  // the host ONLY when `MINIMAL_AGENT_SUBAGENT_AUTO_TIER=1` (see handler-deps).
  // By default it is undefined, so a role-bearing specialist (`explorer`,
  // `worker`, …) inherits the lead's own model instead of being silently
  // downgraded to a cheaper tier. A worker runs on the model the user is paying
  // for unless the user opts into auto-tiering or names a model per spawn.
  const rec = !req.model && !def?.model && def?.role ? deps.recommendForRole?.(def.role) : undefined
  const model = (req.model ?? def?.model ?? rec?.modelId ?? deps.defaultModel).trim()
  // Provider follows the model: the resolved model determines which provider
  // owns it. We ask `deps.resolveProvider` (wired at the host level from the
  // model registry) so the plugin stays provider-agnostic. An unresolvable
  // provider yields `undefined`, which means we omit `--provider` — the child
  // will fail at boot if it can't self-resolve, surfacing the real error.
  const provider = model ? deps.resolveProvider?.(model)?.trim() : undefined
  // Effort precedence: explicit request/def → role recommendation (when we took
  // that model) → the LEAD's live effort (so workers match the parent wire
  // setting) → unset. Unsupported values are refused for EXPLICIT request/def
  // effort (teaching error); for inherited lead effort we DROP it and scrub
  // the env instead of failing the spawn (a lead on xhigh must still be able
  // to launch a grok explorer). Empty levels = known no-effort model; unknown
  // levels = undefined (inherit must NOT fire — Thomas/Adrian fleet deaths).
  const explicitEffort =
    req.effort ?? def?.effort ?? (rec && !req.model && !def?.model ? rec.effort : undefined)
  const levels = deps.effortLevelsForModel && model ? deps.effortLevelsForModel(model) : undefined
  let effort: string | undefined = explicitEffort
  if (effort && levels !== undefined) {
    if (levels.length === 0) {
      // Known: model rejects all reasoning effort.
      if (req.effort !== undefined || def?.effort !== undefined) {
        return err(
          `effort "${effort}" was requested but this model does not support reasoning effort. ` +
            `Omit \`effort\` to use the model default.`,
        )
      }
      // Role-recommendation effort on a no-effort model → drop it.
      effort = undefined
    } else if (!levels.includes(effort)) {
      // Explicit request/def effort that the model rejects → refuse at the tool
      // boundary (Carlos/schema-vs-runtime). Do NOT fall through to lead effort.
      if (req.effort !== undefined || def?.effort !== undefined) {
        return err(
          `effort "${effort}" is not supported by model "${model || "(inherited)"}" ` +
            `(supported: ${levels.join(", ")}). Omit \`effort\` to use the model default, ` +
            `or pass one of the supported levels.`,
        )
      }
      // Role-recommendation effort unsupported → drop it (model default).
      effort = undefined
    }
  }
  if (effort === undefined && deps.defaultEffort) {
    const leadEffort = deps.defaultEffort.trim()
    // Inherit ONLY when levels are known AND include the lead value.
    // Unknown (`undefined`) and empty (`[]`) both omit + scrub.
    if (leadEffort.length > 0 && levels && levels.includes(leadEffort)) {
      effort = leadEffort
    }
  }
  // Credential: only when the worker stays on the lead's provider (or the
  // provider is unknown and we're inheriting the lead model). A different
  // provider's credential name would be meaningless / wrong.
  const inheritedCredential = (() => {
    const name = deps.defaultCredentialName?.trim()
    if (!name) return undefined
    const leadProv = deps.leadProvider?.trim()
    if (!provider) {
      // No resolved provider: still pass credential when inheriting the lead
      // model id (same bag the lead would pick by default name).
      return model === deps.defaultModel.trim() ? name : undefined
    }
    if (leadProv && provider !== leadProv) return undefined
    return name
  })()
  const isolation: Isolation = req.isolation ?? def?.isolation ?? "fresh"
  const systemPreamble = req.system ?? def?.systemPrompt
  const budget = req.budget ?? def?.budget
  // Validate here too (a direct caller can skip the tool parser): absolute
  // paths only, resolved and deduped, so worker and supervisor check one file.
  const expectNorm = normalizeExpectArtifacts(req.expectArtifacts)
  if (!expectNorm.ok) return err(expectNorm.error)
  const expectArtifacts = expectNorm.value

  // Guard (self-enforced). External veto rides `subagent.willSpawn` below.
  const records = deps.store.all()
  const { active, total } = counts(records)
  const childDepth = deps.depth + 1
  const verdict = evaluateSpawnGuard(
    { childDepth, type, activeCount: active, totalCount: total },
    deps.policy ?? DEFAULT_POLICY,
  )
  if (!verdict.allowed) return err(verdict.allowed ? "" : verdict.reason)

  // A per-spawn credential wins and stays as is. An inherited lead credential
  // that a failed worker of this fleet proved stale (the user logged in again
  // and the store has new names) is dropped: the worker uses the provider
  // default, and the lead gets one warning (after the launch, below).
  const explicitCredential = req.credentialName?.trim() || undefined
  const stale =
    !explicitCredential && inheritedCredential
      ? findKnownStale(records, inheritedCredential, provider ?? deps.leadProvider?.trim())
      : undefined
  const credentialName = explicitCredential ?? (stale ? undefined : inheritedCredential)
  const credentialFallback = stale ? { from: stale.name, provider: stale.provider } : undefined

  // External policy chain (LifecyclePort / HookBus `subagent.willSpawn`).
  if (deps.emitChain) {
    try {
      const will = await deps.emitChain("subagent.willSpawn", {
        task,
        model,
        isolation: req.isolation ?? def?.isolation ?? "fresh",
        depth: childDepth,
        leadSid: deps.leadSid,
        type,
      })
      if (will.halted) {
        return err(spawnBlockedText(will.reason, will.failure))
      }
    } catch {
      /* chain failure must not brick spawn */
    }
    // Re-check the spawn guard after the async `willSpawn` await to close the
    // check-then-act race (concurrent spawns could have filled the cap).
    const freshCounts = counts(deps.store.all())
    const recheck = evaluateSpawnGuard(
      { childDepth, type, activeCount: freshCounts.active, totalCount: freshCounts.total },
      deps.policy ?? DEFAULT_POLICY,
    )
    if (!recheck.allowed) return err(recheck.allowed ? "" : recheck.reason)
  }

  const childSid = sessionId(deps.newSid())
  const id = deps.store.nextId()
  // S2 4.5: no backlog for a new worker. Its state file starts at the end.
  initReaderCursor(mailboxPathFor(deps.sessionsDir, deps.leadSid), id, { mode: "spawn" })
  const resultPath = `${deps.sessionsDir}/${childSid}.result.json`
  // The worker's key for the target control channel (a switch of the lead reaches it).
  const control = childControlOrNone(deps.sessionsDir, childSid, deps.warn)
  const logPath = `${deps.sessionsDir}/${childSid}.log`
  const streamPath = streamPathFor(deps.sessionsDir, childSid)

  // Render the deliverable protocol from its markdown template (the prose lives
  // on disk, never in code — repo convention). The worker reads how to finish:
  // write any required file itself, then call `ReportResult`.
  const resultProtocol = renderResultProtocol(deps.renderPrompt, resultPath, expectArtifacts)
  // Permission clamp (SPEC R6-R9). One live snapshot per spawn: the lead mode
  // at spawn time wins (SPEC 6.1). No snapshot (older core): best effort from
  // the lead env mode and the startup profile tools.
  const snap = deps.queryHostPolicy?.()
  // A read-only specialist (explorer/planner/reviewer/log-miner) carries
  // mode:"ask" so the harness denies Edit/Write at dispatch; an implementer
  // leaves it unset and defaults to "none" (writable). The clamp then lowers
  // it to the lead's live mode when the role mode would allow more (SPEC R7).
  const roleMode = def?.mode ?? "none"
  const clamp = clampMode(roleMode, snap, deps.leadModeEnv)
  const mode = clamp.mode ?? roleMode
  if (!snap) {
    deps.warn?.(
      deps.renderPrompt("no-host-policy.tmpl.md", { mode, lead: deps.leadModeEnv ?? "" }).trim(),
    )
  }
  const { lead, leadTools, roleTools, unclamped, toolArgs } = resolveWorkerTools(
    deps,
    snap,
    isolation,
    def,
  )
  // Startup profile (SPEC 4.4, R11). Off: old behavior, clamps still apply.
  const inherit = deps.inherit !== false
  const profileChoice = inherit && lead ? chooseProfile(lead, provider, childSid, deps) : undefined
  if (profileChoice && "error" in profileChoice) return err(profileChoice.error)
  const thinkingHistory = resolveSubagentThinkingHistoryOverride({
    leadSid: deps.leadSid,
    sessionsDir: deps.sessionsDir,
    ...(lead?.profile ? { leadProfile: lead.profile } : {}),
    ...(deps.leadThinkingHistory ? { leadThinkingHistory: deps.leadThinkingHistory } : {}),
    ...(deps.readLeadThinkingPolicy ? { readPolicy: deps.readLeadThinkingPolicy } : {}),
  })
  // The worker clock start, taken before the launch (soft budget warnings).
  const budgetStartIso = deps.now().toISOString()
  const planResult = buildSpawnPlan({
    agentBin: deps.agentBin,
    childSid,
    leadSid: deps.leadSid,
    id,
    task,
    model,
    ...(req.agent ? { role: req.agent } : {}),
    ...(provider ? { provider } : {}),
    ...(effort ? { effort } : {}),
    // Always scrub when we did not pin an effort flag: the lead's
    // publishResolvedRequestEnv would otherwise leak MINIMAL_AGENT_EFFORT into
    // the child and fail boot on models that reject that level (Nathan xhigh→grok).
    scrubInheritedEffort: !effort,
    ...(credentialName ? { credentialName } : {}),
    // The mode gate is the enforcement layer behind each role's "read-only"
    // prompt: a drifting worker that tries to edit is refused at dispatch.
    mode,
    ...(toolArgs ? { toolArgs } : {}),
    isolation,
    ...(systemPreamble ? { systemPreamble } : {}),
    resultProtocol,
    depth: childDepth,
    cwd: deps.cwd,
    // The contract rides to the worker so its `ReportResult` handler can write
    // the files (`deliverables`) and refuse to finish while one is missing.
    extraEnv: {
      ...control?.env,
      [ENV_RESULT_PATH]: resultPath,
      ...(expectArtifacts ? { [ENV_EXPECT_ARTIFACTS]: JSON.stringify(expectArtifacts) } : {}),
      // The lead publishes its credential name in its env. Blank it, so the
      // stale name cannot reach the worker by the env either.
      ...(credentialFallback ? { [ENV_CREDENTIAL_NAME]: "" } : {}),
    },
    // The effective budget and the start time, for the worker-side soft
    // warnings (`handlers/budget_transforms.ts`). The plan pins them over
    // `extraEnv`, so no caller entry can change them.
    budgetEnv: budgetEnv(budget, budgetStartIso),
    // Used by the plan only when no profile is passed (old env channel).
    ...(deps.disabledPlugins ? { inheritedDisabledPlugins: deps.disabledPlugins } : {}),
    ...(profileChoice ? { startupProfilePath: profileChoice.path } : {}),
    ...(thinkingHistory ? { thinkingHistory } : {}),
    inherit,
  })
  if (!planResult.ok) return err(planResult.error)

  const launched = launchWorker(planResult.value, deps.spawnDeps, logPath, streamPath)
  if (!launched.ok) return err(launched.error)
  if (credentialFallback) deps.warn?.(credentialFallbackText(credentialFallback, deps.renderPrompt))

  const nowIso = deps.now().toISOString()
  const record: SubagentRecord = {
    id,
    sid: childSid,
    label,
    type,
    model,
    ...(effort ? { effort } : {}),
    task,
    isolation,
    workspace: "inherit-cwd",
    spawnedAt: nowIso,
    status: { kind: "running", pid: launched.value, startedAt: nowIso, progress: ZERO_PROGRESS },
    lastPid: launched.value,
    ...(budget ? { budget } : {}),
    ...(req.taskId ? { taskId: req.taskId } : {}),
    ...(expectArtifacts ? { expectArtifacts } : {}),
    depth: childDepth,
    leadSid: deps.leadSid,
    inherit: inheritSummary({
      state: profileChoice ? "on" : inherit ? "absent" : "off",
      ...(profileChoice ? { profile: profileChoice.profile } : {}),
      ...(leadTools ? { leadTools } : {}),
      ...(roleTools ? { roleTools } : {}),
      ...(toolArgs ? { toolArgs } : {}),
      ...(unclamped ? { unclamped } : {}),
      mode,
    }),
    // The real tool list of the worker, for the spawn result and AgentStatus.
    ...(toolArgs ? { tools: toolArgs } : {}),
    ...(clamp.lowered ? { modeLowered: { from: roleMode, to: mode } } : {}),
    ...(credentialFallback ? { credentialFallback } : {}),
    ...(profileChoice?.derivedFrom ? { profileProvider: profileChoice.derivedFrom } : {}),
    ...(control ? { controlKeyId: control.keyId } : {}),
  }
  deps.store.upsert(record)
  return ok(record)
}

/** Resolved lead profile, role tools, and clamp output shared by spawn and resume. */
interface ResolvedWorkerTools {
  readonly lead: { path: string; profile: StartupProfile } | undefined
  readonly leadTools: StartupProfile["tools"] | undefined
  readonly roleTools: readonly string[] | undefined
  readonly unclamped: boolean
  readonly toolArgs: readonly string[] | undefined
}

/**
 * Compute worker tool clamp inputs and output from the live policy, startup
 * profile, and env fallback. Shared by {@link spawnAgent} and
 * {@link resumeAgent} so the two paths cannot drift.
 */
function resolveWorkerTools(
  deps: Pick<ServiceDeps, "startupProfile" | "unclampedToolsEnv">,
  snap: HostPolicySnapshot | undefined,
  isolation: Isolation,
  def: WorkerDefinition | undefined,
): ResolvedWorkerTools {
  const lead = deps.startupProfile?.()
  const leadTools = snap?.tools ?? lead?.profile.tools
  const roleTools = isolation === "fork" ? undefined : def?.tools
  const unclamped =
    lead?.profile.subagentUnclampedTools ??
    parseSubagentUnclampedToolsEnv(deps.unclampedToolsEnv) ??
    false
  const toolArgs = leadTools ? clampTools(leadTools, roleTools, { unclamped }) : undefined
  return { lead, leadTools, roleTools, unclamped, toolArgs }
}

/** The profile a worker boots with. `derivedFrom` is set for SPEC 6.4. */
type ProfileChoice =
  | {
      readonly path: string
      readonly profile: StartupProfile
      readonly derivedFrom?: { readonly lead: string; readonly worker: string }
    }
  | { readonly error: string }

/**
 * Pick the profile file for one worker. Same provider (or unknown): the lead
 * file. Other provider with provider-specific parts (SPEC 6.4): a derived
 * `<childSid>.profile.json` without them.
 */
function chooseProfile(
  lead: { path: string; profile: StartupProfile },
  provider: string | undefined,
  childSid: string,
  deps: ServiceDeps,
): ProfileChoice {
  const leadProv = deps.leadProvider?.trim()
  if (!leadProv || !provider || !needsProviderDerive(lead.profile, leadProv, provider)) {
    return { path: lead.path, profile: lead.profile }
  }
  const profile = stripProviderSpecific(lead.profile)
  const path = profilePathFor(deps.sessionsDir, childSid)
  try {
    ;(deps.writeProfile ?? writeStartupProfile)(path, profile)
  } catch (e) {
    return { error: `cannot write worker startup profile ${path}: ${(e as Error).message}` }
  }
  deps.warn?.(
    deps.renderPrompt("provider-profile.tmpl.md", { lead: leadProv, worker: provider }).trim(),
  )
  return { path, profile, derivedFrom: { lead: leadProv, worker: provider } }
}

/** Dispatch terminal emit effects (task cancellation, didExit, didReport). */
function dispatchTerminalEmits(
  effects: readonly Effect[],
  emit?: (channel: string, payload?: unknown) => void,
): void {
  if (!emit) return
  for (const e of effects) {
    if (e.type === "emit") emit(e.channel, e.payload)
  }
}

/** Return a copy of `rec` with `lastPid` cleared once reaped, avoiding later PID-reuse kills. */
function withoutLastPid(rec: SubagentRecord): SubagentRecord {
  if (rec.lastPid === undefined) return rec
  const { lastPid: _drop, ...rest } = rec
  return rest
}

/**
 * The record after a signal to `pid`. A process that could not be identified can
 * still live: the record keeps its pid, so a continue waits for its end.
 */
function afterSignal(
  rec: SubagentRecord,
  pid: number | undefined,
  result: unknown,
): SubagentRecord {
  return result === "unknown" && pid !== undefined ? { ...rec, lastPid: pid } : withoutLastPid(rec)
}

/** Mark a worker stopped + signal its pid (idempotent on an already-terminal worker). */
export function stopAgent(
  id: string,
  reason: string | undefined,
  deps: {
    store: SubagentStore
    /** The result `"unknown"` (see `signalWorker`) keeps the pid in the record. */
    kill: (pid: number, rec: SubagentRecord) => unknown
    now: () => Date
    emit?: (channel: string, payload?: unknown) => void
  },
): Result<SubagentRecord> {
  const rec = deps.store.get(id)
  if (!rec) return err(`unknown sub-agent ${id}`)
  const pid = rec.status.kind === "running" ? rec.status.pid : rec.lastPid
  let result: unknown
  if (typeof pid === "number" && pid > 0) {
    try {
      result = deps.kill(pid, rec)
    } catch {
      // pid already gone — fall through
    }
  }
  if (rec.status.kind !== "running" && rec.status.kind !== "queued") {
    if (rec.lastPid !== undefined) {
      const cleaned = afterSignal(rec, pid, result)
      deps.store.upsert(cleaned)
      return ok(cleaned)
    }
    return ok(rec) // already terminal — pid reaped, status stays
  }
  const endedAt = deps.now().toISOString()
  const stoppedStatus: SubagentStatus = {
    kind: "stopped",
    endedAt,
    ...(reason ? { reason } : {}),
    ...runningSpend(rec.status),
  }
  const stopped: SubagentRecord = {
    ...afterSignal(rec, pid, result),
    status: stoppedStatus,
  }
  deps.store.upsert(stopped)
  dispatchTerminalEmits(terminalEffects(stopped, stoppedStatus, endedAt), deps.emit)
  return ok(stopped)
}

/**
 * Reap every worker pid the lead still knows about. Used on `agent.willStop`
 * so a clean lead exit cannot leave orphaned bun processes (and their
 * detached obscura-worker children) under launchd.
 *
 * Running/queued records are marked stopped and emit terminal effects (such as
 * linked task cancellation). Terminal records (especially `done` after
 * ReportResult) KEEP their status, reap `lastPid` once, and clear `lastPid` so
 * a recycled OS pid is never signaled later. A worker that saves a login
 * (`savesLogin`) is not signaled: its work ended, and it ends by itself after
 * the save. When this lead did not see that end yet, the record stays
 * `running`, so the next process of this lead reads the result.
 * Returns how many pids were signaled.
 */
export function stopAllAgents(
  reason: string,
  deps: {
    store: SubagentStore
    /** The result `"unknown"` (see `signalWorker`) keeps the pid in the record. */
    kill: (pid: number, rec: SubagentRecord) => unknown
    now: () => Date
    emit?: (channel: string, payload?: unknown) => void
    savesLogin?: (rec: SubagentRecord, pid: number) => boolean
  },
): number {
  let signaled = 0
  const all = deps.store.all()
  if (all.length === 0) return 0
  let dirty = false
  const pendingEffects: Effect[] = []
  const next: SubagentRecord[] = []
  for (const rec of all) {
    const pid = rec.status.kind === "running" ? rec.status.pid : rec.lastPid
    const hasPid = typeof pid === "number" && pid > 0
    const spare = hasPid && deps.savesLogin?.(rec, pid) === true
    if (spare && isActive(rec.status)) {
      next.push(rec)
      continue
    }
    let result: unknown
    if (hasPid && !spare) {
      try {
        result = deps.kill(pid, rec)
        signaled++
      } catch {
        // already gone
      }
    }
    if (!isActive(rec.status)) {
      if (rec.lastPid !== undefined) {
        next.push(afterSignal(rec, pid, result))
        dirty = true
      } else {
        next.push(rec)
      }
      continue
    }
    const endedAt = deps.now().toISOString()
    const stoppedStatus: SubagentStatus = {
      kind: "stopped",
      endedAt,
      reason,
      ...runningSpend(rec.status),
    }
    const stopped: SubagentRecord = {
      ...afterSignal(rec, pid, result),
      status: stoppedStatus,
    }
    next.push(stopped)
    dirty = true
    pendingEffects.push(...terminalEffects(stopped, stoppedStatus, endedAt))
  }
  if (dirty) deps.store.replaceAll(next)
  dispatchTerminalEmits(pendingEffects, deps.emit)
  return signaled
}

/** The record of a sub-agent that a continue can start again, or the reason why not. */
function resumableRecord(id: string, store: SubagentStore): Result<SubagentRecord> {
  const rec = store.get(id)
  if (!rec) return err(`unknown sub-agent ${id}`)
  if (isActive(rec.status)) {
    return err(`sub-agent ${id} is already running. Post a message to it instead.`)
  }
  return ok(rec)
}

/**
 * Resume a terminal sub-agent (`done`, `incomplete`, `failed`, or `stopped`)
 * with a follow-up prompt. It resumes its own session in place
 * (`--resume-same-sid <childSid>`), so the continue keeps the history. The old
 * stream file moves aside first, so the new run gets a new stream.
 *
 * The process of a finished worker can still live, to save a login. It has the
 * same session, result and control files, so the new run starts after its end.
 */
export async function resumeAgent(
  id: string,
  followUp: string,
  deps: ServiceDeps,
): Promise<Result<SubagentRecord>> {
  const old = resumableRecord(id, deps.store)
  if (!old.ok) return old
  const text = followUp.trim()
  if (text.length === 0) return err("follow-up message is empty")

  // The end of a lead clears `lastPid`, but not the marker of a worker that it did not kill.
  const oldPid = old.value.lastPid ?? loginSavePid(deps.sessionsDir, old.value.sid)
  if (oldPid !== undefined) {
    const end = await waitForOldProcess(oldPid, old.value.sid, { signal: deps.signal })
    if (end === "aborted") return err(`The continue of ${id} was stopped. ${id} did not start.`)
    if (end === "alive") return err(`${id} is still ending. It did not start again. Try again.`)
  }
  // Read it again: a different continue can have started it during the wait.
  // There is no more wait from here to the launch.
  const current = resumableRecord(id, deps.store)
  if (!current.ok) return current
  const rec = current.value

  const childDepth = deps.depth + 1
  const { active, total } = counts(deps.store.all())
  const guard = evaluateSpawnGuard(
    { childDepth, type: rec.type, activeCount: active, totalCount: total },
    deps.policy ?? DEFAULT_POLICY,
  )
  if (!guard.allowed) return err(guard.reason)

  const def = rec.type !== "inline" ? deps.resolveDefinition?.(rec.type) : undefined
  const provider = rec.model ? deps.resolveProvider?.(rec.model) : undefined
  const snap = deps.queryHostPolicy?.()
  const roleMode = def?.mode ?? "none"
  const clamp = clampMode(roleMode, snap, deps.leadModeEnv)
  const mode = clamp.mode ?? roleMode
  const { lead, leadTools, roleTools, unclamped, toolArgs } = resolveWorkerTools(
    deps,
    snap,
    rec.isolation,
    def,
  )
  const inherit = deps.inherit !== false
  const profileChoice = inherit && lead ? chooseProfile(lead, provider, rec.sid, deps) : undefined
  if (profileChoice && "error" in profileChoice) return err(profileChoice.error)
  const thinkingHistory = resolveSubagentThinkingHistoryOverride({
    leadSid: deps.leadSid,
    sessionsDir: deps.sessionsDir,
    ...(lead?.profile ? { leadProfile: lead.profile } : {}),
    ...(deps.leadThinkingHistory ? { leadThinkingHistory: deps.leadThinkingHistory } : {}),
    ...(deps.readLeadThinkingPolicy ? { readPolicy: deps.readLeadThinkingPolicy } : {}),
  })

  const resultPath = `${deps.sessionsDir}/${rec.sid}.result.json`
  const logPath = `${deps.sessionsDir}/${rec.sid}.log`
  const streamPath = streamPathFor(deps.sessionsDir, rec.sid)
  const resultProtocol = renderResultProtocol(deps.renderPrompt, resultPath, rec.expectArtifacts)
  const control = childControlOrNone(deps.sessionsDir, rec.sid, deps.warn)
  const budgetStartIso = deps.now().toISOString()

  const planResult = buildSpawnPlan({
    agentBin: deps.agentBin,
    childSid: rec.sid,
    leadSid: deps.leadSid,
    id: rec.id,
    task: text,
    model: rec.model,
    ...(rec.type !== "inline" ? { role: rec.type } : {}),
    ...(provider ? { provider } : {}),
    ...(rec.effort ? { effort: rec.effort } : {}),
    scrubInheritedEffort: !rec.effort,
    mode,
    ...(toolArgs ? { toolArgs } : {}),
    isolation: rec.isolation,
    resumeChildSid: rec.sid,
    resultProtocol,
    depth: rec.depth,
    cwd: deps.cwd,
    extraEnv: {
      ...control?.env,
      [ENV_RESULT_PATH]: resultPath,
      ...(rec.expectArtifacts
        ? { [ENV_EXPECT_ARTIFACTS]: JSON.stringify(rec.expectArtifacts) }
        : {}),
    },
    budgetEnv: budgetEnv(rec.budget, budgetStartIso),
    ...(deps.disabledPlugins ? { inheritedDisabledPlugins: deps.disabledPlugins } : {}),
    ...(profileChoice ? { startupProfilePath: profileChoice.path } : {}),
    ...(thinkingHistory ? { thinkingHistory } : {}),
    inherit,
  })
  if (!planResult.ok) return err(planResult.error)

  // A resumed run must not inherit the end-of-run mark of the old run (S1 F10).
  const archived = archiveRunFiles(streamPath, logPath, deps.runFileOps)
  if (!archived.ok) return err(archived.error)
  // Clear the prior sentinel only now, so the supervisor does not finalize on
  // attempt 1's result. A plan or archive error returns above and keeps it.
  const oldSentinel = takeSentinel(resultPath)
  // S2 4.5: a continue keeps `offset` and `shown` and sets `broadcastFloor`.
  initReaderCursor(mailboxPathFor(deps.sessionsDir, deps.leadSid), id, { mode: "continue" })
  const launched = launchWorker(planResult.value, deps.spawnDeps, logPath, streamPath)
  if (!launched.ok) {
    // The record stays terminal, so the live names must hold the old run again.
    restoreRunFiles(archived.value, deps.runFileOps)
    restoreSentinel(resultPath, oldSentinel)
    return err(launched.error)
  }

  const nowIso = deps.now().toISOString()
  const { uncollected: _drop, tools: _oldTools, ...base } = rec
  const resumed: SubagentRecord = {
    ...base,
    status: { kind: "running", pid: launched.value, startedAt: nowIso, progress: ZERO_PROGRESS },
    lastPid: launched.value,
    // The summary and the list of this attempt: the lead tools can change between attempts.
    inherit: inheritSummary({
      state: profileChoice ? "on" : inherit ? "absent" : "off",
      ...(profileChoice ? { profile: profileChoice.profile } : {}),
      ...(leadTools ? { leadTools } : {}),
      ...(roleTools ? { roleTools } : {}),
      ...(toolArgs ? { toolArgs } : {}),
      ...(unclamped ? { unclamped } : {}),
      mode,
    }),
    ...(toolArgs ? { tools: toolArgs } : {}),
    ...(control ? { controlKeyId: control.keyId } : {}),
  }
  deps.store.upsert(resumed)
  return ok(resumed)
}

/** The spend of a running worker's last progress, for its `stopped` status. Empty for other kinds. */
function runningSpend(s: SubagentStatus): EndSpend {
  return s.kind === "running" ? spendOf(s.progress) : {}
}
