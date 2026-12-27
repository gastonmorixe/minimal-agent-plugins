/** Restore strict Responses argument shape on replay, not on the execution path. */
import { validateAgainstSchema } from "@minimal-agent/core/sdk/output-schema"

/** Only schemas successfully converted to strict parameters reach this helper. */
interface Schema {
  properties?: Record<string, Schema>
  items?: Schema
}

/** Walk in schema order, including nested object properties and array elements. */
function withNulls(value: unknown, schema: Schema): unknown {
  if (Array.isArray(value)) {
    const items = schema.items
    return items ? value.map((item) => withNulls(item, items)) : value
  }
  if (!schema.properties || value === null || typeof value !== "object") return value
  const input = value as Record<string, unknown>
  const out: Record<string, unknown> = Object.create(null)
  for (const [key, child] of Object.entries(schema.properties)) {
    out[key] = Object.hasOwn(input, key) ? withNulls(input[key], child) : null
  }
  return out
}

/**
 * Reverse the omission of optional nulls for compatible, parsed arguments.
 * Use the original schema for structural checks, not the strict schema that
 * requires the missing keys. Never remove unknown keys or invent a missing
 * required value. This is a shape check, not validation of scalar constraints
 * such as patterns: invalid values in a failed call must survive as sent.
 */
export function historyArguments(input: unknown, schema: object | undefined): string {
  if (typeof input === "string") return input
  if (
    schema &&
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    validateAgainstSchema(input, schema).valid
  ) {
    return JSON.stringify(withNulls(input, schema))
  }
  return JSON.stringify(input)
}
