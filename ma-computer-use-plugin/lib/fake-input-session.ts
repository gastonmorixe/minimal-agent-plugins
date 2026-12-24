/**
 * Test support: a fake daemon that answers the `inputSession` route (Wave 1C),
 * for tests that are not about the session. No product code imports it.
 *
 * @module lib/fake-input-session
 */

import type { SocketFetch } from "./client.ts"

/**
 * Answer `begin` and `end` here, and give each other request to `inner`
 * without the session id.
 */
export function withFakeInputSession(inner: SocketFetch): SocketFetch {
  return async (route, body, opts) => {
    if (route === "inputSession") {
      return { status: 200, body: { ok: true, session: "fake-session", humanSeen: false } }
    }
    if (body === undefined) return inner(route, body, opts)
    const { inputSession: _id, ...rest } = body
    return inner(route, rest, opts)
  }
}
