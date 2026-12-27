/** The OS part of the Codex User-Agent: the rules of the Rust crate `os_info`. */

import { describe, expect, it } from "bun:test"

import { type CodexOsHost, codexOsInfo, detectCodexOsInfo } from "./codex-os-info.ts"

interface FakeHost extends Partial<Pick<CodexOsHost, "osType" | "osRelease" | "arch">> {
  files?: Record<string, string>
  commands?: Record<string, string>
}

function detect({ files = {}, commands = {}, ...rest }: FakeHost): string {
  const info = detectCodexOsInfo({
    osType: "Linux",
    osRelease: "7.0.0-1024-raspi",
    arch: "arm64",
    ...rest,
    exists: (path) => path in files,
    readFile: (path) => files[path],
    run: (command, args) => commands[[command, ...args].join(" ")],
  })
  return `${info.type} ${info.version}; ${info.architecture}`
}

const lsb = (id: string, release: string) => ({
  "lsb_release -a": `No LSB modules are available.\nDistributor ID:\t${id}\nDescription:\tX 1\nRelease:\t${release}\nCodename:\tn/a\n`,
})
const osRelease = (id: string, version: string) => ({
  "/etc/os-release": `NAME="X"\nVERSION_ID="${version}"\nID=${id}\nID_LIKE=debian\n`,
})

describe("detectCodexOsInfo on Linux", () => {
  it("reads lsb_release first and prints a 3-number version", () => {
    expect(detect({ commands: lsb("Ubuntu", "26.04"), files: osRelease("debian", "13") })).toBe(
      "Ubuntu 26.4.0; aarch64",
    )
    expect(detect({ commands: lsb("Arch", "rolling"), arch: "x64" })).toBe(
      "Arch Linux Rolling Release; x86_64",
    )
    expect(detect({ commands: lsb("NixOS", "21.05pre275822.916ee862e87") })).toBe(
      "NixOS 21.05pre275822.916ee862e87; aarch64",
    )
  })

  it("reads /etc/os-release when lsb_release is absent or its name is not known", () => {
    const files = osRelease("ubuntu", "24.04")
    expect(detect({ files })).toBe("Ubuntu 24.4.0; aarch64")
    expect(detect({ files, commands: lsb("Other", "9") })).toBe("Ubuntu 24.4.0; aarch64")
    expect(detect({ files: { "/etc/os-release": "ID=arch\n" } })).toBe(
      "Arch Linux Unknown; aarch64",
    )
  })

  it("reports Raspberry Pi OS for a Debian with /etc/rpi-issue", () => {
    const files = { ...osRelease("debian", "13"), "/etc/rpi-issue": "" }
    expect(detect({ files })).toBe("Raspberry Pi OS 13.0.0; aarch64")
    expect(detect({ files, commands: lsb("Debian", "13") })).toBe("Raspberry Pi OS 13.0.0; aarch64")
  })

  it("reads the release files of old distributions", () => {
    const release = "CentOS Linux release 7.9.2009 (Core)\n"
    expect(detect({ files: { "/etc/centos-release": release } })).toBe("CentOS 7.9.2009; aarch64")
    expect(detect({ files: { "/etc/alpine-release": "3.20.1\n" } })).toBe(
      "Alpine Linux 3.20.1; aarch64",
    )
  })

  it("falls back to Linux Unknown when no source exists", () => {
    expect(detect({})).toBe("Linux Unknown; aarch64")
  })
})

describe("detectCodexOsInfo on other systems", () => {
  const plist = "<dict><key>ProductVersion</key>\n\t<string>26.1</string></dict>"

  it("reads the macOS product version from the plist, then from sw_vers", () => {
    const files = { "/System/Library/CoreServices/SystemVersion.plist": plist }
    const commands = { sw_vers: "ProductName:\tmacOS\nProductVersion:\t15.6.1\n" }
    expect(detect({ osType: "Darwin", files, commands })).toBe("Mac OS 26.1.0; arm64")
    expect(detect({ osType: "Darwin", commands, arch: "x64" })).toBe("Mac OS 15.6.1; x86_64")
    expect(detect({ osType: "Darwin" })).toBe("Mac OS Unknown; arm64")
  })

  it("uses the kernel release on Windows", () => {
    expect(detect({ osType: "Windows_NT", osRelease: "10.0.22631", arch: "x64" })).toBe(
      "Windows 10.0.22631; x86_64",
    )
  })
})

it("codexOsInfo reads this host one time and does not throw", () => {
  const info = codexOsInfo()
  expect(info.type).not.toBe("")
  expect(codexOsInfo()).toBe(info)
})
