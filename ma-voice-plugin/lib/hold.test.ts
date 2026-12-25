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
import { checkTool } from "./policy.ts"
import { spokenText } from "./text.ts"
import { WORDS } from "./words.ts"

const setup = { names: ["Tyler", "Taylor"], words: WORDS.en }

/** Run the events in sequence. */
function after(events: VoiceEvent[], from: VoiceState = START): VoiceState {
  return events.reduce((state, event) => step(state, event, setup).state, from)
}

const heard = (
  id: number,
  text: string,
  at: number,
  final: boolean,
  startedAt = at,
): VoiceEvent => ({ type: "heard", id, text, final, startedAt, endedAt: at, at })
const said = (id: number, text: string, at: number, startedAt = at): VoiceEvent =>
  heard(id, text, at, true, startedAt)
const typed = (text: string): VoiceEvent => ({ type: "typed", text })
const off = (at: number): VoiceEvent => ({ type: "off", at })
const turn = (text: string, source?: string): VoiceEvent => ({ type: "turn-started", text, source })
/** The turn of a line of the editor. Only the host can set this mark. */
const line = (text: string): VoiceEvent => ({ type: "turn-started", text, by: "editor" })
/** The turn of a spoken request, as the host starts it. */
const spokenTurn = turn(spokenText("delete the folder"), VOICE_SOURCE)
const ON: VoiceEvent = { type: "on" }
/** The host removed one or more turns from the end of the history. */
const CUT: VoiceEvent = { type: "history-cut" }
const idleAt = (at: number): VoiceEvent => ({ type: "idle", at })
const IDLE = idleAt(0)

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
      startedAt: 1100,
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
  const working = after([ON, typed("clean the page"), line("clean the page")])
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

  test("the name at any position is a stop while work runs, but not when idle", () => {
    const es = { ...setup, words: WORDS.es }
    const texts: Array<[string, typeof setup]> = [
      ["Oh Tyler, pause", setup],
      ["um, Tyler, pause", setup],
      ["pause, Tyler", setup],
      ["bueno Tyler, déjalo", es],
      ["no Tyler, don't do that", setup],
      ["hey Tyler, continue", setup],
      // Accepted: a false stop only holds.
      ["I spoke with Tyler yesterday", setup],
    ]
    for (const [text, words] of texts) {
      expect([text, step(working, said(1, text, 10), words).effects]).toEqual([text, named])
      const r = step(after([IDLE], working), said(1, text, 10), words)
      expect([text, r.effects]).toEqual([text, refused("no-name")])
    }
  })

  test("a hyphen or a dash can join the name to other words while work runs", () => {
    const dashes = ["-", "\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"]
    const types = (text: string): string[] =>
      effects(working, said(1, text, 10)).map((effect) => effect.type)
    for (const dash of dashes) {
      for (const words of [
        ["Tyler", "stop"],
        ["stop", "Tyler"],
        ["Tyler", "abort"],
        ["please", "Tyler", "abort"],
      ]) {
        const text = words.join(dash)
        expect([text, types(text)]).toEqual([text, ["stop"]])
      }
      const goOn = `Tyler${dash}continue`
      expect([goOn, effects(working, said(1, goOn, 10))]).toEqual([goOn, refused("running")])
    }
    // The name itself can have a hyphen.
    const jean = { ...setup, names: ["Jean-Luc"] }
    expect(step(working, said(1, "Jean-Luc, abort", 10), jean).effects).toEqual(named)
    // When idle, a hyphen makes one word. "Tyler's" is always a different word.
    const idle = after([IDLE], working)
    for (const text of ["Tyler-stop", "stop-Tyler", "Tyler's car is red"]) {
      expect([text, effects(idle, said(1, text, 10))]).toEqual([text, refused("no-name")])
    }
    expect(effects(working, said(1, "Tyler's car is red", 10))).toEqual(refused("no-name"))
  })

  test("continue can have polite words, but not no", () => {
    const es = { ...setup, words: WORDS.es }
    const late: VoiceEvent = {
      ...heard(1, "Tyler, continue", 9000, true),
      endedAt: 10,
    } as VoiceEvent
    expect(effects(working, late)).toEqual(refused("running"))
    const held = after([said(1, "stop", 10)], working)
    const texts: Array<[string, string, typeof setup]> = [
      ["Tyler, please continue", "please continue", setup],
      ["Tyler, continue please", "continue please", setup],
      ["Tyler, ok, go on, please", "ok, go on, please", setup],
      ["Tyler, sigue por favor", "sigue por favor", es],
      ["Tyler, por favor continúa", "por favor continúa", es],
    ]
    for (const [text, request, words] of texts) {
      const running = step(working, said(2, text, 20), words)
      expect([text, running.effects]).toEqual([text, refused("running")])
      const r = step(held, said(2, text, 20), words)
      expect([text, r.effects, voiceMode(r.state)]).toEqual([text, sent(request), "listening"])
    }
    for (const text of [
      "Tyler, no, continue",
      "Tyler, continue, no",
      "Tyler, ok",
      "Tyler, please",
    ]) {
      expect([text, effects(held, said(2, text, 20))]).toEqual([text, refused("hold")])
      expect([text, effects(working, said(2, text, 20))]).toEqual([text, named])
    }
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

  test("only idle ends the work, not a cut of the history or the next turn", () => {
    const open = said(1, "Tyler, open the news", 10)
    // The turn ended and "B" waits in the queue, so the host sends no `idle`.
    for (const more of [[typed("B")], [typed("B"), line("B")], [CUT]]) {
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

  test("a final text after idle is not sent when he started to speak before it", () => {
    const partial = heard(1, "Tyler can you", 15, false, 10)
    for (const text of ["Tyler can you cancel everything", "Tyler, abort", "Tyler, continue"]) {
      const final = said(1, text, 900, 10)
      // The first text can come before or after `idle`, and the work can start while he speaks.
      const before = [
        after([partial, idleAt(20)], working),
        after([idleAt(20)], working),
        after([idleAt(10)], working),
        after([ON, partial, turn("wake up", "cron:1"), idleAt(20)]),
      ]
      for (const state of before) {
        expect([text, effects(state, final)]).toEqual([text, refused("idle")])
        expect(voiceMode(after([final], state))).toBe("listening")
      }
    }
    const idle = after([idleAt(20)], working)
    expect(effects(idle, said(1, "Tyler, open it", 900, Number.NaN))).toEqual(refused("idle"))
    // Without the name, the reason does not change.
    expect(effects(idle, said(1, "the news", 900, 10))).toEqual(refused("no-name"))
    // A hold does not change.
    const held = after([partial, said(2, "stop", 15), idleAt(20)], working)
    expect(effects(held, said(1, "Tyler, continue", 900, 10))).toEqual(sent("continue"))
  })

  test("a sentence with a wrong start time is not sent", () => {
    const abort = (startedAt: number, endedAt: number): VoiceEvent => ({
      ...{ type: "heard", id: 1, text: "Tyler, abort", final: true, at: 900 },
      ...{ startedAt, endedAt },
    })
    const { POSITIVE_INFINITY, NEGATIVE_INFINITY } = Number
    // After an `idle`, and before the first one.
    for (const state of [after([idleAt(20)], working), after([ON])]) {
      for (const [start, end] of [
        [POSITIVE_INFINITY, 15],
        [POSITIVE_INFINITY, 900],
        [NEGATIVE_INFINITY, 900],
        [Number.NaN, 900],
        [31, 30],
      ] as const) {
        const result = effects(state, abort(start, end))
        expect([start, end, result]).toEqual([start, end, refused("idle")])
      }
      const endless = abort(POSITIVE_INFINITY, POSITIVE_INFINITY)
      expect(effects(state, endless)).toEqual(refused("late"))
      for (const start of [21, 30]) {
        expect([start, effects(state, abort(start, 30))]).toEqual([start, sent("abort")])
      }
    }
  })

  test("a sentence that started after idle is a normal request", () => {
    const text = "Tyler, find how to cancel a subscription"
    const request = sent("find how to cancel a subscription")
    expect(effects(after([idleAt(20)], working), said(1, text, 900, 21))).toEqual(request)
    // A new start of the app uses the ids again.
    const again = after([heard(5, "the news", 10, false), idleAt(20), off(20), ON], working)
    expect(effects(again, said(1, text, 900, 21))).toEqual(request)
  })
})

describe("who gave the turn that runs", () => {
  const spoken = after([ON, said(1, "Tyler, delete the folder", 10), spokenTurn])

  test("a spoken sentence changes nothing for a typed turn that runs", () => {
    const working = after([ON, typed("clean the page"), line("clean the page")])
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
    expect(after([typed(joined), line(joined)]).origin).toBe("voice")
    const both: VoiceEvent = { type: "turn-started", text: "a", by: "editor", source: VOICE_SOURCE }
    expect(after([both]).origin).toBe("voice")
  })

  test("a typed line does not change the spoken turn that runs, but its own turn is typed", () => {
    const waiting = after([typed("yes")], spoken)
    expect(waiting.origin).toBe("voice")
    expect(after([line("yes")], waiting).origin).toBe("typed")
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
    expect(after([typed("yes"), line("yes"), turn("yes")], spoken).origin).toBe("typed")
    expect(after([turn("delete the folder")], spoken).origin).toBe("voice")
  })

  test("a typed text does not approve a later turn with the same text", () => {
    // He types into the spoken turn, so the line starts no turn. Then a cron turn has the same
    // text, and its retry after a context overflow loses the source.
    const text = "check the build"
    const retried = after([typed(text), IDLE, turn(text, "cron:1"), turn(text)], spoken)
    expect(checkTool("Bash", {}, retried)).toEqual({ ok: false, reason: "voice" })
    // A line of the editor approves its own turn, also when it waited in the queue.
    expect(checkTool("Bash", {}, after([line(text)], retried))).toEqual({ ok: true })
  })

  test("only a line of the editor can make the origin typed, in random sequences", () => {
    type Origin = VoiceState["origin"]
    const adds = (origin: Origin) => (turns: Origin[]) => [...turns, origin]
    const keeps = (turns: Origin[]): Origin[] => [...turns, turns.at(-1) ?? "voice"]
    const same = (turns: Origin[]): Origin[] => turns
    // One removal takes 1 to 3 turns, for example a prompt and the turns that went before its retry.
    const cuts = (count: number) => (turns: Origin[]) =>
      turns.slice(0, Math.max(1, turns.length - count))
    const editor = line("a")
    // Each event, and what it does to the turns in the history of the host.
    const events: Array<[VoiceEvent, (turns: Origin[]) => Origin[]]> = [
      [line(spokenText("a")), adds("voice")],
      [turn("a", VOICE_SOURCE), adds("voice")],
      [turn(spokenText("a")), adds("voice")],
      [editor, adds("typed")],
      [editor, adds("typed")],
      // A wake, or a retry that went behind other turns.
      [turn("a", "cron:1"), keeps],
      [turn("a"), keeps],
      [typed("a"), same],
      [IDLE, same],
      [ON, same],
      [said(1, "stop", 10), same],
      [CUT, cuts(1)],
      [CUT, cuts(2)],
      [CUT, cuts(3)],
    ]
    let seed = 1
    const random = (below: number): number => {
      seed = (seed * 48271) % 2147483647
      return seed % below
    }
    for (let run = 0; run < 20000; run++) {
      let speech = run % 2 === 1
      let state = startState(speech ? [spokenText("a")] : [], [])
      let turns: Origin[] = [state.origin]
      const log: VoiceEvent[] = []
      for (let n = 1 + random(8); n > 0; n--) {
        const index = random(events.length)
        const [event, change] = events[index] ?? [IDLE, same]
        const before = state.origin
        state = after([event], state)
        turns = change(turns)
        speech ||= index < 3
        log.push(event)
        if (event === editor) expect([log, state.origin]).toEqual([log, "typed"])
        if (state.origin === "typed") {
          expect([log, turns.at(-1)]).toEqual([log, "typed"])
          expect([log, before === "typed" || event === editor]).toEqual([log, true])
        }
        if (!speech) expect([log, state.origin]).toEqual([log, "typed"]) // no speech, no limits
      }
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

  test("a cut of the history gives the voice limits after speech, and changes nothing without it", () => {
    const wake = turn("wake up", "intercom")
    const typedTurns = [line("A"), line("B")]
    // Esc before the first answer: the host removes "B", and the spoken turn can be the last one.
    for (const next of [wake, turn("")]) {
      expect(after([...typedTurns, CUT, next], spoken).origin).toBe("voice")
      expect(after([...typedTurns, CUT, next]).origin).toBe("typed")
    }
    // Speech counts from the moment that it is sent, and also from before the start of the host.
    const sent = after([ON, said(1, "Tyler, delete the folder", 10), ...typedTurns, CUT])
    expect(sent.origin).toBe("voice")
    expect(after([...typedTurns, CUT], startState([spokenText("a")], [])).origin).toBe("voice")
    // The host can remove only a late note and keep the spoken prompt.
    expect(after([spokenTurn, CUT, CUT, wake]).origin).toBe("voice")
    // Only a new line of the editor gives a typed turn again.
    expect(after([line("A"), CUT, typed("C"), line("C")], spoken).origin).toBe("typed")
  })

  test("one removal can take more than one turn", () => {
    // "C" overflows the context and its retry goes behind "D". Then Esc in "D" removes both.
    const cron = turn("a digest", "cron:1")
    const state = after([IDLE, line("C"), line("D"), CUT, IDLE, cron], spoken)
    expect(checkTool("Bash", {}, state)).toEqual({ ok: false, reason: "voice" })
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
    expect(after([turn(""), typed("yes"), line("yes")], resumed).origin).toBe("typed")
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
    expect(after([turn(spoken), line("yes")], saved).origin).toBe("typed")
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
