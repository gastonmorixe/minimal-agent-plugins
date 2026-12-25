import { describe, expect, test } from "bun:test"

import {
  nextTickAt,
  START,
  startState,
  step,
  VOICE_SOURCE,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceState,
  voiceMode,
} from "./hold.ts"
import { spokenText } from "./text.ts"
import { WORDS } from "./words.ts"

const setup = { names: ["Tyler", "Taylor"], words: WORDS.en }

/** Run the events in sequence. */
function after(events: VoiceEvent[], from: VoiceState = START): VoiceState {
  return events.reduce((state, event) => step(state, event, setup).state, from)
}

const heard = (id: number, text: string, at: number, final: boolean): VoiceEvent => ({
  type: "heard",
  id,
  text,
  final,
  endedAt: at,
  at,
})
const said = (id: number, text: string, at: number): VoiceEvent => heard(id, text, at, true)
const typed = (text: string): VoiceEvent => ({ type: "typed", text })
const off = (at: number): VoiceEvent => ({ type: "off", at })
const turn = (text: string, source?: string): VoiceEvent => ({ type: "turn-started", text, source })
/** The turn of a spoken request, as the host starts it. */
const spokenTurn = turn(spokenText("delete the folder"), VOICE_SOURCE)
const ON: VoiceEvent = { type: "on" }

/** What one more event does. */
const effects = (state: VoiceState, event: VoiceEvent): readonly VoiceEffect[] =>
  step(state, event, setup).effects

describe("the hold state", () => {
  test("is off at the start, and ignores speech while it is off", () => {
    expect(voiceMode(START)).toBe("off")
    const r = step(START, said(1, "Tyler, stop", 10), setup)
    expect(r.effects).toEqual([])
    expect(voiceMode(r.state)).toBe("off")
  })

  test("a typed line ends the hold", () => {
    const held = after([ON, said(1, "stop", 10)])
    expect(voiceMode(held)).toBe("hold")
    expect(voiceMode(after([typed("go on")], held))).toBe("listening")
    expect(voiceMode(after([typed("/Users/me/a.txt has an error")], held))).toBe("listening")
    expect(voiceMode(after([off(20), typed("go on")], held))).toBe("off")
  })

  test("no other event ends the hold", () => {
    const held = after([ON, said(1, "stop", 10)])
    const others: VoiceEvent[] = [
      { type: "tick", at: 9e9 },
      off(20),
      ON,
      spokenTurn,
      turn("a digest", "cron:1"),
      turn(""),
    ]
    for (const event of others) {
      expect([event, voiceMode(after([event], held))]).toEqual([event, "hold"])
    }
  })

  test("only the name and a continue word end the hold by voice", () => {
    const held = after([ON, said(1, "stop", 10)])
    for (const text of [
      "Taylor Swift released an album",
      "Tyler, no, no, no",
      "Tyler, do not continue",
      "Tyler, continue with the news",
      "Tyler, wait a second",
      "Tyler, no sigas",
    ]) {
      const r = step(held, said(2, text, 20), setup)
      expect([text, voiceMode(r.state), r.effects]).toEqual([
        text,
        "hold",
        [{ type: "refused", reason: "hold" }],
      ])
    }
    for (const text of ["Tyler, continue.", "tyler go on"]) {
      const r = step(held, said(2, text, 20), setup)
      expect([text, voiceMode(r.state), r.effects[0]?.type]).toEqual([text, "listening", "send"])
    }
    const es = { ...setup, words: WORDS.es }
    for (const text of ["Tyler, sigue", "Tyler, continúa"]) {
      expect([text, voiceMode(step(held, said(2, text, 20), es).state)]).toEqual([
        text,
        "listening",
      ])
    }
  })

  test("a second stop moves the time that old speech must pass", () => {
    const held = after([ON, said(1, "stop", 1000), said(2, "stop", 2000)])
    const old: VoiceEvent = {
      type: "heard",
      id: 3,
      text: "Tyler, continue",
      final: true,
      endedAt: 1500,
      at: 2500,
    }
    expect(effects(held, old)).toEqual([{ type: "refused", reason: "late" }])
  })

  test("a sentence with an old id has no effect, also after 8 other sentences", () => {
    const first = said(1, "Tyler, read it", 10)
    let state = after([ON, first])
    expect(effects(state, said(1, "Tyler, stop", 20))).toEqual([])
    for (let id = 2; id < 12; id++) state = after([said(id, "the news", id * 10)], state)
    expect(effects(state, first)).toEqual([])
  })

  test("a new start of the app can use the same ids again", () => {
    let state = after([ON])
    for (let id = 1; id < 12; id++) state = after([said(id, "the news", id * 10)], state)
    state = after([off(200), ON], state)
    expect(effects(state, said(1, "stop", 210))).toEqual([{ type: "stop", rule: "first-word" }])
  })
})

describe("who gave the turn that runs", () => {
  const spoken = after([ON, said(1, "Tyler, delete the folder", 10), spokenTurn])

  test("a spoken sentence changes nothing for a typed turn that runs", () => {
    const working = after([ON, typed("clean the page"), turn("clean the page")])
    const r = step(working, said(1, "Tyler, delete the folder", 10), setup)
    expect(r.effects).toEqual([{ type: "send", text: spokenText("delete the folder") }])
    expect(r.state.origin).toBe("typed")
    expect(after([spokenTurn], r.state).origin).toBe("voice")
  })

  test("the source or the mark makes a turn spoken", () => {
    expect(after([turn("anything", VOICE_SOURCE)]).origin).toBe("voice")
    // The saved queue and a retry lose the source. An abort puts the texts back in the editor.
    const text = spokenText("delete the folder")
    expect(after([turn(text)]).origin).toBe("voice")
    const joined = `1. fix the page\n2. ${text}`
    expect(after([typed(joined), turn(joined)]).origin).toBe("voice")
  })

  test("a typed line does not change the spoken turn that runs, but its own turn is typed", () => {
    const waiting = after([typed("yes")], spoken)
    expect(waiting.origin).toBe("voice")
    expect(after([turn("yes")], waiting).origin).toBe("typed")
  })

  test("a turn that he did not type keeps the limits of the turn before it", () => {
    const others = [
      turn("a digest", "cron:1"),
      turn("wake up", "intercom"),
      turn("the result", "sub-agents"),
      turn("EXPANDED"),
      turn(""),
    ]
    for (const other of others) {
      expect([other, after([other], spoken).origin]).toEqual([other, "voice"])
      expect([other, after([other]).origin]).toEqual([other, "typed"])
    }
    expect(after([typed("yes"), turn("yes", "cron:1")], spoken).origin).toBe("voice")
  })

  test("a retry of a typed turn stays typed, and one of a spoken turn stays spoken", () => {
    expect(after([typed("yes"), turn("yes"), turn("yes")], spoken).origin).toBe("typed")
    expect(after([turn("delete the folder")], spoken).origin).toBe("voice")
  })

  test("a typed line approves one turn, and also removes the older lines", () => {
    // The host can add "first" to a running turn, so it never starts a turn.
    const state = after([typed("first"), typed("second"), turn("second"), spokenTurn], spoken)
    for (const text of ["first", "second"]) {
      expect([text, after([turn(text)], state).origin]).toEqual([text, "voice"])
    }
  })

  test("a blank line and a slash command change nothing", () => {
    const held = after([said(2, "stop", 20)], spoken)
    for (const line of [
      "",
      "  \n",
      "/help",
      "/VOICE status",
      " /voice off",
      "/model x",
      "/a:b c",
    ]) {
      expect([line, after([typed(line)], held)]).toEqual([line, held])
    }
  })

  test("off and on do not change the turn that runs", () => {
    expect(after([off(20), ON], spoken).origin).toBe("voice")
  })
})

describe("the state after a restart", () => {
  const spoken = spokenText("delete the folder")

  test("is voice when the history or the saved queue holds a spoken request", () => {
    expect(startState([])).toEqual(START)
    expect(startState(["fix the page", "yes"])).toEqual(START)
    expect(startState(["fix the page", spoken, "yes"])).toEqual({ ...START, origin: "voice" })
  })

  test("/continue and a wake keep it, until a new typed line starts a turn", () => {
    const resumed = startState([spoken])
    for (const next of [turn(""), turn("wake up", "intercom")]) {
      expect([next, after([next], resumed).origin]).toEqual([next, "voice"])
    }
    expect(after([turn(""), typed("yes"), turn("yes")], resumed).origin).toBe("typed")
  })

  test("a typed line before a spoken one in the saved queue has the voice limits", () => {
    // The saved queue loses `ownTurn`, so the host can add the spoken one to the turn of the first.
    const queue = ["fix the page", spoken]
    expect(after([turn("fix the page")], startState(queue)).origin).toBe("voice")
  })
})

describe("the last word", () => {
  const waits = after([ON, heard(1, "click that stop", 100, false)])
  const stop = [{ type: "stop", rule: "last-word" }] as const

  test("has a tick time only while a stop word waits", () => {
    expect(nextTickAt(waits)).toBe(350)
    expect(effects(waits, { type: "tick", at: 349 })).toEqual([])
    expect(effects(waits, { type: "tick", at: 350 })).toEqual(stop)
    expect(nextTickAt(after([heard(1, "click that stop sign", 200, false)], waits))).toBeUndefined()
    expect(nextTickAt(after([off(200)], waits))).toBeUndefined()
  })

  test("stops when the timer was late and the next word came after the 250 ms", () => {
    expect(effects(waits, heard(1, "click that stop sign", 400, false))).toEqual(stop)
  })

  test("stops when the voice goes off before the 250 ms", () => {
    const r = step(waits, off(200), setup)
    expect(r.effects).toEqual(stop)
    expect([voiceMode(r.state), r.state.hearing]).toEqual(["hold", false])
    expect(effects(after([ON, heard(1, "click that", 100, false)]), off(200))).toEqual([])
  })
})
