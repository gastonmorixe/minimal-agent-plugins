import { describe, expect, test } from "bun:test"

import {
  cleanLine,
  cleanLines,
  decodeTail,
  formatProgress,
  MASK,
  maskSecrets,
  stripControls,
  summarizeTail,
} from "./tail-clean.ts"

const ESC = "\x1b"
const BEL = "\x07"

describe("stripControls", () => {
  test("removes CSI color and cursor sequences", () => {
    expect(stripControls(`${ESC}[1;31merror${ESC}[0m ${ESC}[2K${ESC}[1Gdone`)).toBe("error done")
  })
  test("removes a private-mode CSI", () => {
    expect(stripControls(`${ESC}[?25lhidden cursor${ESC}[?25h`)).toBe("hidden cursor")
  })
  test("removes an OSC 8 link and keeps its text", () => {
    const link = `${ESC}]8;;https://example.com${ESC}\\click${ESC}]8;;${ESC}\\`
    expect(stripControls(`see ${link} here`)).toBe("see click here")
  })
  test("removes an OSC 52 clipboard write (BEL end)", () => {
    expect(stripControls(`a${ESC}]52;c;ZXZpbCBwYXlsb2Fk${BEL}b`)).toBe("ab")
  })
  test("removes an OSC 0 title and a DCS string", () => {
    expect(stripControls(`${ESC}]0;title${BEL}x${ESC}Pq#0;2;0;0;0${ESC}\\y`)).toBe("xy")
  })
  test("removes an OSC with no end (cut at the end of the tail)", () => {
    expect(stripControls(`ok${ESC}]52;c;AAAA`)).toBe("ok")
  })
  test("removes a lone ESC and two-char ESC sequences", () => {
    expect(stripControls(`a${ESC}7b${ESC}8c${ESC}`)).toBe("abc")
  })
  test("removes C0, DEL, C1 and bidi format chars", () => {
    expect(stripControls("a\x00b\x08c\x7fd\x85e\u202ef\u200bg")).toBe("abcdefg")
  })
  test("removes 8-bit CSI and 8-bit OSC", () => {
    expect(stripControls("a\x9b31mb\x9d52;c;QQ==\x07c")).toBe("abc")
  })
  test("removes SS2 and SS3 with their char (7-bit and 8-bit)", () => {
    expect(stripControls(`a${ESC}OAb${ESC}Nxc\x8fAd`)).toBe("abcd")
  })
  test("ends an OSC and a DCS at the 8-bit ST", () => {
    expect(stripControls(`a${ESC}]0;title\x9cb${ESC}Pq\x9cc`)).toBe("abc")
  })
  test("maps a tab to a space", () => {
    expect(stripControls("a\tb")).toBe("a b")
  })
})

describe("cleanLine", () => {
  test("keeps the segment after the last \\r (progress bar)", () => {
    expect(cleanLine("10%\r20%\r30% done")).toBe("30% done")
  })
  test("a trailing \\r keeps the last visible segment", () => {
    expect(cleanLine("step 1\rstep 2\r")).toBe("step 2")
  })
  test("collapses white space", () => {
    expect(cleanLine("  a   b \t c  ")).toBe("a b c")
  })
  test("a line of only escape codes is empty", () => {
    expect(cleanLine(`${ESC}[0m${ESC}[K`)).toBe("")
  })
})

describe("cleanLines", () => {
  test("drops empty lines and keeps the order", () => {
    expect(cleanLines("a\n\n  \nb\n", false)).toEqual(["a", "b"])
  })
  test("a partial tail drops its first (cut) line", () => {
    expect(cleanLines("cut line\nfull line\n", true)).toEqual(["full line"])
  })
  test("a partial tail with one line keeps it", () => {
    expect(cleanLines("only line", true)).toEqual(["only line"])
  })
})

describe("decodeTail", () => {
  test("drops a cut UTF-8 character at the start of a partial window", () => {
    const bytes = new TextEncoder().encode("é✓ ok")
    // Start inside the 3-byte ✓ (skip é and the first byte of ✓).
    expect(decodeTail(bytes.subarray(3), true)).toBe(" ok")
  })
  test("a full window keeps all characters", () => {
    expect(decodeTail(new TextEncoder().encode("é✓"), false)).toBe("é✓")
  })
  test("a bad byte does not throw", () => {
    expect(decodeTail(new Uint8Array([0x61, 0xff, 0x62]), false)).toBe("a\uFFFDb")
  })
})

describe("maskSecrets", () => {
  test("masks a Bearer token", () => {
    expect(maskSecrets("Authorization: Bearer eyJhbGciOi.abc123")).toBe(
      `Authorization: Bearer ${MASK}`,
    )
  })
  test("masks a Basic token", () => {
    expect(maskSecrets("-H 'Authorization: Basic dXNlcjpwYXNz'")).toBe(
      `-H 'Authorization: Basic ${MASK}'`,
    )
  })
  test("keeps prose with the word Basic", () => {
    expect(maskSecrets("Basic usage: run it")).toBe("Basic usage: run it")
  })
  test("masks key=value pairs", () => {
    expect(maskSecrets("token=abc123 api_key=xyz password='hunter2' SECRET=s")).toBe(
      `token=${MASK} api_key=${MASK} password='${MASK}' SECRET=${MASK}`,
    )
  })
  test("masks a JSON secret value", () => {
    expect(maskSecrets('{"api_key": "abc123"}')).toBe(`{"api_key": "${MASK}"}`)
  })
  test("masks the password in a URL", () => {
    expect(maskSecrets("git clone https://bob:s3cret@host/repo")).toBe(
      `git clone https://bob:${MASK}@host/repo`,
    )
  })
  test("masks AWS, GitHub and sk- keys", () => {
    expect(maskSecrets("AKIAIOSFODNN7EXAMPLE")).toBe(MASK)
    expect(maskSecrets(`ghp_${"a".repeat(36)}`)).toBe(MASK)
    expect(maskSecrets(`github_pat_${"A1_".repeat(10)}`)).toBe(MASK)
    expect(maskSecrets(`key sk-${"x".repeat(40)}`)).toBe(`key ${MASK}`)
  })
  test("masks a hex blob after a secret name, or longer than 64 chars", () => {
    expect(maskSecrets(`token: ${"0123456789abcdef".repeat(4)}`)).toBe(`token: ${MASK}`)
    expect(maskSecrets(`auth ${"0123456789abcdef".repeat(2)}`)).toBe(`auth ${MASK}`)
    expect(maskSecrets(`blob ${"ab".repeat(40)}`)).toBe(`blob ${MASK}`)
  })
  test("keeps a git SHA and a sha256 digest visible", () => {
    const sha1 = "0123456789abcdef0123456789abcdef01234567"
    const sha256 = "0123456789abcdef".repeat(4)
    expect(maskSecrets(`HEAD is now at ${sha1} fix`)).toBe(`HEAD is now at ${sha1} fix`)
    expect(maskSecrets(`sha256:${sha256}`)).toBe(`sha256:${sha256}`)
    expect(maskSecrets(`sha ${sha256}`)).toBe(`sha ${sha256}`)
  })
  test("masks a random base64 blob", () => {
    expect(maskSecrets("blob aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRlc3Q1MjM0NQ==")).toBe(`blob ${MASK}`)
    expect(maskSecrets("k=1 secretblob: Zm9vYmFyQmF6UXV4MTIzNDU2Nzg5MEFiQ2RFZg==")).toBe(
      `k=1 secretblob: ${MASK}`,
    )
  })
  test("keeps long paths and URLs (no `/` in a blob)", () => {
    const lines = [
      "src/components/MyComponentV2/IndexPage.tsx",
      "packages/ReactNative2Bridge/src/main/java/com/example/MainApplication.java",
      "https://registry.npmjs.org/@types/node/-/node-22.1.0.tgz",
      "node_modules/@babel/plugin-transform-modules-commonjs2/lib/index.js",
      "Compiling ProductionBuildConfigurationV2Manager_9 done",
    ]
    for (const line of lines) expect(maskSecrets(line)).toBe(line)
  })
  test("keeps normal text, paths and short hex", () => {
    const text = "==> Pouring ffmpeg--7.1_3.arm64_sequoia.bottle.tar.gz abc123"
    expect(maskSecrets(text)).toBe(text)
    expect(maskSecrets("/opt/homebrew/Cellar/node/22.1.0/bin")).toBe(
      "/opt/homebrew/Cellar/node/22.1.0/bin",
    )
  })
})

describe("maskSecrets: key names and forms", () => {
  test("Authorization Bearer and Basic: always masked, also all lower case", () => {
    expect(maskSecrets("authorization: bearer abcdefghijkl")).toBe(`authorization: bearer ${MASK}`)
    expect(maskSecrets("Authorization: Basic plainwords")).toBe(`Authorization: Basic ${MASK}`)
  })
  test("masks the colon form with a whole-word key name", () => {
    expect(maskSecrets("PASSWORD: hunter2")).toBe(`PASSWORD: ${MASK}`)
    expect(maskSecrets("secret: abc")).toBe(`secret: ${MASK}`)
    expect(maskSecrets("x-api-key: abc123")).toBe(`x-api-key: ${MASK}`)
  })
  test("masks flag forms", () => {
    expect(maskSecrets("mysql --password hunter2 -h db")).toBe(`mysql --password ${MASK} -h db`)
    expect(maskSecrets("cli --token abc --secret 'xyz' --api-key k1")).toBe(
      `cli --token ${MASK} --secret '${MASK}' --api-key ${MASK}`,
    )
  })
  test("masks names that end at a `_` or `-` boundary", () => {
    expect(maskSecrets("GITHUB_TOKEN=abc api_key=x token=y")).toBe(
      `GITHUB_TOKEN=${MASK} api_key=${MASK} token=${MASK}`,
    )
  })
  test("does not mask a key name inside a longer word", () => {
    expect(maskSecrets("monkey=banana")).toBe("monkey=banana")
    expect(maskSecrets("cache key=node-modules-x")).toBe("cache key=node-modules-x")
    expect(maskSecrets("tokenizer=fast")).toBe("tokenizer=fast")
  })
  test("masks npm, GitLab, Hugging Face and Slack tokens", () => {
    expect(maskSecrets(`npm_${"a1B2".repeat(9)}`)).toBe(MASK)
    expect(maskSecrets(`glpat-${"x".repeat(20)}`)).toBe(MASK)
    expect(maskSecrets(`hf_${"a".repeat(34)}`)).toBe(MASK)
    expect(maskSecrets("xoxb-1234567890-abcdef")).toBe(MASK)
  })
  test("masks a full JWT as one secret", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    expect(maskSecrets(`jwt ${jwt} ok`)).toBe(`jwt ${MASK} ok`)
  })
  test("masks a URL password that holds `@`", () => {
    expect(maskSecrets("https://user:p@ss@host/repo")).toBe(`https://user:${MASK}@host/repo`)
  })
})

describe("maskSecrets: time", () => {
  /** The median time in ms of `runs` calls of `fn`. */
  function medianMs(fn: () => void, runs = 5): number {
    const times: number[] = []
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now()
      fn()
      times.push(performance.now() - t0)
    }
    times.sort((a, b) => a - b)
    return times[Math.floor(runs / 2)] ?? 0
  }
  for (const unit of ["a-", "x-key-"]) {
    test(`adversarial "${unit}..." input is linear`, () => {
      const small = unit.repeat(Math.ceil(2048 / unit.length))
      const big = unit.repeat(Math.ceil(8192 / unit.length))
      maskSecrets(big)
      const tBig = medianMs(() => maskSecrets(big))
      const tSmall = medianMs(() => maskSecrets(small))
      expect(tBig).toBeLessThan(20)
      // 4x the input must not cost 16x the time (a quadratic rule does).
      expect(tBig).toBeLessThan(Math.max(1, tSmall) * 10)
    })
  }
})

describe("formatProgress", () => {
  test("a block bar with a percent becomes the fixed bar", () => {
    expect(formatProgress("███████░░░  71% 38/54G")).toBe("███████░░░ 71% · 38/54G")
  })
  test("a wget bar keeps the text before it", () => {
    expect(formatProgress("ubuntu.iso 51%[=====>    ] 2.9G 41MB/s")).toBe(
      "ubuntu.iso █████░░░░░ 51% · 2.9G 41MB/s",
    )
  })
  test("a line with a percent and no bar is not changed", () => {
    expect(formatProgress("coverage 51% of lines")).toBe("coverage 51% of lines")
  })
  test("a line with dashes and a percent is not a bar", () => {
    expect(formatProgress("---- 12% ----")).toBe("---- 12% ----")
  })
  test("the common bar forms become the fixed bar", () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["[## ] 10%", "█░░░░░░░░░ 10%"],
      ["[#### ] 40%", "████░░░░░░ 40%"],
      ["[##> ] 10%", "█░░░░░░░░░ 10%"],
      ["[==== ] 50%", "█████░░░░░ 50%"],
      ["|█████ | 50%", "█████░░░░░ 50%"],
      ["###### 60%", "██████░░░░ 60%"],
      ["[#####               ] 25% eta 3s", "███░░░░░░░ 25% · eta 3s"],
      ["Loading: 50%|█████ | 5/10", "Loading: █████░░░░░ 50% · 5/10"],
      ["100.0% [####################]", "██████████ 100%"],
    ]
    for (const [raw, want] of cases) expect(formatProgress(raw)).toBe(want)
  })
  test("each fill level from 0% to 100% is a bar", () => {
    for (let pct = 0; pct <= 100; pct += 5) {
      const n = Math.round(pct / 10)
      const full = "█".repeat(n) + "░".repeat(10 - n)
      const forms = [
        `[${"#".repeat(n)}${" ".repeat(10 - n)}] ${pct}%`,
        `[${"=".repeat(Math.max(0, n - 1))}>${" ".repeat(10 - n)}] ${pct}%`,
        `|${"█".repeat(n)}${" ".repeat(10 - n)}| ${pct}%`,
        `${pct}%[${"=".repeat(n)}${" ".repeat(10 - n)}] 1G`,
      ]
      for (const raw of forms) expect(formatProgress(raw)).toStartWith(`${full} ${pct}%`)
    }
  })
  test("the first \\r sample with collapsed spaces is a bar (live test B1)", () => {
    expect(summarizeTail("[##        ] 10%", false).last).toBe("█░░░░░░░░░ 10%")
  })
  test("text with a percent and no bar run stays text", () => {
    for (const line of [
      "Downloaded 10% of files",
      "CPU 45%",
      "### 60% of users",
      "== 5%",
      "- [ ] 50% done",
      ">>> 50%",
      "| 10% | 20% |",
      "a==b 50%",
      "step [3/10] 30%",
    ]) {
      expect(formatProgress(line)).toBe(line)
    }
  })
})

describe("summarizeTail", () => {
  test("gives the last line and the last failure line, masked", () => {
    const s = summarizeTail("✗ test a token=abc\n 1 fail\nRan 3 tests\n", false)
    expect(s.last).toBe("Ran 3 tests")
    expect(s.failure).toBe(`✗ test a token=${MASK}`)
  })
  test("a count line is the failure when no marker line exists", () => {
    expect(summarizeTail("ok\n 1 fail\ndone\n", false).failure).toBe("1 fail")
  })
  test("an empty tail has no lines", () => {
    expect(summarizeTail("\n\n", false)).toEqual({})
  })
  test("a \\r progress bar is the last line", () => {
    expect(summarizeTail("a\nget ██░░ 10%\rget ████░░ 60% 3/5G", false).last).toBe(
      "get ██████░░░░ 60% · 3/5G",
    )
  })
})
