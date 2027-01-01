import { rmSync, writeFileSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { FAKE_BLOCK, FakeRex, until } from "../__fixtures__/fake-rex.ts"
import { RexCli } from "../lib/rex-cli.ts"

import { PaneTitleController } from "./controller.ts"
import { EXIT_LIMIT_MS, restoreAtExit } from "./exit-restore.ts"
import { RecordStore } from "./record.ts"

const DEAD = { pid: 999_999_999, start: 1000 }

let rex: FakeRex
let exits: Array<() => void>
beforeEach(() => {
  rex = new FakeRex()
  exits = []
})
afterEach(() => rex.dispose())

function controller(limitMs = 3000): PaneTitleController {
  return new PaneTitleController({
    cli: new RexCli(rex.pane(), limitMs),
    store: new RecordStore(rex.agentHome, FAKE_BLOCK),
    block: FAKE_BLOCK,
    debug: () => {},
    onExit: (listener) => exits.push(listener),
    retryMs: 20,
  })
}

/** Run the exit listener of the controller, as the process does. */
function exit(): void {
  for (const listener of exits) listener()
}

describe("writes", () => {
  test("a default name gets the title, and the record keeps the old name", async () => {
    await controller().request("A")
    expect(rex.label()).toBe("A")
    expect(rex.calls()).toHaveLength(2)
    expect(rex.record()).toMatchObject({ v: 1, before: "shell", written: ["A"] })
    expect(exits).toHaveLength(1)
  })

  test("the name of a cleared label is also a default", async () => {
    rex.setLabel("Block deadbeef")
    await controller().request("A")
    expect(rex.label()).toBe("A")
    exit()
    expect(rex.label()).toBe("Block deadbeef")
  })

  test("the next title replaces ours, and the same title makes no call", async () => {
    const c = controller()
    await c.request("A")
    await c.request("B")
    await c.request("B")
    expect(rex.renames()).toEqual(["A", "B"])
    expect(rex.record()).toMatchObject({ before: "shell", written: ["B"] })
    expect(exits).toHaveLength(1)
  })

  test("with two fast titles, the last one wins", async () => {
    const c = controller()
    void c.request("A")
    void c.request("B")
    await c.request("C")
    expect(rex.label()).toBe("C")
    expect(rex.renames()).toEqual(["A", "C"])
  })

  test("a request at the time the queue ends is not lost", async () => {
    const c = controller()
    await c.request("A").then(() => c.request("B"))
    await c.idle()
    expect(rex.label()).toBe("B")
  })

  test("no title and no record: no process starts", async () => {
    await controller().request(null)
    expect(rex.calls()).toEqual([])
    expect(exits).toEqual([])
  })
})

describe("names of the user", () => {
  test("a user name stays, also at exit", async () => {
    rex.setLabel("Tests")
    await controller().request("A")
    exit()
    expect(rex.label()).toBe("Tests")
    expect(rex.renames()).toEqual([])
    expect(rex.record()).toBeNull()
  })

  test("a user name after our title stays at the next title and at exit", async () => {
    const c = controller()
    await c.request("A")
    rex.setLabel("Mine")
    await c.request("B")
    expect(rex.record()).toBeNull()
    exit()
    expect(rex.label()).toBe("Mine")
    expect(rex.renames()).toEqual(["A"])
  })

  test("a user name directly before the exit stays, and the record goes", async () => {
    await controller().request("A")
    rex.setLabel("Mine")
    exit()
    expect(rex.label()).toBe("Mine")
    expect(rex.record()).toBeNull()
  })

  test("after the user clears the name, the next title shows", async () => {
    const c = controller()
    await c.request("A")
    rex.setLabel("Mine")
    await c.request("B")
    rex.setLabel("Block deadbeef")
    await c.request("C")
    expect(rex.label()).toBe("C")
    exit()
    expect(rex.label()).toBe("Block deadbeef")
  })
})

describe("the record of another process", () => {
  test("a dead owner and no title: the old name returns", async () => {
    rex.setLabel("Old")
    rex.writeRecord({ v: 1, before: "shell", written: ["Old"], owner: DEAD })
    await controller().request(null)
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
  })

  test("a crash between the record and the rename: both names are ours", async () => {
    for (const label of ["Old", "New"]) {
      rex.setLabel(label)
      rex.writeRecord({ v: 1, before: "shell", written: ["Old", "New"], owner: DEAD })
      exits = []
      await controller().request("A")
      expect(rex.label()).toBe("A")
      exit()
      expect(rex.label()).toBe("shell")
    }
  })

  test("a live owner: no call, no restore, no change of the record", async () => {
    const child = Bun.spawn(["/bin/sleep", "30"], { env: {} })
    try {
      const data = { v: 1, before: "shell", written: ["A"], owner: { pid: child.pid, start: null } }
      rex.writeRecord(data)
      const c = controller()
      await c.request(null)
      await c.request("B")
      exit()
      expect(rex.calls()).toEqual([])
      expect(rex.record()).toEqual(data)
    } finally {
      child.kill("SIGKILL")
    }
  })

  test("a live pid with a different start time counts as dead", async () => {
    const child = Bun.spawn(["/bin/sleep", "30"], { env: {} })
    try {
      rex.setLabel("Old")
      const owner = { pid: child.pid, start: 1000 }
      rex.writeRecord({ v: 1, before: "shell", written: ["Old"], owner })
      await controller().request("B")
      expect(rex.label()).toBe("B")
      expect(rex.record()).toMatchObject({ before: "shell", owner: { pid: process.pid } })
    } finally {
      child.kill("SIGKILL")
    }
  })

  test("a bad record is replaced", async () => {
    rex.writeRecord("{")
    await controller().request("A")
    expect(rex.label()).toBe("A")
    expect(rex.record()).toMatchObject({ before: "shell", written: ["A"] })
  })

  test("a record that appears during the read of the label is respected", async () => {
    rex.setMode("inspect", "slow")
    const call = controller().request("A")
    await Bun.sleep(100)
    const owner = { pid: process.ppid, start: null }
    const data = { v: 1, before: "shell", written: ["B"], owner }
    rex.writeRecord(data)
    await call
    expect(rex.renames()).toEqual([])
    expect(rex.record()).toEqual(data)
  })
})

describe("a record that changes", () => {
  const other = { v: 1, before: "shell", written: ["A"], owner: { pid: process.ppid, start: null } }

  test("a new owner during the read of the label: no rename, no change of the record", async () => {
    const c = controller()
    await c.request("A")
    rex.setMode("inspect", "slow")
    const call = c.request("B")
    await until(() => rex.calls().length === 3)
    rex.writeRecord(other)
    await call
    expect(rex.renames()).toEqual(["A"])
    expect(rex.record()).toEqual(other)
  })

  test("a new owner before the exit: no call and no restore", async () => {
    await controller().request("A")
    rex.writeRecord(other)
    exit()
    expect(rex.calls()).toHaveLength(2)
    expect(rex.label()).toBe("A")
    expect(rex.record()).toEqual(other)
  })
})

describe("failures", () => {
  test("no server: one more try, then a wait for the next title", async () => {
    rex.setMode("inspect", "exit 4")
    const c = controller()
    await c.request("A")
    await Bun.sleep(300)
    await c.idle()
    expect(rex.calls()).toHaveLength(2)
    rex.setMode("inspect", "ok")
    await c.request("B")
    expect(rex.label()).toBe("B")
  })

  test("the retry gives the title", async () => {
    rex.setMode("rename", "exit 4")
    const c = controller()
    await c.request("A")
    rex.setMode("rename", "ok")
    await Bun.sleep(300)
    await c.idle()
    expect(rex.label()).toBe("A")
  })

  test("the block is gone: no more calls", async () => {
    rex.setMode("inspect", "exit 3")
    const c = controller()
    await c.request("A")
    await c.request("B")
    expect(rex.calls()).toHaveLength(1)
  })

  test("the block is gone one time: the title changes stop, and the exit restores", async () => {
    const c = controller()
    await c.request("A")
    rex.setMode("inspect", "exit 3")
    await c.request("B")
    rex.setMode("inspect", "ok")
    await c.request("C")
    expect(rex.renames()).toEqual(["A"])
    expect(rex.record()).toMatchObject({ before: "shell", written: ["A"] })
    exit()
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
  })

  test("the block is gone at exit: the record stays for the next start", async () => {
    await controller().request("A")
    rex.setMode("inspect", "exit 3")
    exit()
    expect(rex.record()).toMatchObject({ before: "shell", written: ["A"] })
  })

  test("a time limit: the retry gives the title", async () => {
    rex.setMode("inspect", "hang")
    const c = controller(1500)
    await c.request("A")
    expect(rex.renames()).toEqual([])
    rex.setMode("inspect", "ok")
    await until(() => rex.label() === "A")
    await c.idle()
  })

  test("an other error: no retry", async () => {
    rex.setMode("inspect", "exit 1")
    await controller().request("A")
    await Bun.sleep(150)
    expect(rex.calls()).toHaveLength(1)
  })

  test("a failed restore keeps the record for the next start", async () => {
    await controller().request("A")
    rex.setMode("rename", "exit 1")
    exit()
    expect(rex.label()).toBe("A")
    expect(rex.record()).toMatchObject({ before: "shell", written: ["A"] })
  })

  test("a record that cannot be written: the title shows, and the exit restores", async () => {
    rmSync(rex.agentHome, { recursive: true })
    writeFileSync(rex.agentHome, "")
    await controller().request("A")
    expect(rex.label()).toBe("A")
    exit()
    expect(rex.label()).toBe("shell")
  })
})

describe("exit", () => {
  test("the restore is complete when the listener returns, and no work runs after it", async () => {
    const c = controller()
    await c.request("A")
    exit()
    expect(rex.label()).toBe("shell")
    expect(rex.record()).toBeNull()
    await c.request("B")
    expect(rex.label()).toBe("shell")
  })

  test("a call that runs is ended first", async () => {
    const c = controller()
    await c.request("A")
    rex.setMode("rename", "late")
    const call = c.request("B")
    await until(() => rex.renames().length === 2)
    rex.setMode("rename", "ok")
    exit()
    expect(rex.label()).toBe("shell")
    await call
    // Without the kill, the call writes its label now.
    await Bun.sleep(1300)
    expect(rex.label()).toBe("shell")
  })

  test.each([[[]], [["A"]]])(
    "the server applies a rename after the exit (titles before: %j): the next start repairs it",
    async (titles) => {
      const c = controller()
      for (const title of titles) await c.request(title)
      rex.setMode("rename", "server-late")
      const call = c.request("B")
      await until(() => rex.renames().includes("B"))
      rex.setMode("rename", "ok")
      exit()
      await call
      expect(rex.label()).toBe("shell")
      expect(rex.record()).toMatchObject({ before: "shell" })
      await until(() => rex.label() === "B")

      await controller().request(null)
      expect(rex.label()).toBe("shell")
      expect(rex.record()).toBeNull()
    },
  )

  test("both calls at exit have one limit together", async () => {
    await controller().request("A")
    const limits: number[] = []
    class TimedCli extends RexCli {
      override inspectSync(limitMs: number) {
        limits.push(limitMs)
        Bun.sleepSync(100)
        return super.inspectSync(2000)
      }
      override renameSync(label: string, limitMs: number) {
        limits.push(limitMs)
        return super.renameSync(label, 2000)
      }
    }
    const store = new RecordStore(rex.agentHome, FAKE_BLOCK)
    restoreAtExit(new TimedCli(rex.pane()), store, undefined, 5000)
    expect(rex.label()).toBe("shell")
    expect(limits).toHaveLength(2)
    expect(limits[0]).toBeLessThanOrEqual(5000)
    expect(limits[1]).toBeLessThanOrEqual(4900)
    expect(EXIT_LIMIT_MS).toBe(500)
  })

  test("the exit listener goes after the listeners that are there", async () => {
    const host = (): void => {}
    process.on("exit", host)
    const before = process.listeners("exit")
    try {
      const store = new RecordStore(rex.agentHome, FAKE_BLOCK)
      const cli = new RexCli(rex.pane())
      await new PaneTitleController({ cli, store, block: FAKE_BLOCK, debug: () => {} }).request("A")
      const after = process.listeners("exit")
      expect(after).toHaveLength(before.length + 1)
      expect(after.slice(0, -1)).toEqual(before)
    } finally {
      for (const listener of process.listeners("exit")) {
        if (listener === host || !before.includes(listener)) process.off("exit", listener)
      }
    }
  })
})
