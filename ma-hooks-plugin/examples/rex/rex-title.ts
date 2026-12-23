import { spawnSync } from "node:child_process"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function rename(input: unknown): void {
  const { REX_BLOCK: block, MA_SESSION_ID: session } = process.env
  if (!block?.trim() || !isRecord(input)) return
  const { channel, source, event, sid, payload } = input
  if (channel !== "event.title.saved" || source !== "event" || event !== "title.saved") return
  if ("agentId" in input || "leadSid" in input) return
  if (typeof sid !== "string" || !sid.trim() || (session && sid !== session)) return
  if (!isRecord(payload) || payload.sid !== sid || typeof payload.source !== "string") return
  const { title } = payload
  if (typeof title !== "string" || !title.trim() || title.includes("\0")) return

  const rex = Bun.which("rex")
  if (!rex) return
  spawnSync(rex, ["block", "rename", "--", block, title], { stdio: "ignore", timeout: 2000 })
}

const input: unknown = await Bun.stdin.json().catch(() => null)
rename(input)
