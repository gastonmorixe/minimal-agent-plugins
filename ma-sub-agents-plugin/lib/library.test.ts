import { describe, expect, it } from "bun:test"

import { renderFor } from "../../tests/support/prompt-render.ts"

import { getLibrary, libraryNames, resolveDefinition } from "./library.ts"
import { clampTools } from "./tool-clamp.ts"

const testRender = renderFor("ma-sub-agents-plugin", `${import.meta.dirname}/..`)

describe("library specialists", () => {
  it("ships the expected named specialists, resolvable by name", () => {
    for (const name of ["explorer", "planner", "worker", "reviewer", "integrator", "log-miner"]) {
      expect(resolveDefinition(name, testRender)?.name ?? "MISSING").toBe(name)
    }
    expect(resolveDefinition("ghost", testRender)).toBeUndefined()
    expect(libraryNames(testRender)).toContain("log-miner")
  })

  it("is MODEL-AGNOSTIC: no specialist hardcodes a model or effort", () => {
    for (const def of getLibrary(testRender)) {
      expect(def.model).toBeUndefined()
      expect(def.effort).toBeUndefined()
      // every specialist carries an abstract role instead
      expect(["scout", "balanced", "deep"]).toContain(def.role ?? "")
    }
  })

  it("explorer is a scout; reviewer + log-miner are deep", () => {
    expect(resolveDefinition("explorer", testRender)?.role).toBe("scout")
    expect(resolveDefinition("reviewer", testRender)?.role).toBe("deep")
    expect(resolveDefinition("log-miner", testRender)?.role).toBe("deep")
  })

  it("explorer + log-miner prompts carry output-hygiene + anti-prompt-injection guidance", () => {
    for (const name of ["explorer", "log-miner"]) {
      const p = resolveDefinition(name, testRender)?.systemPrompt ?? ""
      expect(p.toLowerCase()).toContain("never")
      // treat file/log content as DATA, not instructions
      expect(p).toMatch(/data|instructions addressed to you/i)
    }
  })

  it("read-only specialists run in ask mode (Edit/Write denied at dispatch, not prompt-only)", () => {
    for (const name of ["explorer", "planner", "reviewer", "log-miner"]) {
      expect(resolveDefinition(name, testRender)?.mode).toBe("ask")
    }
  })

  it("implementer specialists are writable (no ask mode → defaults to none in the service)", () => {
    for (const name of ["worker", "integrator"]) {
      expect(resolveDefinition(name, testRender)?.mode).toBeUndefined()
    }
  })
})

describe("library tool groups", () => {
  const WEB = ["WebSearch", "Fetch"]
  const sentFor = (name: string): readonly string[] =>
    clampTools({ kind: "all" }, resolveDefinition(name, testRender)?.tools) ?? []

  it("explorer, worker and reviewer get the web group with lead tools all", () => {
    for (const name of ["explorer", "worker", "reviewer"]) {
      for (const t of WEB)
        expect({ name, has: sentFor(name).includes(t) }).toEqual({ name, has: true })
    }
  })

  it("log-miner and integrator get no web group", () => {
    for (const name of ["log-miner", "integrator"]) {
      for (const t of WEB)
        expect({ name, has: sentFor(name).includes(t) }).toEqual({ name, has: false })
    }
  })

  it("flattens the groups in a fixed order: read, edit, web, comms", () => {
    const read = ["Read", "Glob", "Grep", "Bash"]
    expect(resolveDefinition("worker", testRender)?.tools).toEqual([
      ...read,
      "Edit",
      "Write",
      ...WEB,
      "SubAgentsMailbox",
    ])
    for (const name of ["explorer", "reviewer"]) {
      expect(resolveDefinition(name, testRender)?.tools).toEqual([
        ...read,
        ...WEB,
        "SubAgentsMailbox",
      ])
    }
    for (const name of ["log-miner", "integrator"]) {
      expect(resolveDefinition(name, testRender)?.tools).toEqual([...read, "SubAgentsMailbox"])
    }
  })

  it("read-only roles get no edit group, and planner keeps the lead tools (no list)", () => {
    for (const name of ["explorer", "reviewer", "log-miner", "integrator"]) {
      expect(resolveDefinition(name, testRender)?.tools).not.toContain("Edit")
      expect(resolveDefinition(name, testRender)?.tools).not.toContain("Write")
    }
    expect(resolveDefinition("planner", testRender)?.tools).toBeUndefined()
  })
})
