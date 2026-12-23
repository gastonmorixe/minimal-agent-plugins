# Headless browser test on macOS

**Result: Pass.** On a Mac Studio without a GUI session, ChromeCDP connected to headless Chromium despite a stale `DevToolsActivePort` file. This test used [ChromeCDP](../ma-chrome-cdp-plugin/README.md), not the Computer tool or macOS Accessibility.

## Evidence

Chromium 159 used port 9222 and a separate profile. The standard profile still held a file that we had written for an earlier browser process.

| Source                                 | Browser ID prefix |
| -------------------------------------- | ----------------- |
| Standard profile, `DevToolsActivePort` | `3de6dbe0`        |
| Separate profile, `DevToolsActivePort` | No file           |
| `http://127.0.0.1:9222/json/version`   | `05d587d6`        |
| ChromeCDP `ping` after connection      | `05d587d6`        |

The full browser IDs from the live endpoint and the daemon matched. The old file could not supply that ID. No file update was necessary.

## How to repeat the check

1. Start Chromium with `--headless=new`, `--remote-debugging-port=9222` and a separate `--user-data-dir`. Keep the debug port on loopback.
2. Call ChromeCDP `targets` to start the connection. A successful `ping` alone only confirms that the daemon responds.
3. Compare `ping.ws` with `webSocketDebuggerUrl` from `/json/version`. Check that `connected` is `true`.
4. Use `nav` to open a test page. Use `eval` to check `document.readyState`, `document.title` and the DOM.

In this run, `https://example.org/` returned `complete`, the title `Example Domain` and 22 elements. The element count can change. This run tested initial discovery, not reconnection after a live browser restart.
