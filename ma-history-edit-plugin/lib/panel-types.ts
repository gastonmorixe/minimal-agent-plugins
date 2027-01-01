/**
 * The view of the rewind panel: what this plugin sends and the CLI draws.
 *
 * The plugin owns each string and the choice of rows. The CLI owns the cells:
 * widths, cuts, colors, the band and the window around `selected`.
 *
 * The block between the 2 contract comments has a copy in the CLI repo, in
 * `src/ui/rewind-panel-types.ts`. The 2 blocks must be the same text. The test
 * `panel-types.sync.test.ts` in this folder compares them.
 */

// contract:begin
/** One full view of the panel. Each `editor.picker.set` payload carries a new one. */
export interface RewindPanelView {
  title: { text: string; tone: "normal" | "error" | "warn"; tail?: string }
  /** The list, or the actions. Absent while a prompt is staged and while the host waits. */
  rows?: readonly RewindRow[]
  /** The index of the selected row in `rows`. */
  selected?: number
  strip: readonly StripRow[]
  draftRow?: string
  keyRow: {
    question?: string
    busy?: string
    pairs: readonly { key: string; verb: string }[]
  }
  /** True when `Enter` must do nothing while a necessary row does not fit. */
  guardsEnter?: boolean
  /** The marker for the act. The plugin sends it before the write. */
  marker?: RewindMarkerData
}

/** One row of the list or of the actions. */
export type RewindRow =
  | {
      kind: "prompt"
      id: string
      number: number
      time: string
      parts: readonly TextPart[]
      tools?: number
      plus?: number
      edited?: boolean
    }
  /** One removed chat. `id` is its `removedChatId`. */
  | { kind: "removed"; id: string; time: string; text: string }
  /** The closed group of the older removed chats. */
  | { kind: "older"; count: number; text: string }
  | {
      kind: "other"
      id: string
      time: string
      origin: "agent" | "peer" | "timer" | "note"
      text: string
    }
  | { kind: "action"; id: string; label: string; hint: string }
  | { kind: "compaction"; time: string }
  | { kind: "message"; text: string }

/** One piece of the text of a prompt row. */
export type TextPart = { text: string; tone?: "chip" | "chipLost" }

/** One row of the strip under the list: what the act removes and what stays. */
export interface StripRow {
  label?: string
  labelTone?: "violet" | "dim" | "gold"
  parts: readonly {
    text: string
    tone?: "dim" | "gold" | "sky" | "violet"
    /** True for a part that a cut never removes. */
    keep?: boolean
  }[]
  cut: "parts" | "ellipsis"
}

/** The marker that the CLI prints in the scrollback after the act. */
export interface RewindMarkerData {
  /** The title line, with the time. */
  title: string
  rows: readonly { label: string; text: string }[]
  /** The way back, for example the `/undo` row. */
  tail?: string
  /** The full note for the model. The CLI gives it to `addSessionContext`. */
  note?: string
}
// contract:end
