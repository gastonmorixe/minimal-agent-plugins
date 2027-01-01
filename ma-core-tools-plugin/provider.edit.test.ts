import { describe, expect, test } from "bun:test"

import { createCoreToolsSyntheticProvider } from "./provider.ts"

const provider = createCoreToolsSyntheticProvider()
const path = `/project/${"folder/".repeat(100)}file.ts`

describe("Edit recovery at the plugin entry", () => {
  for (const [kind, facts, reason, action] of [
    ["tool_text.Edit.not_read", { path }, "missing_read", "Wait for a successful result"],
    ["tool_text.Edit.stale", { path, status: "changed" }, "stale", "Reconsider the edit"],
    [
      "tool_text.Edit.stale",
      { path, status: "missing" },
      "stale",
      "Edit cannot change a file that does not exist",
    ],
    ["tool_text.Edit.not_found", { path }, "absent", "Copy exact text"],
    ["tool_text.Edit.multiple", { path, count: 2 }, "ambiguous", "Add more context to old_string"],
  ] as const) {
    test(`${kind} keeps the action before a long path with or without reason`, () => {
      const text = provider.text(kind, facts)
      expect(provider.text(kind, { ...facts, reason })).toBe(text)
      expect(provider.text(kind, { ...facts, reason: "future" })).toBe(text)
      expect(text).toStartWith(`Edit error: [${reason}]`)
      expect(text.slice(0, 96)).toContain(action)
      expect(text).toContain(path)
      // Only an ambiguous match has a use for replace_all.
      expect(text.includes("replace_all")).toBe(reason === "ambiguous")
    })
  }

  // The usual next step cannot help here, so the text names the step that can.
  for (const [name, kind, facts, expected] of [
    [
      "Edit of an absent file",
      "tool_text.Edit.not_read",
      { path, state: "absent" },
      `Edit error: [missing_read] Edit cannot change a file that does not exist. If the task needs the file, call Write to create it. The last Read found no file at ${path}.`,
    ],
    [
      "Edit of a file that Read refuses",
      "tool_text.Edit.not_read",
      { path, state: "unreadable" },
      `Edit error: [missing_read] Edit and Write cannot change this file. Ask the user before you change or replace it in a different way. Read cannot make a record for ${path}, because of its type or its size.`,
    ],
    [
      "Write of a file that Read refuses",
      "tool_text.Write.not_read",
      { path, state: "unreadable" },
      `Write error: Edit and Write cannot change this file. Ask the user before you change or replace it in a different way. Read cannot make a record for ${path}, because of its type or its size.`,
    ],
    [
      "Edit when Read opens a similar name",
      "tool_text.Edit.stale",
      { path, status: "missing", similar: "/project/Q" },
      `Edit error: [stale] Read the similar file with its exact name. Then send Edit with that name. Exact name: /project/Q. This file does not exist now: ${path}.`,
    ],
    [
      "Edit with no record when Read opens a similar name",
      "tool_text.Edit.not_read",
      { path, similar: "/project/Q" },
      `Edit error: [missing_read] Read the similar file with its exact name. Then send Edit with that name. Exact name: /project/Q. This file does not exist now: ${path}.`,
    ],
    [
      "Write when Read opens a similar name",
      "tool_text.Write.stale",
      { path, status: "missing", similar: "/project/Q" },
      `Write error: Read cannot help, because it opens a file with a similar name. To change that file, use its exact name. To create a new file, use a different path. Exact name: /project/Q. This file does not exist now: ${path}.`,
    ],
    [
      "Edit with a space where the similar name has U+202F",
      "tool_text.Edit.stale",
      { path: "dir x/a b.txt", status: "missing", similar: "/w/dir x/a\u202fb.txt" },
      "Edit error: [stale] Read the similar file with its exact name. Then send Edit with that name. Exact name: /w/dir x/a\u202fb.txt. Its name has U+202F where you sent a space. This file does not exist now: dir x/a b.txt.",
    ],
    [
      "Write with one space where the similar name has two characters",
      "tool_text.Write.stale",
      { path: "a b c", status: "missing", similar: "/w/a b \u00a0c" },
      "Write error: Read cannot help, because it opens a file with a similar name. To change that file, use its exact name. To create a new file, use a different path. Exact name: /w/a b \u00a0c. Its name has U+0020 U+00A0 where you sent a space. This file does not exist now: a b c.",
    ],
    [
      "Write with no current record",
      "tool_text.Write.not_read",
      { path },
      `Write error: No current Read record for ${path}. Read the file first. Then call Write again.`,
    ],
    [
      "Write when Read did not show some lines",
      "tool_text.Write.not_read",
      { path, state: "partial", unread: "6-5000" },
      `Write error: Write replaces the full file, but you did not read all of it. Not read: lines 6 to 5000. Call Read with offset=5 and continue until you have read all of them. Then call Write again. For a small change, or if Read does not show these lines in full, use Edit. File: ${path}`,
    ],
    [
      "Write when Read did not show one line",
      "tool_text.Write.not_read",
      { path, state: "partial", unread: "15" },
      `Write error: Write replaces the full file, but you did not read all of it. Not read: line 15. Call Read with offset=14 and continue until you have read all of them. Then call Write again. For a small change, or if Read does not show these lines in full, use Edit. File: ${path}`,
    ],
    [
      "Write when Read did not show many ranges",
      "tool_text.Write.not_read",
      { path, state: "partial", unread: "1-2,4,6-7,9,11", more: 3 },
      `Write error: Write replaces the full file, but you did not read all of it. Not read: lines 1 to 2, 4, 6 to 7, 9, 11 and 3 more ranges. Call Read with offset=0 and continue until you have read all of them. Then call Write again. For a small change, or if Read does not show these lines in full, use Edit. File: ${path}`,
    ],
    [
      "Write in the same answer as its Read",
      "tool_text.Write.not_read",
      { path, state: "same_answer" },
      `Write error: Write replaces the full file, but you sent this Write before you saw the result of Read. Examine that result first. If the change is still correct, call Write again. File: ${path}`,
    ],
    [
      "Write when Read cannot show a line",
      "tool_text.Write.not_read",
      { path, state: "cut", unread: "2" },
      `Write error: Write replaces the full file, but Read cannot show all of it. Do not read it again. Use Edit to change the file. Not shown in full: line 2. File: ${path}`,
    ],
    [
      "Edit with LF text on a CRLF file",
      "tool_text.Edit.not_found",
      { path, crlf: true },
      `Edit error: [absent] Send \\r\\n for each line break in old_string and new_string. The file uses CRLF line breaks. With CRLF, old_string occurs in ${path}`,
    ],
    [
      "Edit with more than one match",
      "tool_text.Edit.multiple",
      { path, count: 2 },
      `Edit error: [ambiguous] Add more context to old_string to make it unique. If all copies must change, set replace_all to true. old_string matches 2 locations in ${path}.`,
    ],
  ] as const) {
    test(`${name}: the exact text`, () => {
      expect(provider.text(kind, facts)).toBe(expected)
      // Bash has no Read check, no lock and no comparison: never a way around a refusal.
      expect(expected).not.toContain("Bash")
    })
  }

  test("Read above the limit names Bash only to show a part of the file", () => {
    expect(provider.text("tool_text.Read.too_large", { sizeMb: "60.0", limitMb: 50 })).toBe(
      "File is 60.0 MB. The read limit is 50 MB. Use Grep to search the file, or use Bash to show a part of it.",
    )
  })

  test("an unknown not_read state gives the usual text", () => {
    for (const kind of ["tool_text.Edit.not_read", "tool_text.Write.not_read"] as const) {
      expect(provider.text(kind, { path, state: "future" })).toBe(provider.text(kind, { path }))
    }
  })

  test("missing_read reports the missing record without ruling out a prior Read", () => {
    expect(provider.text("tool_text.Edit.not_read", { path })).toBe(
      `Edit error: [missing_read] Read the file first. Wait for a successful result before you send Edit. Use the path shown by Read. No current Read record for ${path}. This can happen if you did not read it or the file changed during Read.`,
    )
  })

  // A model stopped at the failed Read when the text did not say that the failure is expected.
  for (const [tool, status, expected] of [
    [
      "Write",
      "missing",
      `Write error: the file does not exist now (it existed at the last read): ${path}. If the task still needs it, call Read one time: it will fail, and that is expected. Then call Write again to create the file.`,
    ],
    [
      "Edit",
      "missing",
      `Edit error: [stale] Edit cannot change a file that does not exist. If the task still needs the file, call Read one time: it will fail, and that is expected. Then call Write to create the file. Reason: the file does not exist now (it existed at the last read): ${path}.`,
    ],
    [
      "Write",
      "changed",
      `Write error: the file changed after the last read: ${path}. Read the file again. Then call Write again.`,
    ],
    [
      "Edit",
      "changed",
      `Edit error: [stale] Read the file again. Reconsider the edit. Reason: the file changed after the last read: ${path}.`,
    ],
  ] as const) {
    test(`${tool}.stale gives the exact recovery steps for a ${status} file`, () => {
      expect(provider.text(`tool_text.${tool}.stale`, { path, status })).toBe(expected)
    })
  }

  for (const [reason, action] of [
    ["no_op", "Confirm the intended change. Do not retry the same input."],
    ["invalid_input", "Correct the input before you send Edit again."],
  ] as const) {
    test(`Edit.error puts ${reason} before the detail`, () => {
      const detail = `${path}: rejected`
      expect(provider.text("tool_text.Edit.error", { reason, detail })).toBe(
        `Edit error: [${reason}] ${action} ${detail}`,
      )
    })
  }

  test("Edit.error never infers a reason from the detail", () => {
    const detail = "no_op: invalid_input, old_string matches 2 locations"
    const expected = `Edit error: ${detail}`
    expect(provider.text("tool_text.Edit.error", { detail })).toBe(expected)
    for (const reason of ["future", false]) {
      expect(provider.text("tool_text.Edit.error", { detail, reason })).toBe(expected)
    }
  })

  test("the reason does not change Write or Edit success", () => {
    const reason = "no_op"
    expect(provider.text("tool_text.Write.error", { reason, detail: path })).toBe(
      `Write error: ${path}`,
    )
    expect(provider.text("tool_text.Edit.edited", { reason, path, replacements: 1 })).toBe(
      `File edited: ${path} (1 replacement(s))`,
    )
  })
})
