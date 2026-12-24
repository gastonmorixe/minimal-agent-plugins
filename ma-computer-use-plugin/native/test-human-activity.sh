#!/usr/bin/env bash
# Offline tests of the human-input detector (HumanActivity.swift and
# InputSessionStore.swift) with a fake tap, and of the action log write
# (Safety.swift) with a test file. The build flag removes all event tap
# code, and the script checks the symbols before it runs the binary.
# It needs `bun` for the last check.
#
#   bash native/test-human-activity.sh [output folder]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:-$here/build/tests}"
mkdir -p "$out"
out="$(cd "$out" && pwd)" # swiftc needs one absolute path for the module cache
bin="$out/human-activity-tests"

swiftc -O -parse-as-library -D HUMAN_ACTIVITY_NO_TAP -target "$(uname -m)-apple-macos14" \
  -module-cache-path "$out/module-cache" -module-name HumanActivityTests \
  "$here/Sources/HumanActivity.swift" "$here/Sources/InputSessionStore.swift" \
  "$here/Sources/Json.swift" "$here/Sources/Safety.swift" "$here/Sources/Paths.swift" \
  "$here/Tests/HumanActivityTests.swift" -o "$bin"

symbols="$(nm -u "$bin")"
if grep -E 'CGEventTap|CGEventPost|CGEventCreate|CGEventSource|ListenEventAccess|CGSession|SecureEventInput|CGWindow|AXUI' <<<"$symbols"; then
  echo "the test binary can touch live input; it did not run" >&2
  exit 1
fi
"$bin"

# `peerClosed` with the real `fetch` of Bun, on a test socket.
bun "$here/Tests/peer-closed.ts" "$bin"
