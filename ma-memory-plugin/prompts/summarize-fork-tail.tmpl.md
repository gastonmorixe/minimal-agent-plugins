Stop the work on the task for one step. Do not use tools.

Write a summary of the memory entries of the user for %%scopeFraming%%. The full memory file is after this text.

Each entry is one line in a markdown file. Most entries start with `- [#<id>] [<timestamp>] [session:<uuid>] <body>`. The id (for example, `#mp0sf575-bee2`) does not change. An agent can use `MemoryTool({action:"read", id})` to read the full body.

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
- Make the summary shorter than the memory file.

Write only the markdown summary. Do not write text before or after it.

The memory file:
