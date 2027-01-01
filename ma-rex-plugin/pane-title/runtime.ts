/**
 * Connects the two handlers to one controller for each process.
 *
 * The handlers are separate modules. They share {@link paneTitle}, because the
 * session id of `session.willStart` selects the `title.saved` events that count.
 *
 * @module rex/pane-title/runtime
 */

import type {
  EventHandlerContext,
  HookHandlerContext,
} from "@minimal-agent/core/plugin-api/types/plugin"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"

import { RexCli } from "../lib/rex-cli.ts"
import { detectRexPane } from "../lib/rex-env.ts"

import { PaneTitleController } from "./controller.ts"
import { cleanTitle } from "./label.ts"
import { RecordStore } from "./record.ts"

const LOG_SOURCE = "rex"

type SessionStartContext = Pick<HookHandlerContext, "env" | "run" | "cwd" | "log" | "host">
type TitleSavedContext = Pick<
  EventHandlerContext,
  "env" | "run" | "cwd" | "log" | "agent" | "payload"
>
type PaneContext = Pick<SessionStartContext, "env" | "run" | "cwd" | "log">

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" && field !== "" ? field : undefined
}

/** The state of the pane title in this process. */
export class PaneTitleRuntime {
  private sid: string | undefined
  private controller: PaneTitleController | undefined
  private lastReason: string | undefined

  /** `session.willStart`: show the saved title. A resume sends no `title.saved`. */
  sessionStarted(payload: unknown, ctx: SessionStartContext): void {
    const source = stringField(payload, "source")
    const sid = stringField(payload, "sid")
    if (source === undefined || source === "compact" || sid === undefined) return
    this.sid = sid
    const controller = this.connect(ctx)
    if (controller === undefined) return
    const title = cleanTitle(ctx.host?.sessions?.title(sid) ?? "")
    // With no title, this repairs the name that a crash left in the pane.
    void controller.request(title === "" ? null : title)
  }

  /** `title.saved`: show the new title of this session. */
  titleSaved(ctx: TitleSavedContext): void {
    const sid = stringField(ctx.payload, "sid")
    const title = stringField(ctx.payload, "title")
    if (sid === undefined || title === undefined) return
    if (sid !== (this.sid ?? ctx.agent?.sessionId)) return
    const wanted = cleanTitle(title)
    if (wanted !== "") void this.connect(ctx)?.request(wanted)
  }

  /** Settles when no `rex` call runs. */
  idle(): Promise<void> {
    return this.controller?.idle() ?? Promise.resolve()
  }

  private connect(ctx: PaneContext): PaneTitleController | undefined {
    if (this.controller !== undefined) return this.controller
    const { log } = ctx
    const debug = (message: string): void => log.debug(LOG_SOURCE, message)
    const found = detectRexPane(ctx.env, ctx.run, ctx.cwd)
    if (!found.ok) {
      if (found.reason !== this.lastReason) debug(`off: ${found.reason}`)
      this.lastReason = found.reason
      return undefined
    }
    const { pane } = found
    this.controller = new PaneTitleController({
      cli: new RexCli(pane),
      store: new RecordStore(resolveAgentHome(pane.env), pane.block),
      block: pane.block,
      debug,
    })
    return this.controller
  }
}

/** The one runtime of this process. */
export const paneTitle = new PaneTitleRuntime()
