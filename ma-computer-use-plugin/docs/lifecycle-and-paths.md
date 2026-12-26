# ComputerUseHelper Lifecycle, Build, and Storage Paths

This document explains when `ComputerUseHelper` compiles, when the daemon runs and stops, and where every file lives on disk (including `~/Library/`).

## When the helper compiles

`ComputerUseHelper` is a single macOS Mach-O binary compiled from `native/Sources/*.swift` with `swiftc` and ad-hoc signed by the linker.

It does **not** compile during `bun install`, `bun run check`, or normal `Computer` tool calls. It compiles only in these cases:

| Trigger                                                     | Command or entry point                                                                                    | Output                                                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Manual build in a dev checkout                              | `bun run --cwd minimal-agent-plugins/ma-computer-use-plugin native:build` (or `bun run bin/cud.ts build`) | `native/build/ComputerUseHelper` and `native/build/ComputerUseHelper.stamp.json`          |
| Conditional build (skips if binary and sources match stamp) | `bun run bin/cud.ts build --if-needed`                                                                    | Updates `native/build/ComputerUseHelper` only when missing, stale, or older than required |
| Standalone macOS CLI compile                                | `bun run cli:compile:dev` or `bun run cli:compile:release` (`minimal-agent-cli/scripts/compile.ts`)       | Compiles and embeds `native/build/ComputerUseHelper` inside the CLI binary                |
| macOS CI self-test                                          | `bun run scripts/check-computer-helper.ts`                                                                | Builds a temporary copy, runs `--selftest`, and deletes it                                |

Every dev build runs `ComputerUseHelper --selftest` before moving the binary into place and writing `ComputerUseHelper.stamp.json`. The stamp records `binarySha256`, `sourcesSha256`, `protocol`, and `helperVersion`.

If a `Computer` call detects a missing or stale helper in a source checkout, the tool does not compile it automatically. It returns an error instructing the caller to run `cud build --if-needed`.

### Checking the version

1. Built binary metadata: read `native/build/ComputerUseHelper.stamp.json` (`helperVersion` and `protocol`).
2. Running daemon version and permissions: run `bun run --cwd minimal-agent-plugins/ma-computer-use-plugin cud status`.
3. Expected plugin versions: `HELPER_PROTOCOL` and `HELPER_VERSION` in `lib/client.ts` must match `Router.protocolVersion` and `Router.helperVersion` in `native/Sources/Router.swift`.

### Optional signing and notarization

1. Signing is off by default (linker ad-hoc signature). Set `MA_CU_SIGN_IDENTITY` to run `codesign --force --options runtime --sign "$MA_CU_SIGN_IDENTITY"` during `cud build`.
2. Legacy `.app` notarization is opt-in via `bun run bin/cud.ts notarize`. The handler and `cud start` never launch the `.app` bundle.

## When the daemon runs

All checkouts and compiled CLI runs share one unix socket (`cud.sock`) and one running `ComputerUseHelper` process.

1. Start: the `Computer` tool handler auto-starts `ComputerUseHelper` on the first tool call. You can also start it manually with `bun run bin/cud.ts start`.
2. Replace: on ping, if the disk binary is valid (matching stamp or embedded in the same compiled CLI), the handler stops and replaces a running helper with a lower `protocol`, a lower `helperVersion`, or a rebuilt binary at the same path. It never stops a helper with a higher `protocol` or `helperVersion`.
3. Stay alive: each process that calls `Computer` writes a lease file at `<socket>.leases/<pid>`. A CLI session holds one lease until that CLI process exits. The web server holds one lease for all its sessions until the server stops.
4. Auto-stop on lease exit: the helper checks leases each second and exits about 10 s after the last leased process exits or dies, if no request arrives.
5. Auto-stop on long idle: a live process that sends no request for 24 h loses its lease. If no other lease exists, the helper stops.
6. Manual `cud start` idle stop: a helper that never saw a lease stops after 10 min idle if the leases directory exists. If no leases directory exists, it stays running until `cud stop`.
7. Custom idle timeout: set `CUD_IDLE_MS` to replace the 10 s and 10 min thresholds.

## Where files are saved (including `~/Library/`)

The helper binary itself is never stored in `~/Library/`. Runtime state, sockets, locks, leases, default screenshots, and logs live under `~/Library/` so they are per-user and isolated from `/tmp`.

### Binary and build artifacts

| Path                                                                                              | Contents                                                                   | Override            |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------- |
| `<plugin>/native/build/ComputerUseHelper`                                                         | Compiled Swift daemon binary in a dev checkout                             | `CUD_HELPER`        |
| `<plugin>/native/build/ComputerUseHelper.stamp.json`                                              | Build stamp (`binarySha256`, `sourcesSha256`, `protocol`, `helperVersion`) | Follows binary path |
| `~/.minimal-agent/cache/embedded/<buildId>/ma-computer-use-plugin/native/build/ComputerUseHelper` | Extracted helper binary when running a compiled CLI                        | `CUD_HELPER`        |

### Runtime state under `~/Library/Application Support/ma-computer-use/`

The helper creates this directory with mode `0700` (user-only).

| Path                                                                  | Contents                                                | Override                   |
| --------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------- |
| `~/Library/Application Support/ma-computer-use/`                      | Base support directory                                  | `CUD_DIR`                  |
| `~/Library/Application Support/ma-computer-use/cud.sock`              | Unix domain socket for HTTP IPC                         | `CUD_SOCK`                 |
| `~/Library/Application Support/ma-computer-use/cud.sock.lock`         | Swift daemon lifetime flock file and owning PID JSON    | `<CUD_SOCK>.lock`          |
| `~/Library/Application Support/ma-computer-use/cud.sock.spawn.lock`   | TypeScript client mutex for start, stop, and replace    | `<CUD_SOCK>.spawn.lock`    |
| `~/Library/Application Support/ma-computer-use/cud.sock.leases/<pid>` | Per-process session lease files                         | `<CUD_SOCK>.leases/`       |
| `~/Library/Application Support/ma-computer-use/disabled`              | Kill-switch flag file created by `cud disable`          | `CUD_DISABLED_FLAG`        |
| `~/Library/Application Support/ma-computer-use/screenshots/`          | Default screenshot PNGs (`shot-*.png`, mode `0700` dir) | `outputDir` tool parameter |

Screenshot retention (`native/Sources/Retention.swift`) applies only to the default `screenshots/` directory. It always keeps the newest 200 `shot-*.png` files, and deletes older regular files only when they are more than 24 h old. A custom `outputDir` is never pruned.

### Logs under `~/Library/Logs/ma-computer-use/`

The helper creates this directory with mode `0700` and log files with mode `0600`.

| Path                                         | Contents                                                                                          | Override         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------- |
| `~/Library/Logs/ma-computer-use/daemon.log`  | Helper stdout and stderr (`cud logs`)                                                             | `CUD_LOG`        |
| `~/Library/Logs/ma-computer-use/actions.log` | Append-only JSONL audit log of mutating actions (typed text, values, and typed keys are redacted) | `CUD_ACTION_LOG` |

### Test isolation

Automated tests set `MA_CU_TEST_ROOT` in `tests-preload.ts`. When `MA_CU_TEST_ROOT` is set, `lib/paths.ts` redirects default support and log paths into the test directory instead of `~/Library/`.
