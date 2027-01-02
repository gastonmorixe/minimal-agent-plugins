/**
 * Each text of the rewind UI, in one place. The id of the design is in the comment.
 *
 * The functions are pure: numbers, times and names in, one text out. They do not
 * measure cells and they write no color, because the CLI does both. A text with
 * a ` · ` in it is a title. The parts of a strip row are separate texts.
 */

/** One pair of the key row: the key, and the act that it does. */
export interface KeyPair {
  key: string
  verb: string
}
const pair = (key: string, verb: string): KeyPair => ({ key, verb })

/** `1 file`, `2 files`. */
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

const prompts = (n: number): string => count(n, "prompt")
const replies = (n: number): string => count(n, "reply", "replies")
/** `prompts 6 to 9`, or `prompt 9`. */
const range = (from: number, to: number): string =>
  from === to ? `prompt ${from}` : `prompts ${from} to ${to}`

const ERROR_HEAD = { rewind: "✘ Not rewound.", undo: "✘ Not undone." } as const
const NOTHING_REMOVED = "Nothing was removed."
const LOOKS_LIKE = {
  agent: "a sub-agent report",
  peer: "a message from a peer",
  timer: "a timer",
  note: "a note",
} as const

/** The texts, without the pairs of the key row. */
export const copy = {
  // Status bar hints and menu texts
  escAgain: "Esc again to rewind", // T1
  menuRewind: "Go back to an earlier prompt", // T2
  menuUndo: "Bring back the chat that the last rewind removed", // T3
  nothingToRewind: "Nothing to rewind yet.", // L6
  nothingToUndo: "Nothing to undo.", // U2
  removedUnread: "⚠ The removed chats could not be read. Try /undo again.",

  // The list
  rewind: "Rewind", // L1
  turnRunning: "● turn running", // L1
  filter: (text: string) => `filter: ${text}▏`, // L2
  found: (n: number) => `${n} found`, // L2
  loading: "reading the chat…", // L3
  all: (n: number) => `all ${n}`, // L4
  noMatch: (text: string) => `No prompt has "${text}". Backspace to change the filter.`, // L5
  removedChat: "removed chat", // L7
  olderRow: (n: number) => count(n, "older removed chat"), // L8
  olderTitle: "older removed chats",
  removedChats: "removed chats", // L9
  edited: "edited", // L7, B1

  // Counts
  prompts,
  replies,
  range,
  toolCalls: (n: number) => count(n, "tool call"),
  laterPrompts: (n: number) => count(n, "later prompt"), // G1
  notTyped: (n: number) => `${n} not typed`, // G1

  // The strip
  goesAway: "Goes away",
  first: "first",
  last: "last",
  stays: "Stays",
  comesBack: "Comes back",
  replySoFar: "the reply so far",
  turnStops: "the running turn stops first",
  contextUp: (before: number, after: number, estimate: boolean) =>
    `⚠ context goes up: ${before}% to ${estimate ? "about " : ""}${after}%`, // G2
  compactedAfter: "⚠ context compacted after this point", // G2 with no percent
  compactedShort: "⚠ compacted", // G2, short form
  nobodyTyped: (origin: keyof typeof LOOKS_LIKE) =>
    `⚠ Nobody typed this. It looks like ${LOOKS_LIKE[origin]}.`, // G3
  imageChip: (n: number) => `[Image ${n}]`,
  imageLost: (n: number) => `⚠ Image ${n} does not come back. Attach it again before you send.`, // G4
  imagesLost: (n: number) => `⚠ ${n} images do not come back. Attach them again before you send.`, // G4
  noFile: "no file edited",
  files: (n: number) => `${count(n, "file")} edited`, // G5
  filesShort: (n: number) => (n === 0 ? "no file" : count(n, "file")),
  noBash: "no Bash command",
  bash: (n: number) => `${count(n, "Bash command")}: not tracked`, // G6
  bashShort: (n: number) => (n === 0 ? "no Bash" : `${n} Bash`),
  agents: (n: number) => `${count(n, "agent")} started`, // G6
  agentsShort: (n: number) => count(n, "agent"),
  jobs: (n: number) => `${count(n, "job")} started`, // G6
  tasks: (n: number) => `${count(n, "task")} added`, // G6
  timers: (n: number) => count(n, "timer"), // G6
  peerMessages: (n: number) => `${count(n, "message")} sent to peers`, // G6
  queued: (n: number) => `⧗ ${n} queued`, // G6
  queuedAfter: (n: number) => `⧗ ${n} queued: sent after your prompt`, // G6
  draft: "draft", // G7, short form

  // The strip of a removed chat
  fromTo: (text: string, from: string, to?: string) =>
    `${text}, from ${from}${to === undefined ? "" : ` to ${to}`}`, // U1
  removedAt: (time: string) => `the chat that was removed at ${time}`,
  yourTry: (time: string) => `your try of ${time}`, // U2
  yourChatNow: "your chat of now", // U2, an older removed chat
  savedFirst: (many: boolean) => (many ? "They are saved first." : "It is saved first."), // U2
  savedShort: (isTry: boolean) => `your ${isTry ? "try" : "chat"} is saved`,
  noNewTry: (after: "rewind" | "undo") => `nothing. You sent no prompt after the ${after}.`, // N7e
  nothing: "nothing",
  allFiles: "all files, as they are now",
  allFilesShort: "all files",
  editedAfter: (n: number, after: "rewind" | "undo") =>
    `all files, as they are now: ${n} edited after the ${after}`,

  // The staged editor
  stagedHead: "↶ Rewind", // B1, B2
  toPrompt: (n: number, of: number) => `to prompt ${n} of ${of}`, // B1, N1
  toRecord: (time: string, after: number, of: number) =>
    after > 0 ? `to ${time}, after prompt ${after} of ${of}` : `to ${time}, before prompt 1`, // B2, N1u
  nothingRemoved: "nothing removed yet", // B1

  // Key row: questions and states
  askSame: "⚠ Send the same prompt again?", // Q1
  askStop: "⚠ Stop the running turn?", // Q2, Q2s, Q5
  askMany: (p: number, r: number) => `⚠ Remove ${prompts(p)} and ${replies(r)}?`, // Q6, Q6s
  stopping: "● Stopping the turn…", // Q2
  compacting: "Compacting. Enter works when it ends.", // Q3
  emptyText: 'Type a prompt. To send nothing: Esc, then → and "Rewind and stop".', // Q4
  waits: (n: number | undefined) =>
    `${n === undefined ? "Your old prompt" : `Prompt ${n}`} waits below. Send it, change it, or clear it to get your draft back.`, // K7
  waitsShort: (n: number | undefined) =>
    `${n === undefined ? "Your old prompt" : `Prompt ${n}`} waits below. Clear it for your draft.`, // K7, short form

  // The actions
  actionEdit: {
    label: "Edit and send",
    hint: "The prompt goes to the editor. Nothing is removed until you send.",
  }, // A0
  actionStop: {
    label: "Rewind and stop",
    hint: "Go back now and send nothing. The prompt waits in the editor.",
  }, // A1

  // Errors
  errorChanged: (act: "rewind" | "undo") =>
    `${ERROR_HEAD[act]} The chat changed at the same time. ${NOTHING_REMOVED}`, // E1
  errorGone: (n: number | undefined) =>
    `⚠ ${n === undefined ? "That prompt" : `Prompt ${n}`} is no longer in the chat. ${NOTHING_REMOVED}`, // E2
  errorGoneUndo: `⚠ That removed chat is not there now. ${NOTHING_REMOVED}`, // E2 for an undo
  goneWhy: "Another window of this session changed the chat while you edited.", // E2
  goneKept: "Your text is kept. It stays in the editor as a draft.", // E2
  errorSave: (act: "rewind" | "undo") =>
    `${ERROR_HEAD[act]} The chat could not be saved. ${NOTHING_REMOVED}`, // E3
  errorBusy: (act: "rewind" | "undo") =>
    `${ERROR_HEAD[act]} The session is busy. ${NOTHING_REMOVED}`, // E4

  // The marker
  rewoundHead: "↶ Rewound", // N1, N1u
  nothingSent: "nothing sent", // N1
  removed: "Removed",
  lastKept: "Last kept",
  back: "Back",
  noLonger: "The model no longer has them.", // N2
  chatAfter: (time: string) => `the chat after ${time}`,
  startsAgain: "nothing. The chat starts again.",
  quote: (n: number, prompt: string, reply: string) =>
    `❯ ${n} "${prompt}"${reply ? ` · "${reply}"` : ""}`, // N3
  lastReply: (text: string) => `The last reply: "${text}"`, // N6, the row Back
  noFileAfter: "no file edited after this point",
  editedFile: (name: string) => `1 edited file, as it is now: ${name}`, // N4
  editedFiles: (n: number) => `${n} edited files, as they are now`, // N4
  told: "The model is told.", // N4
  toldLater: "The model is told with your next prompt.", // N4, after a stop
  toldChanged: (n: number) => `The model is told that ${n} changed.`,
  undoBack: "/undo brings the chat back", // N4
  undoHead: "↶ Undo", // N6
  chatIsBack: (from: string, to: string) => `the chat of ${from} to ${to} is back`, // N6
  isBack: (what: string) => `${what} is back`, // N6
  tryGone: (time: string, p: number, r: number) =>
    `your try of ${time} above: ${prompts(p)} and ${replies(r)}.`, // N7
  chatGone: (from: string, to: string, p: number, r: number) =>
    `your chat of ${from} to ${to}: ${prompts(p)} and ${replies(r)}.`, // N7, an older removed chat
  undoAgain: "/undo again brings your try back", // N7
  undoBackIt: "/undo brings it back", // N7, an older removed chat

  // The note to the model
  noteRewind: (to: string) => `The user went back to ${to}.`, // M1
  noteRemoved: (from: number, to: number) =>
    from === to
      ? `Prompt ${from} and its replies are removed.`
      : `Prompts ${from} to ${to} and their replies are removed.`, // M1
  noteRemovedAfter: "The chat after that point is removed.",
  noteFiles: (names: string) =>
    `These files changed after that point and stay as they are: ${names}.`, // M1
  noteUndo: (what: string) => `The user brought back ${what}.`, // M1 for an undo
  noteBack: (from: number, to: number) =>
    `${range(from, to)} and ${from === to ? "its" : "their"} replies`,
  noteUndoFiles: (names: string) =>
    `These files changed in the removed try and stay as they are: ${names}.`, // M1 for an undo
  andMore: (names: string, n: number) => `${names} and ${n} more`,
  noteTime: (act: "rewind" | "undo", time: string) => `(${act} at ${time})`, // M1
} as const

const ESC_LIST = pair("Esc", "back to the list")
const ESC_BACK = pair("Esc", "back")
const ESC_CLOSE = pair("Esc", "close")
const SELECT = pair("↑↓", "select")
const DOWN = pair("↓", "select")
const MORE = pair("→", "more")

/** The pairs of the key row in each state. */
export const keys = {
  /** K1. A row that nobody typed has no actions, so `more` is absent there. */
  list: (showAll: boolean, more: boolean): KeyPair[] => [
    pair("Enter", "edit"),
    ESC_CLOSE,
    SELECT,
    ...(more ? [MORE] : []),
    pair("Tab", showAll ? "typed only" : "show all"),
    pair("type", "to filter"),
  ],
  /** K2 */
  filter: (more: boolean): KeyPair[] => [
    pair("Enter", "edit"),
    pair("Esc", "clear filter"),
    SELECT,
    ...(more ? [MORE] : []),
  ],
  noMatch: [pair("Esc", "clear filter")],
  close: [ESC_CLOSE], // L3
  removed: [pair("Enter", "undo"), ESC_CLOSE, DOWN], // K3
  removedOlder: [pair("Enter", "undo to this chat"), ESC_BACK, DOWN], // K3
  olderRow: [pair("Enter", "show"), ESC_CLOSE, DOWN], // L8
  staged: [pair("Enter", "rewind and send"), ESC_LIST], // K4
  stagedRunning: [pair("Enter", "stop, rewind and send"), ESC_LIST], // K5
  actionEdit: [pair("Enter", "edit"), ESC_BACK, SELECT], // K6
  actionStop: [pair("Enter", "rewind, send nothing"), ESC_BACK, SELECT], // K6
  askSend: [pair("Enter", "rewind and send"), ESC_BACK], // Q1, Q6
  askStopSend: [pair("Enter", "stop, rewind and send"), ESC_BACK], // Q2
  askStopRewind: [pair("Enter", "stop and rewind"), ESC_BACK], // Q2s
  askStopUndo: [pair("Enter", "stop and undo"), ESC_BACK], // Q5
  askNothing: [pair("Enter", "rewind, send nothing"), ESC_BACK], // Q6s
  tryAgain: [pair("Enter", "try again"), ESC_LIST], // E1, E3, E4
  tryAgainList: [pair("Enter", "try again"), ESC_CLOSE], // the same, for an undo in the list
  tryAgainOlder: [pair("Enter", "try again"), ESC_BACK], // the same, in the opened group
  gone: [ESC_LIST], // E2
}
