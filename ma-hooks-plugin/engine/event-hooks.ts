/**
 * Native observations use a port scoped to the current agent, not a HookBus chain.
 *
 * @module engine/event-hooks
 */

import { type EventPort, eventName, eventProblem } from "./channels.ts"
import type { HooksEngine } from "./engine.ts"
import type { CanonicalHook, InvocationContext } from "./types.ts"

/** The parts of a hook or command context that event hooks use. */
export interface EventContext {
  hookEvents?: EventPort
  agent?: { sessionId?: string }
  run?: { subagent?: { id: string; leadSid?: string } }
}

/** Max sessions with event subscriptions. The least recently used is dropped first. */
export const MAX_EVENT_SESSIONS = 64

interface Scope {
  engine: HooksEngine
  inv: InvocationContext
  listeners: Map<string, () => void>
}

function remove(scope: Scope, name: string): void {
  const off = scope.listeners.get(name)
  scope.listeners.delete(name)
  try {
    off?.()
  } catch {
    // A stale callback also checks its registration before it starts work.
  }
}

/** The same hook after a possible reload, or undefined when it may not run now. */
function liveHook(engine: HooksEngine, hook: CanonicalHook): CanonicalHook | undefined {
  const live = engine.active.find(
    (h) => h.trustKey === hook.trustKey && h.contentHash === hook.contentHash,
  )
  return live && engine.verdict(live) === "trusted" ? live : undefined
}

/** Get the engine of a cwd. The log functions go to an engine that it must build. */
type EngineFor = (
  cwd: string,
  log?: (msg: string) => void,
  debug?: (msg: string) => void,
) => HooksEngine

/** Keep subscriptions separate even when agents use the same cwd and engine. */
export class EventHooks {
  /** Sessions with at least one subscription, least recently used first. */
  private readonly scopes = new Map<EventPort, Scope>()

  /** Check the plugin config signature at delivery as well as on ordinary hooks. */
  constructor(private readonly engineFor: EngineFor) {}

  /** Sessions with at least one subscription (tests, diagnostics). */
  get size(): number {
    return this.scopes.size
  }

  /** Stop one session or remove all subscriptions on reset. */
  clear(port?: EventPort): void {
    for (const [key, scope] of this.scopes) {
      if (port && port !== key) continue
      this.scopes.delete(key)
      for (const name of scope.listeners.keys()) remove(scope, name)
    }
  }

  /**
   * Reconcile exact names after a hook or a /hooks command. `mode` is the agent
   * mode when the caller knows it. Without it, the last known mode stays.
   */
  sync(ctx: EventContext, engine: HooksEngine, stop = false, mode?: string): void {
    const port = ctx.hookEvents
    if (!port) return
    const sid = ctx.agent?.sessionId
    if (stop || !sid) {
      this.clear(port)
      return
    }
    try {
      let scope = this.scopes.get(port)
      if (!scope || scope.inv.cwd !== engine.cwd || scope.inv.sid !== sid) {
        this.clear(port)
        const inv = { sid, cwd: engine.cwd, projectDir: engine.projectRoot }
        scope = { engine, inv, listeners: new Map() }
      }
      const sub = ctx.run?.subagent
      if (sub) scope.inv = { ...scope.inv, agentId: sub.id, leadSid: sub.leadSid }
      if (mode) scope.inv = { ...scope.inv, agentMode: mode }
      engine.reloadIfChanged()
      this.attach(port, scope, engine)
    } catch {
      this.clear(port)
    }
  }

  /** Use this engine for a session. Keep the session only while it has a listener. */
  private attach(port: EventPort, scope: Scope, engine: HooksEngine): void {
    if (!engine.config.enabled) {
      this.clear(port)
      return
    }
    scope.engine = engine
    this.scopes.delete(port)
    this.scopes.set(port, scope)
    this.reconcile(port, scope)
    if (scope.listeners.size === 0) this.scopes.delete(port)
    if (this.scopes.size <= MAX_EVENT_SESSIONS) return
    this.clear(this.scopes.keys().next().value)
    engine.noticeOnce(
      "event-sessions",
      `[hooks] more than ${MAX_EVENT_SESSIONS} sessions use event hooks: stopped them for the least recently used session until its next hook (logged once)`,
    )
  }

  /**
   * The current engine of a session. A changed plugin config gives a new engine.
   * The listeners that are still wanted stay, so no event is lost or sent twice.
   */
  private refresh(port: EventPort, scope: Scope): HooksEngine {
    const old = scope.engine
    const engine = this.engineFor(old.cwd, old.log, old.debug)
    if (engine.reloadIfChanged() || engine !== old) this.attach(port, scope, engine)
    return engine
  }

  private reconcile(port: EventPort, scope: Scope): void {
    const { engine, listeners } = scope
    const wanted = new Set<string>()
    for (const hook of engine.active) {
      const name = eventName(hook.channel)
      if (!name || hook.dialect !== "native") continue
      const problem = eventProblem(hook.channel, port)
      if (problem) {
        engine.noticeOnce(`event\u0000${name}`, `[hooks] ${hook.channel}: ${problem}`)
      } else if (engine.verdict(hook) === "trusted") wanted.add(name)
    }
    for (const name of listeners.keys()) if (!wanted.has(name)) remove(scope, name)
    for (const name of wanted) {
      if (listeners.has(name)) continue
      try {
        const off = port.on(name, async (payload) => {
          try {
            this.deliver(port, scope, name, payload, () => !!off && listeners.get(name) === off)
          } catch {
            // Event delivery must never reject the publisher's operation.
          }
        })
        if (off) listeners.set(name, off)
      } catch {
        // One unavailable event must not disable any other event.
      }
    }
  }

  private deliver(
    port: EventPort,
    scope: Scope,
    name: string,
    payload: unknown,
    subscribed: () => boolean,
  ): void {
    if (!subscribed()) return
    const engine = this.refresh(port, scope)
    if (!subscribed()) return
    const channel = `event.${name}`
    const { inv } = scope
    for (const hook of engine.selectHooks(channel, payload, inv.sid)) {
      const kept = engine.asyncQueue.observe(
        async (signal) => {
          // A queued observation can outlive trust, its source, or the cwd.
          if (!subscribed()) return
          const now = this.refresh(port, scope)
          const live = liveHook(now, hook)
          // The refresh itself can unsubscribe, or abort this run.
          if (!live || !subscribed() || signal.aborted) return
          await now.runOne(live, channel, payload, inv, signal)
        },
        inv.sid,
        hook.trustKey,
      )
      if (!kept) {
        engine.noticeOnce(
          `burst\u0000${inv.sid}\u0000${hook.trustKey}`,
          `[hooks] ${hook.trustKey}: too many events wait, dropped the oldest (logged once)`,
        )
      }
    }
  }
}
