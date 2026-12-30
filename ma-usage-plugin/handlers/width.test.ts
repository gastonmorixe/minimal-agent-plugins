import { expect, it } from "bun:test"

import type { UiSetupContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { createStyleSlots } from "@minimal-agent/core/plugin-api/utils/style-slots"
import { emptyUsageReports } from "@minimal-agent/core/plugin-api/utils/usage-report"

import { DEFAULT_PERIOD_INDEX, renderOverlayFrame } from "../lib/overlay.ts"
import { closeOverlay } from "../lib/state.ts"
import { renderUsageReport } from "../lib/usage-render.ts"
import setup from "../ui/setup.ts"

import cmdUsage from "./cmd_usage.ts"
import onKey from "./on_key.ts"

it("uses the plain usage width before setup and reads the live width on each paint", () => {
  const reports = emptyUsageReports(0)
  for (const report of Object.values(reports)) {
    report.totals.turns = 1
    report.totals.tokens = 100
    report.byModel.push({ key: "a-long-model-name-for-width-tests", totals: report.totals })
  }
  let lines: string[] = []
  const ctx = {
    cwd: ".",
    packageDir: ".",
    env: {},
    abort: new AbortController().signal,
    emit(channel: string, payload?: unknown) {
      if (channel === "editor.footer.set") lines = (payload as { lines: string[] }).lines
    },
  }
  const usage = { report: () => reports.all, reports: () => reports }
  const command = (argv: string) =>
    cmdUsage({
      ...ctx,
      name: "usage",
      argv,
      rawLine: `/usage ${argv}`,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      host: { usage },
    })
  const reportAt = (cols: number) => ({
    kind: "notice" as const,
    lines: renderUsageReport(reports.all, { cols }),
  })
  expect(command("all")).toEqual(reportAt(80))

  let columns = 48
  const tui: UiSetupContext["tui"] = {
    capability: "ui.terminal",
    paletteJson: "{}",
    kit: createStyleSlots(),
    get columns() {
      return columns
    },
  }
  try {
    setup({ tui, pluginId: "usage", packageDir: "." })
    expect(command("all")).toEqual(reportAt(48))
    command("")
    expect(lines).toEqual(renderOverlayFrame(reports, DEFAULT_PERIOD_INDEX, 48, 6))
    columns = 100
    onKey({ key: "ArrowRight", result: {} }, ctx)
    expect(lines).toEqual(renderOverlayFrame(reports, 0, 100, 6))
    expect(command("all")).toEqual(reportAt(100))
    columns = 52
    onKey({ key: "ArrowLeft", result: {} }, ctx)
    expect(lines).toEqual(renderOverlayFrame(reports, DEFAULT_PERIOD_INDEX, 52, 6))
  } finally {
    closeOverlay()
    setup({} as UiSetupContext)
  }
  expect(command("all")).toEqual(reportAt(80))
})
