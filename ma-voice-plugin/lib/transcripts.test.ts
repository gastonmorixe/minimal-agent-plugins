/**
 * Plays each invented transcript through the rules and compares every effect.
 * The voice app can use the same JSON file, if the stop rule moves there.
 *
 * @module lib/transcripts.test
 */

import { describe, expect, test } from "bun:test"

import data from "../__fixtures__/transcripts.json"

import { nextTickAt, START, step, type VoiceEvent, voiceMode } from "./hold.ts"
import { spokenText } from "./text.ts"
import { WORDS } from "./words.ts"

interface Heard {
  id: number
  partials: Array<[at: number, text: string]>
  final: number
  finalText?: string
  ended?: number
}

interface Case {
  name: string
  language: "en" | "es"
  heard: Heard[]
  typed?: Array<[at: number, text: string]>
  /** The times when the host has no work. A request that was sent is work until then. */
  idle?: number[]
  expect: Array<[at: number, type: string, detail: string]>
  mode: string
}

/** The events of a case in time order. */
function eventsOf(c: Case): Array<{ at: number; event: VoiceEvent }> {
  const out: Array<{ at: number; event: VoiceEvent }> = []
  for (const h of c.heard) {
    const startedAt = h.partials[0]?.[0] ?? h.ended ?? h.final
    for (const [at, text] of h.partials) {
      const event = {
        type: "heard",
        id: h.id,
        text,
        final: false,
        startedAt,
        endedAt: at,
        at,
      } as const
      out.push({ at, event })
    }
    const last = h.partials.at(-1)
    const text = h.finalText ?? last?.[1] ?? ""
    const endedAt = h.ended ?? last?.[0] ?? h.final
    const at = h.final
    out.push({ at, event: { type: "heard", id: h.id, text, final: true, startedAt, endedAt, at } })
  }
  for (const [at, text] of c.typed ?? []) out.push({ at, event: { type: "typed", text } })
  for (const at of c.idle ?? []) out.push({ at, event: { type: "idle", at } })
  return out.sort((a, b) => a.at - b.at)
}

/** Play a case. A tick runs at the exact time that `nextTickAt` gives. */
function play(c: Case): { effects: Case["expect"]; mode: string } {
  const setup = { names: data.names, words: WORDS[c.language] }
  let state = step(START, { type: "on" }, setup).state
  const effects: Case["expect"] = []
  const run = (at: number, event: VoiceEvent): void => {
    const r = step(state, event, setup)
    state = r.state
    for (const e of r.effects) {
      effects.push([at, e.type, e.type === "stop" ? e.rule : e.type === "send" ? e.text : e.reason])
    }
  }
  const ticksUntil = (end: number): void => {
    for (let at = nextTickAt(state); at !== undefined && at <= end; at = nextTickAt(state)) {
      run(at, { type: "tick", at })
    }
  }
  for (const { at, event } of eventsOf(c)) {
    ticksUntil(at)
    run(at, event)
  }
  ticksUntil(Number.POSITIVE_INFINITY)
  return { effects, mode: voiceMode(state) }
}

describe("transcripts", () => {
  for (const c of data.cases as unknown as Case[]) {
    test(c.name, () => {
      const effects: Case["expect"] = c.expect.map(([at, type, detail]) => [
        at,
        type,
        type === "send" ? spokenText(detail) : detail,
      ])
      expect(play(c)).toEqual({ effects, mode: c.mode })
    })
  }
})
