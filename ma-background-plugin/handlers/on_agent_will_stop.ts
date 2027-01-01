/**
 * `agent.willStop` hook: stop the jobs of this process when the session ends.
 *
 * The exit of the process also stops them, but the process can live for some
 * more seconds, for example to save a login. A job must not work in that time.
 *
 * @module handlers/on_agent_will_stop
 */

import { getRegistry } from "../lib/registry.ts"

const handler = (): void => getRegistry().closePipes()

export default handler
