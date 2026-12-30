import { afterEach, expect, it } from "bun:test"

import type { HookHandlerContext } from "../lib/host-types.ts"
import { CLOSED, transition } from "../lib/mention/overlay.ts"
import { _resetForTests, getFsmState, setFsmState, setPeers } from "../lib/mention/state.ts"
import type { PeerCandidate } from "../lib/mention/types.ts"

import onKey from "./on_key.ts"

afterEach(_resetForTests)

it.each(["Enter", "Tab", "ArrowDown", "ArrowUp", "Escape"])(
  "leaves %s to the higher-priority editor.key handler",
  (key) => {
    const peers = ["Alice", "Anna"].map<PeerCandidate>((name, pid) => ({
      name,
      sid: name,
      short: name,
      pid,
      model: "m",
      cwd: ".",
      liveness: { status: "online", phase: "active", pid, since: "", ageMs: 0 },
    }))
    setPeers(peers)
    const buffer = "@A"
    const { state } = transition(
      CLOSED,
      { kind: "buffer-changed", text: buffer, cursor: buffer.length },
      { peers, cols: 100 },
    )
    expect(state.kind).toBe("open")
    setFsmState(state)
    const before = structuredClone(state)
    const commands: unknown[][] = []
    const ctx = {
      emit(...args: unknown[]) {
        commands.push(args)
      },
    } as HookHandlerContext
    // Broadcast continues with the result that rewind set.
    const result = { halt: true, buffer: "restored", cursor: { row: 0, col: 8 } }
    const claimed = structuredClone(result)
    onKey({ key, buffer, cursor: { row: 0, col: 2 }, result }, ctx)
    expect(result).toEqual(claimed)
    expect(getFsmState()).toEqual(before)
    expect(commands).toEqual([])
  },
)
