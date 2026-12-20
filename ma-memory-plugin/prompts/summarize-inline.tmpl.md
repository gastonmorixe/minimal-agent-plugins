The harness tells you to write a summary of the memory entries of the user for %%scopeFraming%%. Do not use tools. Do not continue the work on the task in this turn.

The full memory file is after this text. Each entry is one line in a markdown file. Most entries start with `- [#<id>] [<timestamp>] [session:<uuid>] <body>`. The id (for example, `#mp0sf575-bee2`) does not change.

Write markdown. Put the entries in groups by area:

## <Area name>

- <One sentence that tells the fact>. Sources: #id1, #id2

Rules:

- Make groups by part of the system or by area, not by date.
- Put the ids of the source entries after "Sources:" at the end of each line.
- Write one clear fact in each line. Give the file, the function or the cause when the entry has it.
- If two entries do not agree, use the newer entry. Write "replaces #previous-id".
- Do not add facts. If you are not sure, do not include the entry.
- Do not copy the bodies. Make them shorter.
- Keep the summary shorter than %%maxChars%% characters. The harness cannot read a longer summary.

Put the full summary in one `%%sideband:open memory-summary%%` tag, and end it with `%%sideband:close memory-summary%%`. Write no other text in your response.

The memory file:
