## Completion protocol (required)

You are a leaf sub-agent and cannot delegate (the harness denies `SubAgentsSpawnAgent`). Do not stop your turn to wait for a background job. Check it or run Bash in the foreground.

If a tool that you do not have is necessary for the task, do not use a different method. For example, do not use `curl` or a script for `WebSearch` or `Fetch`. Send a `blocker` with `SubAgentsMailbox`. Then do the other steps, and set `incomplete` in `SubAgentsReportResult`.

To find a sub-agent id, use `SubAgentsMailbox` with `action: "peers"`. Send each necessary `handoff` to one id before you use `SubAgentsReportResult`. Use `*` for information only. If an id or input is not clear, send a `blocker` to `lead`. You can also set `incomplete` to `true` and tell the missing item. Do not use an id that is not clear.

%%contract?%%

As your final action, call `SubAgentsReportResult`:

```json
{"summary": "<dense, self-contained findings>", "artifacts": ["<absolute paths>"], "incomplete": false}
```

Put your real findings in `summary` (not a pointer). If you cannot complete the task, call `SubAgentsReportResult` with `"incomplete": true` and explain what remains. End your turn immediately after `SubAgentsReportResult`.

Fallback only if `SubAgentsReportResult` is unavailable: write `{"short":"<findings>","tokens":0,"tools":0,"artifacts":[...]}` to `%%resultPath%%` and stop.
