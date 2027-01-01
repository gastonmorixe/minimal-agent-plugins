import { describe, expect, test } from "bun:test"

import { classify } from "../__fixtures__/osc-host.ts"

import { encodeDirectory } from "./directory.ts"

const size = (payload: string): number => Buffer.byteLength(`\x1b]7;${payload}\x1b\\`, "utf8")

describe("vectors of SPEC 7.5", () => {
  const VECTORS: [number, string, string, string, number][] = [
    [33, "host.local", "/Users/user/My Project", "file://host.local/Users/user/My%20Project", 47],
    [34, "host", "/tmp/a\u00f1o;100%", "file://host/tmp/a%C3%B1o%3B100%25", 39],
    [36, "evil\x07host", "/tmp", "file:///tmp", 17],
  ]
  test.each(VECTORS)("vector %d", (_id, host, path, payload, bytes) => {
    expect(encodeDirectory(path, host)).toBe(payload)
    expect(size(payload)).toBe(bytes)
    expect(classify(7, payload)).toBe("state")
  })

  test("vector 35, corrected: a path with an ESC gives nothing", () => {
    expect(encodeDirectory("/tmp/a\x1b\\b", "host")).toBeNull()
  })

  test("vector 37: a path that is not absolute gives nothing", () => {
    expect(encodeDirectory("tmp", "host")).toBeNull()
  })
})

describe("the path", () => {
  test.each([
    ["nothing", ""],
    ["a line break", "/a\nb"],
    ["DEL", "/a\x7f"],
    ["a C1 control", "/a\u009db"],
    ["a direction override", "/a\u202eb"],
    ["a direction mark", "/a\u200fb"],
    ["a direction isolate", "/a\u2066b"],
    ["a lone surrogate", "/a\ud800b"],
    ["a name that was lost", "/a\ufffdb"],
  ])("with %s it gives nothing", (_name, path) => {
    expect(encodeDirectory(path, "host")).toBeNull()
  })

  test.each([
    "/",
    "/a b",
    "/cafe\u0301",
    "/\u65e5\u672c",
    "/\u{1f468}\u200d\u{1f4bb}",
    "/a?b#c:d",
    "/%41",
  ])("%j returns the same path after decoding", (path) => {
    const payload = encodeDirectory(path, "host") ?? ""
    expect(classify(7, payload)).toBe("state")
    expect(decodeURIComponent(payload.slice("file://host".length))).toBe(path)
  })

  test("the longest frame has 4,096 bytes, and a longer path gives nothing", () => {
    const longest = `/${"a".repeat(4_096 - size("file://host/"))}`
    const payload = encodeDirectory(longest, "host") ?? ""
    expect(size(payload)).toBe(4_096)
    expect(classify(7, payload)).toBe("state")
    expect(encodeDirectory(`${longest}a`, "host")).toBeNull()
  })
})

test.each(["", "-a", "a-", "a b", "a/b", "h\u00f6st", "a".repeat(254)])(
  "the host name %j becomes empty",
  (host) => {
    expect(encodeDirectory("/tmp", host)).toBe("file:///tmp")
  },
)
