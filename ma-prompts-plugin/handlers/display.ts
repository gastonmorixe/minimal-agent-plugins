import type { SidebandDisplayHandler } from "@minimal-agent/core/plugin-api/types/plugin"

/** Keep the exact prefix and case that the user typed. */
export function promptLabel({ ref, name }: Record<string, unknown>): string {
  if (typeof ref !== "string" || typeof name !== "string" || !/^\S[\w-]+$/.test(ref)) return ""
  return name.toLowerCase().startsWith(ref.slice(1).toLowerCase()) ? ref : ""
}

/** Use the submitted reference and snapshot, never the current prompt file. */
const display: SidebandDisplayHandler = (node, ctx) => {
  const ref = promptLabel(ctx.sideband.attrs(node))
  if (!ref || node.body === undefined) return
  if (ctx.mode === "label" || ctx.maxBytes === 0) return { label: ref }
  if (ctx.maxBytes !== undefined && Buffer.byteLength(node.body) > ctx.maxBytes) {
    const bytes = Buffer.from(node.body).subarray(0, ctx.maxBytes)
    return { label: ref, text: new TextDecoder().decode(bytes, { stream: true }), truncated: true }
  }
  return { label: ref, text: node.body }
}

export default display
