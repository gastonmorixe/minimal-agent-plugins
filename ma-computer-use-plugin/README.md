# ma-computer-use-plugin

Full control of the Mac for [minimal-agent][ma], in two layers:

1. **Accessibility (AX)** - inspect and interact with the real UI tree (preferred).
2. **Raw input** - synthesize mouse/keyboard at coordinates + screenshots (last resort).

Exposes one tool: **`Computer`** (an `action` enum, like `ChromeCDP`).

See [`docs/lifecycle-and-paths.md`](docs/lifecycle-and-paths.md) for a concise reference on build triggers, daemon lifecycle, and filesystem paths under `~/Library/`.

[ma]: https://github.com/gastonmorixe/minimal-agent-core

## Architecture

```
agent ──Computer tool──► handlers/computer.ts (bun, thin client)
                              │ fetch(http://localhost/<route>, {unix: cud.sock})
                              ▼
                       cud.sock (unix domain socket)
                              ▼
              ComputerUseHelper  (one Swift Mach-O binary, ad-hoc signed)
                ├─ HTTPServer   tiny HTTP/1.1 over AF_UNIX
                ├─ Router       route → service, JSON in/out, perms + safety gates
                ├─ Permissions  AX / Screen Recording / Input Monitoring
                ├─ AXService    snapshot / find / describe / perform / get / set
                ├─ InputService CGEvent mouse + keyboard + scroll + type
                ├─ Screenshot   ScreenCaptureKit one-shot
                └─ Safety       kill switch, bounds clamp, rate limit, action log
```

The daemon is one Mach-O binary that `swiftc` makes. It needs no `.app` bundle
and no `Info.plist`. When a terminal (or the CLI in a terminal) starts the helper,
macOS uses the Accessibility, Screen Recording and Input Monitoring grants of that
**terminal app**.
The helper signature does not change the grants. So give the grants to the
terminal app that runs minimal-agent, not to `ComputerUseHelper`.

IPC is HTTP-over-unix-socket, mirroring `ma-chrome-cdp-plugin`, so the bun client
(`lib/client.ts`) is the proven pattern. A unix socket is a filesystem object, not
"network", so it never triggers the macOS Local Network prompt.

## Requirements

- macOS 14+ (ScreenCaptureKit floor, built/tested on macOS 26).
- `swiftc` (Xcode or the Command Line Tools) and `bun`. `build` needs nothing more.
- Signing is off by default. The linker gives the binary an ad-hoc signature, the
  same on a dev Mac and on CI. `build` never reads the keychain for an identity.
- To sign, set `MA_CU_SIGN_IDENTITY` (for example
  `Developer ID Application: Your Name (TEAMID)`). Then `build` runs
  `codesign --force --options runtime --sign "$MA_CU_SIGN_IDENTITY"`.
- Legacy and optional: `cud notarize` makes a Release `.app` with `xcodegen` +
  `xcodebuild`. It needs a **Developer ID Application** identity in the keychain,
  App Store Connect API key credentials (see "Notarization" below), and the
  `MA_CU_TEAM_ID` and `MA_CU_BUNDLE_ID` values of `native/project.yml`.
  `fastlane` is optional.

## One-time setup

```bash
cd ma-computer-use-plugin

# 1. Compile native/build/ComputerUseHelper (swiftc) and run its --selftest.
bun run bin/cud.ts build

# 2. Fire the permission prompts and open the right Settings panes.
bun run bin/cud.ts prompt

# 3. In System Settings > Privacy & Security, enable the TERMINAL app that runs
#    minimal-agent (for example iTerm or Terminal) under:
#      - Accessibility            (drive + read the UI, required)
#      - Screen & System Audio Recording  (required for screenshot)
#      - Input Monitoring         (required for input: the helper stops when you are active)

# 4. Quit the terminal app and open it again, then restart the helper, so the
#    new grant takes effect.
bun run bin/cud.ts restart

# 5. Confirm.
bun run bin/cud.ts status     # should print perms ax:true screen:true input:true
```

The monorepo checkout loads it automatically. For one project, symlink it into the project plugin root:

```bash
ln -s "$PWD" <project>/.agents/minimal-agent/plugins/ma-computer-use-plugin
```

## Control CLI (`bin/cud.ts`)

| command              | what                                                                            |
| -------------------- | ------------------------------------------------------------------------------- |
| `build`              | `swiftc` → `native/build/ComputerUseHelper` (ad-hoc), `--selftest`, stamp       |
| `build --if-needed`  | the same, but only when the binary is not good or the sources changed           |
| `notarize`           | legacy, opt-in: Release `.app` + Developer ID sign + notarytool submit + staple |
| `start`              | launch the helper binary as a detached daemon                                   |
| `stop`               | terminate the daemon                                                            |
| `restart [--force]`  | stop + start (needed after a permission grant), see "After a pull"              |
| `status`             | running? + ping the socket (shows version, protocol + perms)                    |
| `logs [N]`           | tail the daemon log                                                             |
| `perms`              | print permission status (runs the binary `--check`)                             |
| `prompt`             | fire permission prompts + open Settings (runs `--prompt`)                       |
| `disable` / `enable` | the kill switch (refuse / allow mutating actions)                               |

The handler and the CLI start `CUD_HELPER` (env) when it is set, else
`native/build/ComputerUseHelper`. They never start the legacy `.app`: it gives no
`protocol`, so the handshake would stop it on each call.

The handler also **auto-starts** the daemon on first tool use, so the agent doesn't
have to call `start`. You still must `build` and grant permissions once.

### When the helper stops

Each process that uses `Computer` has a lease file, `<socket>.leases/<pid>`. The helper
checks these files each second. A session of the CLI is one process. A web server is one
process for all its sessions, so it keeps its lease until the server stops.

1. The helper stops 10 s after the last process with a lease ended, if no request comes in that time.
   The full time from the close to the exit is 15 s maximum. Measured: 10.2 to 11.7 s.
2. A process that crashes or gets `kill -9` leaves its file. The helper sees that the process
   is dead, removes the file and stops. Measured: 11.2 s.
3. While one other process has a lease, the helper stays, also when no request comes.
4. A process that sends no call for 24 hours loses its lease. If there is no other lease, the
   helper stops. The next call starts a new one, with no error.
5. A helper that never saw a lease, for example after `cud start`, stops only when the lease
   folder exists and no request came for 10 minutes. With no folder, it does not stop itself.
6. `CUD_IDLE_MS` replaces the 10 s and the 10 minutes with your time.
7. If the helper cannot read the lease folder, it does not stop. If you delete the folder, the
   helper sees no lease and stops after 10 s. The next call starts a new one.
8. The time while the Mac sleeps does not count for the 10 s and the 10 minutes. It counts for
   the 24 hours, because that is the age of a file. There was no test with a real sleep.
9. If a session cannot read or write its lease file, the action is not sent, and the error has the
   path and the cause, for example `EACCES`. A ping or a start of the helper can come before it.

Before it stops, the helper releases the mouse button and the keys that it holds. A call that
comes during the exit gets a new helper. The new helper waits for the lock of the old one,
so two helpers never use one socket.

Known limit: a session with older plugin code sends no second ping. Its call can still fail
when it comes at the moment of the exit.

### Protocol handshake

`ping` gives `protocol` (`Router.protocolVersion` in Swift, `HELPER_PROTOCOL` in
`lib/client.ts`, now `3`). An old helper (an older build, for example the legacy
`.app`) can still hold the socket. Its ping gives no `protocol` or a lower one, and
it has no `targets` route or no human-input detector. When the binary on the disk is
good (see "After a pull" below), the handler:

1. Sends `SIGTERM` to the pid that the ping gave. It never kills another pid, pid 1
   or its own pid.
2. Waits up to 2 s until that process ends.
3. Starts the new helper and pings it again.

A ping with no answer in 2 s (the helper is busy with a long request) gives the
error "the computer-use helper is busy with another request, try again". The
handler stops such a helper and starts a new one only when no other live session and
no other active call uses it. A spawn lock
(`<socket>.spawn.lock`) lets one caller at a time stop or start a helper. When a
helper that this handler started is old itself, later calls give the same error
and do not stop it again.

If the old helper does not stop in 2 s, the handler sends `SIGKILL`. But when another
live session uses the old helper, the handler does not send it, and the error names the
pids of those sessions. This limit is only for the replacement of an old helper.
`cud stop`, `cud restart` and the recovery after a screenshot timeout can send
`SIGKILL` also when another live session uses the helper.

The recovery after a failed call does not stop the helper while another call of the same
session is active. The agent then gets the text "The helper is busy with another call of
this session".

If the old helper cannot be stopped, the error tells the user to quit the
`ComputerUseHelper` process. Increase both numbers
together when a route or a field changes in a way that an old helper cannot serve.

All checkouts and the compiled CLI share one socket. So `ping` also gives
`helperVersion` (`Router.helperVersion` in Swift, `HELPER_VERSION` in
`lib/client.ts`, now `17`), and the handler uses these rules in this sequence. Each
stop here needs a good binary on the disk:

1. A lower `protocol`, or none: stop the helper and start this one.
2. A higher `protocol`: keep the helper. A client never stops a newer helper.
3. A lower `helperVersion` (none counts as `0`): stop the helper and start this one.
4. A higher `helperVersion`: keep the helper.
5. The same `helperVersion` at the same path, with another size or mtime: stop
   the helper and start this one. This is a rebuild of the same version.
6. The same `helperVersion` at another path: keep the helper. The code is the same.

The handler does not compare the mtime of two paths. The mtime is the time of the
build or of the extract, not the age of the code. Increase both `helperVersion`
numbers together on each change to the helper code that clients must get.

### After a pull

A pull can bring a newer client, but it does not build the helper. So `cud build` writes
`native/build/ComputerUseHelper.stamp.json`, with the hash of the binary, the hash of the
Swift sources and the two versions. The binary is **good** when the stamp has the hash of
the file on the disk, and no version is lower than the client needs. A helper that is
embedded in the same compiled CLI as this plugin is also good.

| Helper that answers the ping      | Good binary | No good binary                            |
| --------------------------------- | ----------- | ----------------------------------------- |
| Correct or newer version          | used        | used                                      |
| Correct version, the file changed | replaced    | used                                      |
| Older version, the same protocol  | replaced    | not stopped: reads work, input is refused |
| Older protocol                    | replaced    | not stopped: all calls are refused        |

1. A refused call sends nothing to the helper. One input step refuses the full `batch`.
   `perms` with `prompt: true` is also refused. Reads need version 6 or newer.
   A `batch` pings again before its first input. When the helper changed or does not
   answer, the batch stops with the code `helper_changed` and sends no input. A client
   cannot close this window fully: another client can still replace the helper between a
   ping and a later request.
2. The error gives the agent the full command, `cud build --if-needed`. After it, the next
   `Computer` call replaces the helper.
3. A helper that does not answer the ping can be stopped also with no good binary, with the
   limits above.
4. The recovery after a failed call and `cud restart` stop a helper that answers only when
   the binary is good, or when the helper has the correct version and runs that same file.
   They do not stop a newer helper. `cud restart --force` skips this check. `cud stop` has no such check.
5. A binary from before the stamp works as before. It needs one `cud build --if-needed`
   before the client can replace an older helper with it.

`cud build --if-needed` is safe to repeat, also from two sessions at once, and it asks no
question. It does not stop or start the helper.

| Exit code | Meaning                                                         |
| --------: | --------------------------------------------------------------- |
|         0 | The binary is good, or the build made a good one                |
|         3 | No Swift compiler: install the Command Line Tools               |
|         1 | Another failure, with the cause on stderr. The old binary stays |

The stamp prevents mistakes. It is not a security control.

## Tool usage (`Computer`)

AX-first. The tool and parameter descriptions in `manifest.json` are the agent-facing guide. Quick tour:

```jsonc
{"action":"apps"}                                    // list GUI apps
{"action":"open","bundleId":"com.apple.Safari","url":"https://example.com"} // start or show an app, open a page
{"action":"snapshot","bundleId":"com.apple.TextEdit"} // one line for each control, with its handle
{"action":"snapshot","format":"text"}                 // the readable content, no handles
{"action":"snapshot","format":"json","flatten":false} // all elements as JSON, as a tree
{"action":"find","role":"AXButton","title":"Bold"}    // search the tree
{"action":"perform","el":"e7","axAction":"AXPress"}   // click a real element
{"action":"setValue","el":"e12","value":"hello"}      // set a text field
{"action":"mouse","op":"click","x":260,"y":150}       // raw click (points, top-left)
{"action":"mouse","op":"path","windowId":4711,"box":[300,200,900,630],"view":[1000,700],"curve":true,"strokes":[[100,600,500,80,900,600],[300,350,700,350]]} // draw
{"action":"type","text":"hello world"}                // inject text into focus
{"action":"key","combo":"cmd+s"}                      // shortcut
{"action":"targets","bundleId":"com.apple.TextEdit"} // display + window ids
{"action":"screenshot","maxSize":1200}                // main display, long edge <= 1200 px
{"action":"screenshot","mode":"area","x":0,"y":0,"w":800,"h":600}
{"action":"screenshot","mode":"window","windowId":4711} // one window, also covered parts
{"action":"screenshot","mode":"app","bundleId":"com.apple.finder"}
{"action":"perms","prompt":true}                      // request missing permissions
```

Coordinates are **logical points, top-left origin**, across all displays. AX `bbox`
is `[x,y,w,h]` in the same space, so click an element at `x=bbox[0]+bbox[2]/2`,
`y=bbox[1]+bbox[3]/2`.

### Draw with `path`

`mouse` with `op:"path"` draws 1 to 300 freehand strokes in one call, also as a step of a
`batch`. A stroke is a flat list `[x,y,x,y]` of 2 points or more: button down, moves, button up.

1. `view` is the drawing space, and `box` is the canvas in screen points. The plugin uses one
   scale for x and y and puts the drawing in the center. With no `view`, the points are screen
   points, and `box` is an error.
2. `curve: true` gives a smooth curve through the points. The plugin calculates it and adds
   points where the curve bends, so the drawing takes more time.
3. `windowId` or `pid` is necessary. With only a `pid`, the focused window of the app is the target.
   With none, nothing is drawn, and the error names the front window at the points. The plugin does
   not fill it in, because a different window can be in front now.
4. The helper refuses the full plan before the first stroke when a point is outside the window
   (`point_not_in_window`), or when the time is too short (`path_too_long_for_time`, with `fits`).
5. The result gives `completed` and `total`, also after a stop. `partial: true` means that a part
   of the next stroke is drawn too. After a stop the button is up.
6. Before each stroke, the helper checks the kill switch, the front app, the window frame, the
   element at the first point and the time that remains. In a long stroke it checks the app and
   the window again after each 11 moves, and it stops when the window gives no answer in 0.25 s or
   the time ends. `window_changed` means that the window moved, closed or
   lost its place. A stroke that starts on a password field gives `secure_field`.
7. One `path` is one entry of the rate limit, the same as one `drag` or one `type`.
8. The action log has the number of strokes and points, not the points.

Before the first stroke, the plugin reads the controls of the window (`lib/path-start.ts`):

1. When a stroke starts on or near a control, or in a panel, nothing is drawn. The error
   `path_starts_on_control` has the stroke indexes and, when the tree is complete, `freeArea`. With
   one open dialog, `freeArea` is in it when all starts are in it. If not, or with two open
   dialogs, there is none.
2. A panel is 3 rows of controls or more, one below the other, 250 points wide or less. A dialog is
   not a control, so a drawing can start in it. For such a start, only the controls of that dialog
   and all menu items of the window count, not the rest of the page behind it.
3. For a start on a control on purpose, for example on a slider, use `drag`, or `down`, `move` and
   `up` in a `batch`. They have no such check, and keep the checks of the helper.
4. With only a `pid`, it reads the window of the app that is in front at the starts. The helper
   draws in the focused window, and refuses a start that a different window covers.
5. The check never stops a drawing because it could not run. Then the result has `startCheck`, for
   example when the app gives no answer in 1 s, or when the starts are in two windows. A `batch` has
   one read only, so there it also comes when windows of the app overlap at a start. It also comes
   when the tree was cut and no bad start was found.
6. It does not find a panel or a button that is not in the Accessibility tree, or a popover
   above a dialog when it is smaller than 100 x 100 or has no dialog role.
7. It can refuse a good start: on a shape that a canvas app shows as a button or a link, in a small
   signature field with the role of a control, or where a scroll area hides a control that is still
   in the tree. Then use the operations of rule 3.

The plugin also adds small steps, because a drawing app that smooths the pointer cuts ends and corners:

1. The end of each stroke gets 9 steps of 1 or 2 points (`SETTLE_STEPS`), with the 8 ms pause.
2. A corner of 45 degrees or more gets 8 slow points (`SLOW_CORNER_STEPS`), 1 pixel back and to the
   corner again, with the 20 ms pause. This adds about 0.18 s for each corner (calculated). With
   `curve: true`, it gets 3 fast steps.
3. The end of a closed shape is a corner too, when the gap to its start is 8 points or less. Its 8
   slow points replace the 9 steps, and the last point stays the same.
4. When the time plan is more than 20 s, a corner gets 6 slow points, then 3 fast steps, then none.
   After that, ends get none. All `path` steps of one `batch` share the 20 s. A path that needs less
   gives the rest to the others. So does a path that drew nothing (`stopOnError: false`), if all
   later steps still fit.
5. A slow start of the helper, or slow steps before the `path`, make this time shorter. An `open` or
   a `wait` between two paths counts with its full time limit, and a `find` or a `snapshot` with 8 s.
   A `type` counts with the time of its characters, and a `key` with its `holdMs`. Known limit: each
   other slow step between two paths can still give `path_too_long_for_time` for the second path,
   for example `activate`, `screenshot`, `perform`, `setValue`, or a click, a `type` or a `key` with a
   target that must activate its app.
   So can a `find` or a `snapshot` of more than 8 s: `json`, or each one in a very slow app.
6. Known limit: the plan keeps 4 s for the start check and to activate the app, but the helper permits
   8 s to activate. So a long `path` can get this error before its first stroke when the quiet wait
   and the activation are slow, also with no slow step before it. A refused `path` before it makes
   this more probable, because the next `path` then gets more slow corners and needs more time.

The slow corners had one live run for each shape in Excalidraw (2026-12-25, helper 16). The worst
distance from a corner was 1.11 px for a single shape, 1.65 px for 8 strokes after a slow step, and
5.06 px for 3 paths of 25 strokes. A `type` between two paths has no live test.

Known limits: the helper checks only the first point of a stroke for a cover or a password field,
so start with a small call and look at a screenshot.

The pause after each given point is 20 ms (`InputService.pathPointPause`), more than one frame at
60 Hz. A slow point at a corner has the same pause. The pause after a point that `curve` adds, or
after a fast step, is 8 ms (`curvePointPause`), because a lost one changes the line by a small
distance only. So 60 strokes of 12 points take about 14.3 s of
pauses, and the time plan needs 17.4 s (calculated). For a live test, `CUD_PATH_PAUSE_MS` (8 to
50) changes the first pause, only in a helper with its own `CUD_SOCK`.

Live test of helper 14, 2026-12-24, 20:01 to 20:05 EST, with 8 ms after each point: `path` lost
31 of 120 points in a test window and 35 of 120 in Excalidraw. The stop passed: the button came
up 11 ms after the first mouse movement.

Live test of helper 15, 23:28 to 23:31 EST, with 20 ms: `path` lost 0 of 120 points in the test
window (3 of 3 runs) and in Excalidraw (1 run). With 8 ms, the test window lost 1 of 120 in 3 of 3
runs, much less than with helper 14, so the cause of the loss is not proven. This test calls the
helper directly: the small steps and the check of the starts have no live test.

### Open an app or a page

`open` takes `bundleId`, `url` (only `http` and `https`) or both, and `timeoutMs` (1000 to
20000, default 10000). It waits until a window answers, and gives `pid`, `windowId`, `el`,
`title`, `bbox`, `started`, `front` and `waitedMs`.

1. It opens in the background. The window comes to the front only if you are not active. Known
   limit: an app that runs with no window can take the front itself.
2. With `url`, `page` is `new` when the title or the window changed, else `not_confirmed`. A
   started app always gives `not_confirmed`. `new` does not prove that the page is complete.
3. Error codes: `app_not_found`, `app_cannot_open_url`, `open_failed` and `open_timeout`.
4. The action log does not keep the URL.

`windows` gives the code `app_no_answer` when the app does not answer, never an empty list.

### Wait

`wait` returns at once when its condition is true. Else it stops at `timeoutMs` (50 to 30000,
default 5000). It stops earlier, with the code `no_change`, when nothing changed for 5 s and
one of these is true:

1. The app does not run, or it has no window, or it does not have the window of `windowId`.
   For a closed window, also give `pid` or `bundleId`. With only its `windowId`, the wait runs
   the full time.
2. The window titles stayed the same, and the wait is for `title`, or for an element with the
   role `AXWebArea` or `AXWindow` and no `valueContains` or `identifier`.

A change of the windows or the titles starts the 5 s again. So does an app that does not
answer. The condition gets one more check before the early end, and the wait continues while
that check fails. The answer `the search root could not be read` is no proof, so the wait then
runs the full time. The error gives the present titles, the front app, the last error and what
to do next.

These waits keep the full time: `gone`, `focused`, an `el` target, a menu of an app with no
window, a control in an open window, and an element of Finder or Dock with no `windowId`
when the app has no window. Long work in an app looks the same as no progress.
`timeoutMs: 30000` also keeps the full time. Known limit: a page that shows no change for more
than 5 s and then loads needs it.

### Screenshots

1. `targets` lists the displays (`index`, `displayId`, `bbox`, `scale`, `main`) and
   the windows (`windowId`, `pid`, `bundleId`, `app`, `title`, `bbox`, `layer`,
   `onScreen`, `display`), front to back. Filters: `pid`, `bundleId`, `title`
   (case-insensitive text), `visibleOnly` (default `true`), `limit` (default 50).
2. `screenshot` modes: `screen` (`display` index or `displayId`, default the main
   display), `area` (`x`, `y`, `w`, `h` in global points, all four necessary),
   `window` (`windowId`, `el`, or `pid`/`bundleId` with an optional `title`), and
   `app` (`pid` or `bundleId`). `window` and `app` have no default target.
3. `maxSize` (64 or more, default 3000) limits the long edge in pixels. With a
   larger value, or a file over the byte limit of the model, the host can make
   the image smaller, and then `scale` is not correct for that image. `cursor` shows the pointer (default on
   for `screen` and `area`).
4. The result has `mode`, `bbox` (global points), `scale` (output pixels per
   point, `width / bbox.w`), `display` and `displayId`. A pixel `(px, py)` is the
   point `(bbox[0] + px / scale, bbox[1] + py / scale)`.
5. A `window` capture shows the window content also when another window covers
   it. Then the result has `occluded: true`. Raise the window (`activate`, or
   `perform` with `AXRaise`) before a click.
6. `windows` gives a `windowId` for each window when Screen Recording is granted.
   Else it adds `windowIdError` and never prompts.
7. A display index is valid only until the display setup changes. `displayId` is
   stable.
8. Stage Manager: a window in the side strip is a small thumbnail for the window
   server. A `window` capture then gives the thumbnail, and its `bbox` is the
   thumbnail frame, not the AX frame. Use `activate` on the app first to capture
   the full window.

### The drawn cursor

The helper draws its own colored pointer where the agent acts. It never takes the focus or
a click, and `screen` and `area` screenshots do not show it. A label tells what the agent
does, for example `clicking...`, `drawing...` or `typing...`. It never shows the text or the key. The
pointer stays with `working...` between two actions and during a read. It fades out after 6 s
with no request, or at once when you take control.

| Input                                                                                                   | `via`     | Your pointer                         |
| ------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------ |
| One left click on a native button, check box, radio button, disclosure triangle, or an empty text field | `ax`      | does not move                        |
| Another click, a click in a web page, a drag, or a path                                                 | `pointer` | moves for a short time and goes back |
| `move`, `down`, `up`, or a scroll at a point                                                            | none      | moves and stays there                |

The pointer does not go back when you used the mouse or the keyboard, or when the helper
could not see if you did. If `warning` says that `AXPress` gave an error, the app possibly did the
click: read the screen before you click again.

### The status icon

A small icon at the top center of the screen tells you if an agent uses the Mac. It shows
large in the middle first, then it moves to its place. It never takes the focus or a click,
and `screen` and `area` screenshots do not show it.

| Label                      | Meaning                                                  | Goes away after |
| -------------------------- | -------------------------------------------------------- | --------------: |
| `Computer use on`          | The agent acts, a batch is open, or it acted just before |             3 s |
| `Paused, you have control` | You used the mouse or the keyboard, so the input stopped |            12 s |
| `Computer use ready`       | The agent used the tool, but no action runs              |            45 s |
| `Input off`                | The kill switch is on                                    |             8 s |

For the icon, a batch is open from its first input to its last. If only reads come after
that, the icon shows `Computer use ready` after 3 s, also while these reads still run.

`Input off` comes one time after you turn the kill switch on, and again at each input that
the helper refuses. A read does not show it again.

`Paused` also comes when you act up to 3 s after the last action, while the icon still shows
`Computer use on`. The next action of the agent ends `Paused`. With Reduce Motion, the glow
does not move.

You can select the style of the icon:

| `badgeStyle` | Look                                          |
| ------------ | --------------------------------------------- |
| `regular`    | Frosted glass with a dark layer. The default  |
| `tinted`     | Glass with a violet layer                     |
| `clear`      | Clear glass: you see more of what is below it |

Set it in `~/.minimal-agent/config.jsonc`, or with the environment variable
`CUD_BADGE_STYLE`, which wins:

```jsonc
{ "plugins": { "ma-computer-use": { "badgeStyle": "tinted" } } }
```

1. An unknown value gives `regular` and one warning in the log.
2. A change of the config is in use at the next `Computer` call, with no restart. A new
   value of the variable needs a new session.
3. All sessions share one icon. Each call sends its style one time, at its start, so the
   last session that starts a call wins.
4. Before macOS 26 there is no glass, so all three styles show the same dark blurred
   background. With Reduce Transparency or Increase Contrast, the background is solid.

To change the place, the glow or its frame rate, edit the constants at the top of
`native/Sources/StatusIcon.swift` (`place`, `glintOn`, `glowRate`).

## Safety

This controls the real machine, unsandboxed. Built-in guardrails (defaults on):

- **Kill switch** - `cud disable` (or `CUD_DISABLED=1`) makes the daemon refuse all
  mutating actions. Reads still work. Only you can turn computer use on again. The
  tool error tells the agent to stop and ask you, and it names no file and no command.
  To clear the switch, run `cud enable`. With no `cud`, delete the file
  `~/Library/Application Support/ma-computer-use/disabled`. If `CUD_DISABLED=1` is
  set, unset it and restart the helper.
- **Coordinate clamp** - mouse ops are clamped to the union of display bounds.
- **Rate limit** - mutating actions are capped (~20/s).
- **Audit log** - every mutating action is appended (JSONL) to
  `~/Library/Logs/ma-computer-use/actions.log`. Typed text, values and typed keys are
  redacted. Shortcuts with Command or Control and named keys such as `return` stay.
- **Human input** - the helper stops its input when you use the keyboard or the mouse
  (`yielded_to_human`). See "When the user is active" below.
- **Password fields** - these results show one, or show that the check failed:
  - `[redacted]`: the value of a password field. The tool never gives the real value.
  - `unreadable: true`: the helper could not check the element, so it hides its texts.
  - `secure_field`: the error code of `setValue` on such a field, and of `type`, `key`
    and `keypress` when it has the focus. The user must type the password. This code also
    comes when the helper cannot check the element.
  - `focus_unreadable`: the helper could not read the focus, so it refuses `type`, `key`
    and `keypress`.
  - `front_app_changed`: a different app came to the front, so the helper stopped the
    input. See "When macOS does not give the focus" below.
  - `focusUnknown: true`, with the text in `focusWarning`: the helper permitted input, but
    it could not check for a password field. A refusal or a stop can also have these two
    fields, when an earlier check of the same call permitted input in this way.
- **Secure input** - when an app turns on secure input, the helper stops with
  `secure_input`. See "Keyboard input and password fields" below for the limits.

### Keyboard input and password fields

In the `text` of `type`, a newline presses Return and a tab presses Tab. So a newline
can send a message or submit a form. A combo with an unknown modifier, for example
`cmd+shfit+q`, is an error, and the helper posts no key.

The helper checks the focused field at these times:

1. Before the first character or key. If an action came before it, the helper first
   waits until 80 ms are over since that action, so the app can move the focus.
2. In a text, 80 ms after each Return or Tab, when more text follows.
3. In a text, before each character in the first 500 ms after such an action, Return or
   Tab.
4. In a text, after each 25 characters with no other check.

An action here is each input that can move the focus: `mouse`, `key`, `type`, `perform`,
`setValue`, `activate` and the activation of a target. It also counts when it was in a
different call or a different session. With no such action in the last 80 ms, there is no
wait. The wait uses the time of the call, and it stops when the user is active.

Directly before a mouse click, a press or a drag, the helper reads the element at that
point one time. If it is a password field, or in one, the helper keeps this until 5 s after
the end of the press. While the app of that field is in front, each `type` or `key` then
gives `secure_field`. In this time, a text that runs in a different app reads the front app
before each character, and it stops when the app of the field comes to the front. Known limit:
a character can go out between that read and its event, or more if macOS reports the front app
late. Nothing else ends this time: after a click on a different field, a `perform` or input in
a different app, a page can still move the focus late. So wait 5 s before you type in a
different field of that app.
If the helper cannot tell the app of the field, it refuses in each app. If it cannot read
the element, it permits the input, and the focus checks still run. Escape does not have this
5 s limit, but while a password field has the focus, the helper refuses Escape too.
The reads that find the element at the point of one click share 2 s, or the time that the call
has left when that is less. Each stroke of a `path` has its own 2 s. When they get no answer in that time, the helper sends nothing. The
code is `point_no_answer`, or `point_not_in_window` when the check of the target got no answer.
Each is an error of one step, so a `batch` with `stopOnError: false` continues. Later reads of the
role and state of that element have their own limits, and with no answer there the helper uses
the mouse.

The helper also reads secure input before each typed character and each key. So a field
that turns on secure input stops the text at the next character. If the helper cannot
read secure input in 100 ms, it releases the key and the modifiers and stops with
`human_detector_unavailable`.

Known limits, for a password field that does not turn on secure input:

1. Characters can reach a password field when the focus moves more than 500 ms after the
   last action, when a page moves the focus by itself, or when the front app changes. Up to
   25 characters pass if the app reports the new focus at once. This is not a maximum: a
   late report adds more. A calculation, not a measurement, gives 29 to 34 characters for a
   report that is 20 ms late, 37 to 49 for 50 ms, and 49 to 73 for 100 ms.
2. In the first 500 ms, one character can go to it, when the focus moves between the
   check and the character. An app that is slow to report its new focus can get more. A
   Tab has this limit too, for example `user<Tab>password` in one text.
3. The check of the clicked element does not help when a label, an overlay or a different
   element is at the point, or when no click came before the text.

`completed` counts characters as a person sees them: an emoji family is 1, and a Return
and a line feed together (`\r\n`) are 1. A character of more than 20 UTF-16 units has two
or more events. A stop between them can leave a part of it in the field, and `completed`
does not count that character.

When a `type` gets no answer, no count comes back. The error then says that part of the
text can already be typed: read the field, and send only the text that is missing.

Some apps with weak Accessibility support can now refuse `type` and `key`, because the
helper cannot read their focus. The helper permits some input with `focusUnknown`, for
example when an app gives no focused element, or only a container such as a web area.

### When macOS does not give the focus

On some Macs, macOS cannot give the focused element of the system (`cannotComplete`).
Then the helper reads the focused element of the front app:

1. A normal field: the helper permits the input, always with `focusUnknown`.
2. A password field: `secure_field`.
3. No element, or an error: `focus_unreadable`.
4. The front app changed after the start of the call: `front_app_changed`. In a text, the
   helper finds this at the next focus check, so the new app can get up to 25 characters.

Known limits:

1. A panel of a different app, for example Spotlight, can hold the keyboard input while
   the front app stays the same. Then the helper reads the wrong app. Secure input is the
   only guard there, and only when the app of the panel turns it on.
2. With a target (`bundleId`, `pid`, `windowId` or `el`), `type` and `key` still give
   `focus_unreadable` on such a Mac, because the helper cannot prove that the target gets
   the keys.
3. The offline tests use a simulated failure. No test ran on a Mac with this problem.

### When the user is active

Before the first input of a call, the helper waits for 0.4 s with no input of the user.
While the event tap is on, the time before the call counts, so there is no wait when you are
idle. The first call after the tap was off always waits the full 0.4 s. It gives up after 5 s maximum. Then it checks again immediately before each event. A
`batch` waits one time only, for all its steps.

| Code                         | Status | Cause                                                    |
| ---------------------------- | -----: | -------------------------------------------------------- |
| `yielded_to_human`           |    409 | The user is, or was, active                              |
| `secure_input`               |    409 | A password field, or Secure Keyboard Entry in a terminal |
| `session_expired`            |    409 | The session of the batch ended (3 s idle, or 35 s total) |
| `permission_denied_403`      |    403 | No Input Monitoring grant                                |
| `human_detector_unavailable` |    503 | No watch for the user, a busy helper, or a locked screen |
| `no_window_server`           |    503 | macOS runs with no WindowServer (see below)              |

Each of these codes stops a `batch`, also with `stopOnError: false`.

On a Mac with no WindowServer process, for example a headless Mac with the service disabled,
macOS never returns from a call that makes an input event. So the helper refuses each input
and `open` at once with `no_window_server`, and `--selftest` stops with the exit code 69.
`cud build` then fails: build the helper on a Mac with a desktop session.

With `yielded_to_human`, `userInput` has the class of your last input: `pointer_move`,
`click`, `scroll`, `key`, `modifier`, `held` or `unknown`. The error text has it too. It never
has the key, the point or the app. The `hint` tells when to try again. The helper never
continues by itself.

A modifier key or a mouse button that you hold also counts as active. When it is still
held at the end of the wait, the error names it and `held` has its name, for example
`["fn"]`. Press and release that key. macOS can keep the Fn flag on with no key down, so
Fn counts only while Fn, a function key (not F14 to F18), an arrow key or a navigation key is down. For a key
that is not Fn, the error says only "a key", and `held` has `key`. For Command, Shift, Option and Control the flag alone
counts. Caps Lock never counts.

The keys for brightness, volume and mute do not count, because alone they change no app. The
same is true for F14 to F18, because a display app such as BetterDisplay changes the keys into
these. With Command, Option, Control or Shift they count. To know them, the helper compares the
code of each key with this short list and forgets it at once. A press directly before a call can
add a wait of 0.4 s. Known limit: if an app uses one of these keys alone as a shortcut, that key
does not stop the agent.

A browser can keep secure input on after a password field lost the focus. Then bring a
different app to the front and try again. The `hint` of `secure_input` says the same.

The event tap starts with the first input call and stays on for 60 s after the last one,
so the next call knows if you are idle. The input session of a call ends after 35 s
maximum. If the client dies between two requests or in a read, its session ends in 3 s.
While the tap is on, the code keeps the time and the class of the last event, a count of events and a sum of move
distances. A stop can also have the name of a held modifier or button. It keeps no other key, character or pointer position. The time of a 409 in the action log shows approximately when you
were active.

Limits:

1. A crash or a SIGKILL of the helper releases no button and no key.
2. The helper reads a socket that is closed on one side only as a client that is gone.
   The tests found no such close with the `fetch` of Bun. A different version of Bun
   can be different, and the helper would then drop each request with no answer.
3. macOS can remove event types from the tap with no error. The helper looks for this in
   the tap list of macOS. No live test shows that the list contains the change.

## Notarization (optional, for distribution)

For local use you don't need notarization (Gatekeeper only blocks _quarantined_
downloads, and a locally built app has no quarantine flag). Notarize only if you
want to copy the `.app` to **another** Mac without Gatekeeper warnings.

The flow is automated:

```bash
cd ma-computer-use-plugin
bun run bin/cud.ts notarize          # Release build → Developer ID sign → notarytool → staple
```

This runs `native/sign-and-notarize.sh`, which:

1. Re-signs with the **Developer ID Application** identity, `--options runtime`,
   `--timestamp`, and `native/Sources/ComputerUseHelper.release.entitlements`
   (sandbox off, **no `get-task-allow`** - notarization rejects that entitlement).
2. Zips with `ditto` and submits via `xcrun notarytool submit --wait`.
3. `xcrun stapler staple`s the ticket so the app validates offline.

Result: `spctl -a -vvv --type exec` reports `accepted / source=Notarized Developer ID`.

What it needs (kept OUT of this repo, never committed):

- A **Developer ID Application** signing identity in the login keychain.
- An **App Store Connect API key** (`.p8`) + key id + issuer id, referenced by a
  `notary-credentials.env` file. The script's default path points at a private,
  gitignored directory outside the repo. Override by passing a second argument:
  `bash native/sign-and-notarize.sh native/build/ComputerUseHelper.app /path/to/notary-credentials.env`.

`notary-credentials.env` format:

```sh
NOTARY_KEY_ID=XXXXXXXXXX
NOTARY_ISSUER_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx
NOTARY_KEY_FILE=AuthKey_XXXXXXXXXX.p8   # relative to this file's dir, or absolute
TEAM_ID=TEAMID0000
```

Note: the signature does not change the grants when a terminal starts the helper.
macOS uses the grants of the terminal app.

The fastlane equivalent is `cd native && fastlane mac notarize`.

## Files

```
manifest.json            # declares the Computer tool
handlers/computer.ts     # tool handler (thin unix-socket client)
bin/cud.ts               # control CLI + auto-spawn
lib/{badge-style,build-helper,client,embedded-helper,helper-stamp,missing-helper,path-start,path-target,paths,render,routes,session-lease,spawn-lock,strokes,style,types}.ts
ui/setup.ts              # CLI only: installs the terminal kit into the style slots
native/
  Sources/*.swift        # the daemon (build compiles these with swiftc)
  Tests/                 # offline tests of the human-input detector, with a fake tap
  test-human-activity.sh # builds and runs these tests
  Sources/ComputerUseHelper*.entitlements   # legacy notarize only
  project.yml            # XcodeGen spec, legacy notarize only
  fastlane/Fastfile      # legacy .app build/sign (+ notarization seam)
  build/ComputerUseHelper   # the helper binary (gitignored)
```

## Testing & dev

```bash
bun test            # bun-side unit tests
bun run bin/cud.ts build      # swiftc + --selftest + codesign -dv
bash native/test-human-activity.sh   # offline, no event tap and no input
bun run bin/cud.ts restart
```

To test the grant flow again, remove the terminal app from the Accessibility,
Screen Recording and Input Monitoring lists in System Settings > Privacy & Security.
