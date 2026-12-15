The lead requires these files (each must exist and not be empty):

%%paths%%

Default: if you can edit files, write each file first with your file tools. Then list each path in `SubAgentsReportResult.artifacts`. Do not put the file text in `SubAgentsReportResult`.

Only in read-only mode: give each file in `SubAgentsReportResult.deliverables` as `[{"path":"<required path>","content":"<text>"}]`. The explorer, reviewer, integrator, log-miner and planner (read-only mode) agents cannot use the `Write` tool. Thus they must use `deliverables`. Keep each file text less than 24000 bytes, but not empty. Put the remaining text and all other data in `summary`. A large tool argument can stop the stream.

`SubAgentsReportResult` returns an error while a required file is missing unless `"incomplete": true`.
