/**
 * Source checks of the human-input detector (Wave 1C). They read the Swift
 * files: no helper runs and no event is posted.
 *
 * @module lib/human-input-source.test
 */

// oxlint-disable-next-line import/no-unassigned-import -- it keeps the tests away from the live helper
import "../tests-preload.ts"

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, test } from "bun:test"

const SOURCES = join(import.meta.dir, "..", "native", "Sources")
const swift = (name: string): string =>
  readFileSync(join(SOURCES, name), "utf8").replace(/\/\/.*$/gm, "")

/** The code lines of a file, trimmed, with no comments and no empty lines. */
const lines = (name: string): string[] =>
  swift(name)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "")

describe("each event that the agent posts", () => {
  const input = lines("InputService.swift")

  test("a post has a checkpoint before it, or is a release", () => {
    let posts = 0
    input.forEach((line, i) => {
      const name = (/(\w+)\.post\(tap: tap\)/.exec(line) ?? /^out\.post\((\w+)\)/.exec(line))?.[1]
      if (name === undefined) return
      posts += 1
      if (name === "up" || name === "modifiersUp" || name === "modUp") return
      // At most the start of a HeldButton closure can be between the two.
      const before = input.slice(Math.max(0, i - 5), i)
      const check = before.findLastIndex((l) => l.startsWith("guard call.checkpoint() == nil"))
      expect(check, `no checkpoint before: ${line}`).toBeGreaterThanOrEqual(0)
      for (const between of before.slice(check + 1)) {
        expect(between, `between the checkpoint and: ${line}`).toMatch(
          /HeldButton\.shared\.(press|move)\(|^guard let event = mouseEvent\(|^made = true$/,
        )
      }
    })
    expect(posts).toBe(12)
  })

  test("a release has no checkpoint between it and its down", () => {
    const code = input.join("\n")
    const pairs = code.match(/out\.post\(down\)\nout\.post\(up\)/g) ?? []
    expect(pairs).toHaveLength(2)
  })

  test("only InputService and the release of HeldButton post events, with the tag", () => {
    const files = readdirSync(SOURCES).filter((f) => f.endsWith(".swift"))
    for (const file of files) {
      if (file === "InputService.swift" || file === "InputSessionStore.swift") continue
      expect(swift(file), file).not.toMatch(/\.post\(tap:|CGEventPost|postToPid/)
    }
    expect(swift("InputSessionStore.swift").match(/\.post\(tap:/g)).toHaveLength(1)
    for (const file of files) {
      if (file === "EventSuppression.swift" || file.endsWith("SelfTest.swift")) continue
      expect(swift(file), file).not.toMatch(/CGEventSource\(stateID/)
    }
    const suppression = swift("EventSuppression.swift")
    expect(suppression.match(/CGEventSource\(stateID:/g)).toHaveLength(1)
    expect(suppression).toContain("userData = agentEventTag")
    expect(swift("InputService.swift")).toContain("EventSuppression.sharedSource")
    expect(swift("InputSessionStore.swift")).toContain("EventSuppression.sharedSource")
  })
})

describe("the live effects", () => {
  test("use the real wait, focus read and event output", () => {
    const routes = lines("InputRoutes.swift").join("\n")
    expect(routes).toContain("pause: { usleep(useconds_t($0 * 1_000_000)) },")
    expect(routes).toContain("secureFocus: { AXService.focusedAnswer() },")
    expect(routes).toContain("clickedField: { AXService.clickedField(at: $0, limit: $1) },")
    expect(routes).toContain("InputService.typeCharacter($0, call: $1, out: .live)")
    expect(routes).toContain(
      "InputService.stroke($0, button: $1, call: $2, out: .live, goesOn: $3)",
    )
    // A read in a stroke has a time limit, because the button is down.
    expect(routes).toContain("AXService.bounded(limit) {\nvar copy = own")
    expect(routes.match(/out: \.live\)/g)).toHaveLength(3)
    const input = lines("InputService.swift").join("\n")
    expect(input).toContain("post: { $0.post(tap: .cghidEventTap) },")
    expect(input).toContain("sleep: { usleep($0) },")
    // A test that forgets its recorder must not compile, or it posts real events.
    expect(input).not.toContain("EventOut = ")
    expect(input).not.toContain("StrokeOut = ")
    // A stroke of a `path` uses the functions of `drag`, with their checkpoints.
    expect(input).toContain("down: { mouseDown(at: $0, button: $1, call: $2) },")
    expect(input).toContain("source().map { dragged(to: p, $0, call) } ?? false },")
    expect(input).toContain("up: { mouseUp(at: $0, call: $1) },")
  })

  test("an act of the user goes to the drawn cursor and to the status icon", () => {
    // The self-test proves `userActed` with fakes. Here: the live objects use it.
    expect(swift("InputSessionStore.swift")).toContain(
      "onHuman: { InputEffects.userActed(cursor: { AgentCursor.send($0) }, status: { StatusFeed.shared.send($0) }) })",
    )
    expect(swift("Router.swift")).toContain("drawn: { AgentCursor.send($0) },")
  })

  test("each input and each other request goes to the status icon", () => {
    // The self-test proves the events with fakes. Here: the live objects send them.
    expect(lines("InputRoutes.swift").join("\n")).toContain(
      "cursor: {\nAgentCursor.send($0)\nStatusFeed.shared.send($0)\n},",
    )
    const router = lines("Router.swift").join("\n")
    expect(router).toContain("used: { StatusFeed.shared.send(.used) }) {")
    // After the reply is ready, for a session, an input and a refused read.
    expect(router).toContain(
      "}\nStatusFeed.shared.send(.after(status: result.status))\nSafety.shared.log(route: route, body: rawBody, status: result.status)\nreturn result",
    )
  })

  test("what runs with the lock of the monitor only sends one event", () => {
    // The lock is not recursive: `checkpoint` or `humanActive` in one of these bodies
    // stops the helper.
    const bodies: string[] = []
    const calls: string[] = []
    for (const file of readdirSync(SOURCES).filter((f) => f.endsWith(".swift"))) {
      const code = lines(file).join("\n")
      calls.push(...(code.match(/\.unlessHumanActive\b.*/g) ?? []))
      for (const start of code.matchAll(/(?:\.unlessHumanActive|\bbegin:) \{/g)) {
        const from = start.index + start[0].length
        let end = from
        for (let depth = 1; depth > 0 && end < code.length; end++) {
          if (code[end] === "{") depth += 1
          if (code[end] === "}") depth -= 1
        }
        bodies.push(code.slice(from, end - 1).trim())
      }
    }
    // Three bodies of an input, one of a `path`, one of an `open`, and the `begin` of a
    // batch read.
    expect(bodies).toHaveLength(6)
    // Each other call only gives a body of these to the next function.
    expect(calls.filter((c) => !c.startsWith(".unlessHumanActive {")).toSorted()).toEqual([
      ".unlessHumanActive(begin)",
      ".unlessHumanActive(body) }",
    ])
    for (const body of bodies) {
      expect(body).toMatch(/^(showsTyping = true\n)?((effects|fx)\.)?cursor\(\.begin\(.*\)\)$/)
      expect(body).not.toMatch(/checkpoint|human|monitor|session|store|call\b/i)
    }
  })

  test("the status icon does not wait behind the work of a busy Mac", () => {
    expect(swift("StatusIcon.swift")).toContain(
      'DispatchQueue(label: "dev.example.computeruse.status", qos: .userInitiated)',
    )
  })

  test("a hit test has a time limit and changes no global timeout", () => {
    const ax = swift("AXService.swift")
    // Each use of the live reads is in `bounded`, or in a private function that is.
    expect(ax).toContain("bounded(limit) { hitTest(p, reads: .live) }")
    expect(ax).toContain("bounded(limit) { clickedField(at: p) }")
    expect(ax).toContain("bounded(limit) { pointIsInTarget(p, window: window, pid: pid, deadline:")
    expect(ax.match(/reads: \.live\)/g)).toHaveLength(3)
    expect(ax).toContain("copyElement(timed(AXUIElementCreateApplication(pid)), p)")
    expect(ax.match(/AXUIElementCopyElementAtPosition\(/g)).toHaveLength(1)
    expect(ax).not.toMatch(/(timed|SetMessagingTimeout)\(AXUIElementCreateSystemWide/)
  })

  test("the secure input read has a time limit and no default", () => {
    expect(lines("HumanActivity.swift").join("\n")).toContain(
      "secureInputActive: { limit in onMain(limit: limit) { IsSecureEventInputEnabled() } },",
    )
  })
})

describe("a walk of the tree", () => {
  test("stops before the client does, and when the app does not answer", () => {
    const ax = lines("AXService.swift").join("\n")
    // Three walks: the JSON snapshot, and the two that also have a limit of 8 s
    // (`find` and the compact snapshot).
    const end = "(endsAt: endsAt, now: HumanActivityMonitor.uptime())"
    expect(ax.split(`let walkEnd = walkEnd${end}`)).toHaveLength(2)
    expect(ax.split(`let walkEnd = shortWalkEnd${end}`)).toHaveLength(3)
    expect(ax).toContain("min(walkEnd(endsAt: endsAt, now: now), now + shortWalkBudget)")
    expect(
      ax.split("stuck || clientGone() || HumanActivityMonitor.uptime() >= walkEnd"),
    ).toHaveLength(4)
    // The focus read before the compact walk has the same limits.
    expect(ax).toContain("stopped() ? nil : appEl.value(kAXFocusedUIElementAttribute as String)")
    expect(ax.split("AXSource(onStuck: { stuck = true })")).toHaveLength(2)
    expect(ax.split("stuck = stuck || appIsStuck(role: kind.role,")).toHaveLength(3)
    expect(ax).toContain("AXUIElementSetMessagingTimeout(el, messagingTimeout)\nreturn el")
  })
})

describe("a held button", () => {
  test("a click does not release it", () => {
    const code = lines("InputService.swift").join("\n")
    const click = code.slice(
      code.indexOf("static func click("),
      code.indexOf("static func mouseDown("),
    )
    const guard = click.indexOf("if HeldButton.shared.isHeld()")
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(click.indexOf("out.post("))
  })
})

describe("the end of an input session", () => {
  test("does not wait in the work queue", () => {
    const http = swift("HTTPServer.swift")
    const connection = http.slice(http.indexOf("private func handleConnection("))
    const end = connection.indexOf("if Self.isSessionEnd(route, body)")
    expect(end).toBeGreaterThan(0)
    expect(end).toBeLessThan(connection.indexOf("work.async"))
  })

  test("comes for a read whose client is gone", () => {
    const router = swift("Router.swift")
    // The self-test proves the effect with a held button. Here: the real check of the
    // connection goes through each step, and no default or constant replaces it.
    expect(router).toContain(
      'runRead(id: body.string("inputSession"), clientGone: clientGone, store: .shared,',
    )
    expect(router).toContain("store.read(id: id, clientGone: clientGone, begin:")
    expect(router).toContain("handleRead(route, body, clientGone: clientGone, endsAt: endsAt)")
    expect(router.match(/\.read\(id:/g)).toHaveLength(1)
  })
})

describe("each write to an app", () => {
  test("has a checkpoint immediately before it", () => {
    const ax = lines("AXService.swift")
    const writes = [
      "app.activate(options",
      "AXUIElementSetAttributeValue(",
      "w.set(attr",
      'w.perform("AXRaise")',
      "= el.set(attr",
      "= el.perform(action)",
    ]
    for (const write of writes) {
      const at = ax.flatMap((l, i) => (l.includes(write) ? [i] : []))
      expect(at, write).toHaveLength(1)
      expect(ax[(at[0] ?? 0) - 1], write).toStartWith("guard checkpoint() == nil")
    }
  })
})

describe("the helper exit", () => {
  test("releases the input when AppKit terminates the helper", () => {
    const main = lines("main.swift").join("\n")
    expect(main).toMatch(
      /forName: NSApplication\.willTerminateNotification, object: nil, queue: nil\n\) \{ _ in\nif !appShutdown\.finished \{ InputSessionStore\.shared\.shutDown\(\) \}/,
    )
    expect(main.indexOf("willTerminateNotification")).toBeLessThan(main.indexOf("app.run()"))
  })

  test("releases the input before each other step", () => {
    const main = lines("main.swift").join("\n")
    const work = /let appShutdown = AppShutdown\(.*\n([\s\S]*?)\n\}/.exec(main)?.[1] ?? ""
    const release = work.indexOf("InputSessionStore.shared.shutDown()")
    expect(release).toBeGreaterThan(0)
    for (const later of ["terminateActiveWorker()", "serverRef?.stop()"]) {
      expect(work.indexOf(later), later).toBeGreaterThan(release)
    }
    // Only AppShutdown ends the app, after this work.
    expect(main).not.toContain("terminate(nil)")
    expect(lines("InputSessionStore.swift").join("\n")).toContain(
      "self.work(reason)\nself.finish()",
    )
  })
})
