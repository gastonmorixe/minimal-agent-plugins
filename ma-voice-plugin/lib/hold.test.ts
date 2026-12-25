import { describe, expect, test } from "bun:test"

import {
  nextTickAt,
  START,
  startState,
  step,
  VOICE_SOURCE,
  type VoiceEffect,
  type VoiceEvent,
  type VoiceRefusal,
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
const REMOVED: VoiceEvent = { type: "turn-removed" }
const IDLE: VoiceEvent = { type: "idle" }
const REWOUND: VoiceEvent = { type: "rewound" }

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
      IDLE,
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

  test("a wait sentence with the name is a stop also in a hold", () => {
    const held = after([ON, said(1, "stop", 10)])
    const r = step(held, said(2, "Tyler, wait a second", 20), setup)
    expect([voiceMode(r.state), r.effects[0]?.type]).toEqual(["hold", "stop"])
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

describe("a sentence with the name while a turn runs", () => {
  const working = after([ON, typed("clean the page"), turn("clean the page")])
  const named = [{ type: "stop", rule: "named" }] as const
  const refused = (reason: VoiceRefusal): VoiceEffect[] => [{ type: "refused", reason }]
  const sent = (text: string): VoiceEffect[] => [{ type: "send", text: spokenText(text) }]

  test("holds and is not sent", () => {
    const r = step(working, said(1, "Tyler, wait let me check", 10), setup)
    expect([r.effects, voiceMode(r.state)]).toEqual([named, "hold"])
    // The partial text is not sufficient: it can become "Tyler, continue".
    expect(effects(working, heard(1, "Tyler wait let me", 10, false))).toEqual([])
    // Without the name, it can be a video.
    expect(effects(working, said(1, "wait let me check", 10))).toEqual(refused("no-name"))
  })

  test("also stops when the text cannot be a request", () => {
    const late: VoiceEvent = {
      ...heard(1, "Tyler, open it", 9000, true),
      endedAt: 10,
    } as VoiceEvent
    for (const event of [late, said(1, "Tyler?", 10), said(1, `Tyler, ${"a ".repeat(600)}`, 10)]) {
      expect(effects(working, event)).toEqual(named)
    }
  })

  test("continue does not stop and is not sent, because the work runs", () => {
    for (const text of ["Tyler, continue", "Taylor, go on."]) {
      const r = step(working, said(1, text, 10), setup)
      expect([text, r.effects, voiceMode(r.state)]).toEqual([text, refused("running"), "listening"])
    }
    expect(effects(working, said(1, "Tyler, continue with the news", 10))).toEqual(named)
  })

  test("a hold does not change: only a continue word with the name ends it", () => {
    const held = after([said(1, "stop", 10)], working)
    expect(effects(held, said(2, "Tyler, open the news", 20))).toEqual(refused("hold"))
    expect(effects(held, said(2, "Tyler, continue", 20))).toEqual(sent("continue"))
  })

  test("a request that waits for its turn counts as work, spoken or typed", () => {
    const wait = said(2, "Tyler, wait let me check", 20)
    for (const request of [said(1, "Tyler, open the news", 10), typed("clean the page")]) {
      const waiting = after([ON, request])
      expect([request, effects(waiting, wait)]).toEqual([request, named])
      // The request never started a turn, for example because a hook refused it.
      const idle = after([IDLE], waiting)
      expect([request, effects(idle, wait)]).toEqual([request, sent("wait let me check")])
    }
    for (const line of ["", "/help"]) {
      expect([line, effects(after([ON, typed(line)]), wait)]).toEqual([
        line,
        sent("wait let me check"),
      ])
    }
  })

  test("only idle ends the work, not a removed turn, a rewind or the next turn", () => {
    const open = said(1, "Tyler, open the news", 10)
    // The turn ended and "B" waits in the queue, so the host sends no `idle`.
    for (const more of [[typed("B")], [typed("B"), turn("B")], [REMOVED], [REWOUND]]) {
      const state = after(more, working)
      expect([more, effects(state, open)]).toEqual([more, named])
      const idle = after([IDLE], state)
      expect([more, effects(idle, open)]).toEqual([more, sent("open the news")])
      expect([more, idle.origin]).toEqual([more, state.origin])
      expect([more, effects(after([turn("", "cron:1")], idle), open)]).toEqual([more, named])
    }
  })

  test("after a start, work waits only when the saved queue has items", () => {
    const open = said(1, "Tyler, open the news", 10)
    expect(effects(after([ON], startState(["a"], [])), open)).toEqual(sent("open the news"))
    const restored = after([ON], startState([], ["b"]))
    expect(effects(restored, open)).toEqual(named)
    expect(effects(after([IDLE], restored), open)).toEqual(sent("open the news"))
  })

  test("a turn that started before the voice is known", () => {
    const state = after([turn("clean the page"), ON])
    expect(effects(state, said(1, "Tyler, hold up", 10))).toEqual(named)
    expect(effects(after([off(20), ON], working), said(1, "Tyler, hold up", 30))).toEqual(named)
  })

  test("a final text after idle is not sent when it holds a stop word", () => {
    const partial = heard(1, "Tyler can you", 10, false)
    for (const text of ["Tyler can you cancel everything", "Tyler can you wait for me"]) {
      const final = said(1, text, 30)
      expect([text, effects(after([partial], working), final)]).toEqual([text, named])
      for (const ends of [[IDLE], [IDLE, IDLE], [REMOVED, IDLE]]) {
        const state = after([partial, ...ends], working)
        expect([text, effects(state, final)]).toEqual([text, refused("idle")])
        expect(voiceMode(after([final], state))).toBe("listening")
      }
    }
    const other = said(1, "Tyler can you open the news", 30)
    expect(effects(after([partial], working), other)).toEqual(named)
    expect(effects(after([partial, IDLE], working), other)).toEqual(sent("can you open the news"))
  })

  test("a sentence that started after idle is a normal request", () => {
    const text = "Tyler, find how to cancel a subscription"
    const request = sent("find how to cancel a subscription")
    expect(effects(after([IDLE], working), said(1, text, 30))).toEqual(request)
    const second = heard(2, "Tyler, find", 30, false)
    const state = after([heard(1, "the news", 10, false), IDLE, second], working)
    expect(effects(state, said(2, text, 40))).toEqual(request)
    // A second `idle` does not mark a sentence that started with no work.
    const idle = after([IDLE, heard(1, "Tyler, find", 20, false), IDLE], working)
    expect(effects(idle, said(1, text, 40))).toEqual(request)
    // A new start of the app uses the ids again.
    const again = after([heard(5, "the news", 10, false), IDLE, off(20), ON], working)
    expect(effects(again, said(1, text, 40))).toEqual(request)
  })

  test("a turn that starts and ends in one sentence counts too", () => {
    const partial = heard(1, "Tyler can you", 10, false)
    const state = after([ON, partial, turn("wake up", "cron:1"), IDLE])
    const final = said(1, "Tyler can you cancel everything", 30)
    expect(effects(state, final)).toEqual(refused("idle"))
  })
})

describe("who gave the turn that runs", () => {
  const spoken = after([ON, said(1, "Tyler, delete the folder", 10), spokenTurn])

  test("a spoken sentence changes nothing for a typed turn that runs", () => {
    const working = after([ON, typed("clean the page"), turn("clean the page")])
    expect(after([said(1, "Tyler, delete the folder", 10)], working).origin).toBe("typed")
    const r = step(after([IDLE], working), said(1, "Tyler, delete the folder", 10), setup)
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

  test("a removed turn gives back the origin from before it", () => {
    const wake = turn("wake up", "intercom")
    const cStarted = after([typed("C"), turn("C")], spoken)
    expect(cStarted.origin).toBe("typed")
    // Esc before the first answer: the host removes "C", so the spoken turn is the last one.
    for (const next of [wake, turn("")]) {
      expect(after([REMOVED, next], cStarted).origin).toBe("voice")
    }
    // The host also reports a removal when only a late note of the turn went, and the spoken
    // prompt stays in the history. So a removal never makes a spoken turn typed.
    const typedTurn = after([typed("A"), turn("A")])
    expect(after([spokenTurn, REMOVED, wake], typedTurn).origin).toBe("voice")
    expect(after([typed("B"), turn("B"), REMOVED, wake], typedTurn).origin).toBe("typed")
    // A new typed line starts a typed turn again.
    expect(after([REMOVED, typed("D"), turn("D")], cStarted).origin).toBe("typed")
  })

  test("a retry or a wake in a removed turn does not hide the spoken turn", () => {
    // The rollback removes each message after the last answer, also "C" before its retry.
    const retried = after([typed("C"), turn("C"), turn("C")], spoken)
    expect(after([REMOVED], retried).origin).toBe("voice")
    // Only the wake goes. The spoken turn before it has its answer and stays.
    const woken = after([typed("A"), turn("A"), spokenTurn, turn("wake up", "intercom")])
    expect(after([REMOVED], woken).origin).toBe("voice")
  })

  test("with nothing known before the removed turn, the origin is voice", () => {
    const twice = after([typed("A"), turn("A"), spokenTurn, REMOVED, REMOVED])
    expect(twice.origin).toBe("voice")
  })

  test("a rewind makes the origin voice, until a typed line starts a turn", () => {
    const rewound = after([typed("A"), turn("A"), { type: "rewound" }])
    expect(rewound.origin).toBe("voice")
    expect(after([turn("")], rewound).origin).toBe("voice")
    expect(after([typed("B"), turn("B")], rewound).origin).toBe("typed")
  })

  test("off and on do not change the turn that runs", () => {
    expect(after([off(20), ON], spoken).origin).toBe("voice")
  })
})

describe("the state after a restart", () => {
  const spoken = spokenText("delete the folder")

  test("is voice when the history or the saved queue holds a spoken request", () => {
    expect(startState([], [])).toEqual(START)
    expect(startState(["fix the page", "yes"], []).origin).toBe("typed")
    expect(startState(["fix the page", spoken, "yes"], []).origin).toBe("voice")
    expect(startState([], ["yes", spoken]).origin).toBe("voice")
  })

  test("/continue and a wake keep it, until a new typed line starts a turn", () => {
    const resumed = startState([spoken], [])
    for (const next of [turn(""), turn("wake up", "intercom")]) {
      expect([next, after([next], resumed).origin]).toEqual([next, "voice"])
    }
    expect(after([turn(""), typed("yes"), turn("yes")], resumed).origin).toBe("typed")
  })

  test("a typed line before a spoken one in the saved queue has the voice limits", () => {
    // The saved queue loses `ownTurn`, so the host can add the spoken one to the turn of the first.
    const queue = ["fix the page", spoken]
    expect(after([turn("fix the page")], startState([], queue)).origin).toBe("voice")
  })

  test("a typed line does not approve an equal line of the saved queue", () => {
    const state = after([typed("yes")], startState([], ["yes", spoken]))
    const saved = after([turn("yes")], state)
    expect(saved.origin).toBe("voice")
    // Then the saved spoken item runs, and then his own line.
    expect(after([turn(spoken), turn("yes")], saved).origin).toBe("typed")
  })

  test("a saved item that went into a running turn does not block typed lines", () => {
    // The host adds "b" to the turn of "a", so "b" never starts a turn.
    const state = after([turn("a"), typed("fix it")], startState([], ["a", "b", spoken]))
    const own = after([turn("fix it")], state)
    expect(own.origin).toBe("typed")
    expect(after([spokenTurn, typed("b"), turn("b")], own).origin).toBe("typed")
  })

  test("a wake does not count as a saved item", () => {
    const state = after([typed("yes"), turn("yes", "cron:1")], startState([], ["yes", spoken]))
    expect(after([turn("yes")], state).origin).toBe("voice")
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
