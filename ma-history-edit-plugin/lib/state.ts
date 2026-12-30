export interface PromptRow {
  userId: string
  text: string
}

interface Edit {
  draft: string
  target: PromptRow
  ordinal: number
  total: number
  backupSid: string
}

export type State =
  | { kind: "closed" }
  | { kind: "opening"; draft: string; token: number; started?: boolean }
  | { kind: "picking"; draft: string; rows: readonly PromptRow[]; selected: number; error?: string }
  | {
      kind: "staging"
      draft: string
      rows: readonly PromptRow[]
      selected: number
      target: PromptRow
      token: number
      started?: boolean
    }
  | (Edit & { kind: "editing" })
  | (Edit & { kind: "review"; replacement: string; selected: 0 | 1 })
  | (Edit & {
      kind: "committing"
      replacement: string
      token: number
      phase: "queued" | "running" | "accepted"
    })

let state: State = { kind: "closed" }
let cachedRows: readonly PromptRow[] = []
let nextToken = 1

/** Return the active history-edit UI state. */
export function getState(): State {
  return state
}

/** Replace the active history-edit UI state. */
export function setState(next: State): void {
  state = next
}

/** Identify one request across the asynchronous command bridge. */
export function takeToken(): number {
  return nextToken++
}

/** Return cached picker rows retained between command transitions. */
export function getCachedRows(): readonly PromptRow[] {
  return cachedRows
}

/** Replace cached picker rows. */
export function setCachedRows(rows: readonly PromptRow[]): void {
  cachedRows = rows
}

/** Called only by a host post-expand acknowledgement, never on commit failure. */
export function completeCommittedEdit(): void {
  state = { kind: "closed" }
}
