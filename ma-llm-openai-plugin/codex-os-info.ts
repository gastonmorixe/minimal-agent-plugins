/**
 * The OS part of the Codex User-Agent.
 *
 * Codex reads it from the Rust crate `os_info` 3.14.0 (`codex-rs/Cargo.lock`).
 * This module copies the crate rules for Linux (`linux/lsb_release.rs`, then
 * `linux/file_release.rs`) and macOS (`macos/mod.rs`), and its version text
 * (`version.rs`): a version of 1 to 3 numbers always prints as 3 numbers, so
 * Ubuntu `26.04` is `26.4.0`.
 *
 * @module llm/providers/openai/codex-os-info
 */

import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"

/** The three values that Codex prints between the parentheses. */
export interface CodexOsInfo {
  type: string
  version: string
  architecture: string
}

/** Host access of {@link detectCodexOsInfo}. Tests replace it. */
export interface CodexOsHost {
  /** `os.type()`: `Linux`, `Darwin` or `Windows_NT`. */
  osType: string
  /** `os.release()`. */
  osRelease: string
  /** `os.arch()`. */
  arch: string
  exists(path: string): boolean
  /** The file text, or `undefined` when the file is not readable. */
  readFile(path: string): string | undefined
  /** The stdout of a command, or `undefined` when it does not start. */
  run(command: string, args: string[]): string | undefined
}

const UNKNOWN_VERSION = "Unknown"
const COMMAND_TIMEOUT_MS = 2_000

/** `Distributor ID` of `lsb_release -a` to the crate's display name. */
const LSB_NAMES = new Map<string, string>([
  ["Alpaquita", "Alpaquita Linux"],
  ["ALT Linux", "ALT Linux"],
  ["Amazon", "Amazon Linux AMI"],
  ["AmazonAMI", "Amazon Linux AMI"],
  ["AOSC", "AOSC OS"],
  ["Arch", "Arch Linux"],
  ["Artix", "Artix Linux"],
  ["Bluefin", "Bluefin"],
  ["cachyos", "CachyOS Linux"],
  ["CentOS", "CentOS"],
  ["Debian", "Debian"],
  ["Elementary", "Elementary OS"],
  ["EndeavourOS", "EndeavourOS"],
  ["Fedora", "Fedora"],
  ["Garuda", "Garuda Linux"],
  ["Gentoo", "Gentoo Linux"],
  ["Kali", "Kali Linux"],
  ["Linuxmint", "Linux Mint"],
  ["MaboxLinux", "Mabox"],
  ["ManjaroLinux", "Manjaro"],
  ["Manjaro-ARM", "Manjaro"],
  ["Mariner", "Mariner"],
  ["NixOS", "NixOS"],
  ["NobaraLinux", "Nobara Linux"],
  ["Uos", "UOS"],
  ["OpenCloudOS", "OpenCloudOS"],
  ["openEuler", "EulerOS"],
  ["openSUSE", "openSUSE"],
  ["OracleServer", "Oracle Linux"],
  ["Pika", "PikaOS"],
  ["Pop", "Pop!_OS"],
  ["Raspbian", "Raspberry Pi OS"],
  ["RedHatEnterprise", "Red Hat Enterprise Linux"],
  ["RedHatEnterpriseServer", "Red Hat Enterprise Linux"],
  ["Solus", "Solus"],
  ["SUSE", "SUSE Linux Enterprise Server"],
  ["Ubuntu", "Ubuntu"],
  ["UltramarineLinux", "Ultramarine Linux"],
  ["VoidLinux", "Void Linux"],
  ["Zorin", "Zorin OS"],
])

/** `ID` of `/etc/os-release` to the crate's display name. */
const OS_RELEASE_NAMES = new Map<string, string>([
  ["almalinux", "AlmaLinux"],
  ["alpaquita", "Alpaquita Linux"],
  ["alpine", "Alpine Linux"],
  ["altlinux", "ALT Linux"],
  ["amzn", "Amazon Linux AMI"],
  ["aosc", "AOSC OS"],
  ["arch", "Arch Linux"],
  ["archarm", "Arch Linux"],
  ["artix", "Artix Linux"],
  ["bluefin", "Bluefin"],
  ["cachyos", "CachyOS Linux"],
  ["centos", "CentOS"],
  ["debian", "Debian"],
  ["elementary", "Elementary OS"],
  ["fedora", "Fedora"],
  ["instantos", "instantOS"],
  ["kali", "Kali Linux"],
  ["manjaro-arm", "Manjaro"],
  ["linuxmint", "Linux Mint"],
  ["mariner", "Mariner"],
  ["nixos", "NixOS"],
  ["nobara", "Nobara Linux"],
  ["Uos", "UOS"],
  ["opencloudos", "OpenCloudOS"],
  ["openEuler", "EulerOS"],
  ["ol", "Oracle Linux"],
  ["opensuse", "openSUSE"],
  ["opensuse-leap", "openSUSE"],
  ["opensuse-microos", "openSUSE"],
  ["opensuse-tumbleweed", "openSUSE"],
  ["pika", "PikaOS"],
  ["rhel", "Red Hat Enterprise Linux"],
  ["rocky", "Rocky Linux"],
  ["sled", "SUSE Linux Enterprise Server"],
  ["sles", "SUSE Linux Enterprise Server"],
  ["sles_sap", "SUSE Linux Enterprise Server"],
  ["ubuntu", "Ubuntu"],
  ["ultramarine", "Ultramarine Linux"],
  ["void", "Void Linux"],
  ["zorin", "Zorin OS"],
])

/** Release files of old distributions, in crate order. No prefix: the full text. */
const RELEASE_FILES: ReadonlyArray<{ path: string; type: string; prefix?: string }> = [
  { path: "/etc/mariner-release", type: "Mariner", prefix: "CBL-Mariner" },
  { path: "/etc/centos-release", type: "CentOS", prefix: "release" },
  { path: "/etc/fedora-release", type: "Fedora", prefix: "release" },
  { path: "/etc/alpine-release", type: "Alpine Linux" },
  { path: "/etc/redhat-release", type: "Red Hat Enterprise Linux", prefix: "release" },
]

type OsName = Pick<CodexOsInfo, "type" | "version">

/** `Version::from_string` plus its `Display`. */
function versionText(raw: string | undefined): string {
  if (!raw) return UNKNOWN_VERSION
  const parts = raw.trim().replace(/\.$/, "").split(".")
  if (parts.length > 3 || !parts.every((part) => /^\d+$/.test(part))) return raw
  while (parts.length < 3) parts.push("0")
  return parts.map((part) => part.replace(/^0+(?=\d)/, "")).join(".")
}

/** `Matcher::PrefixedWord`: the word after the first `prefix`. */
function prefixedWord(text: string, prefix: string): string | undefined {
  const start = text.indexOf(prefix)
  if (start < 0) return undefined
  return /^\S*/.exec(text.slice(start + prefix.length).trimStart())?.[0]
}

/** `Matcher::PrefixedVersion`: a word that does not start or end with a dot. */
function prefixedVersion(text: string, prefix: string): string | undefined {
  const word = prefixedWord(text, prefix)
  return word === undefined || word.startsWith(".") || word.endsWith(".") ? undefined : word
}

/** `Matcher::KeyValue`: the value of the first `KEY=value` line. */
function keyValue(text: string, key: string): string | undefined {
  const line = text.split(/\r?\n/).find((l) => l.startsWith(`${key}=`))
  return line?.slice(key.length + 1).replace(/^["\s]+|["\s]+$/g, "")
}

function debianOrRaspberryPi(type: string, host: CodexOsHost): string {
  return type === "Debian" && host.exists("/etc/rpi-issue") ? "Raspberry Pi OS" : type
}

function fromLsbRelease(host: CodexOsHost): OsName | undefined {
  const text = host.run("lsb_release", ["-a"])
  if (!text) return undefined
  const type = LSB_NAMES.get(prefixedWord(text, "Distributor ID:") ?? "")
  if (!type) return undefined
  const release = prefixedVersion(text, "Release:")
  return {
    type: debianOrRaspberryPi(type, host),
    version: release === "rolling" ? "Rolling Release" : versionText(release),
  }
}

function fromReleaseFiles(host: CodexOsHost): OsName | undefined {
  const osRelease = host.readFile("/etc/os-release")
  if (osRelease !== undefined) {
    const type = OS_RELEASE_NAMES.get(keyValue(osRelease, "ID") ?? "")
    if (type) {
      return {
        type: debianOrRaspberryPi(type, host),
        version: versionText(keyValue(osRelease, "VERSION_ID")),
      }
    }
  }
  for (const { path, type, prefix } of RELEASE_FILES) {
    const text = host.readFile(path)
    if (text === undefined) continue
    return { type, version: versionText(prefix ? prefixedVersion(text, prefix) : text.trim()) }
  }
  return undefined
}

function macOsVersion(host: CodexOsHost): string {
  const plist = host.readFile("/System/Library/CoreServices/SystemVersion.plist") ?? ""
  const fromPlist = /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1]
  if (fromPlist !== undefined) return versionText(fromPlist)
  return versionText(prefixedVersion(host.run("sw_vers", []) ?? "", "ProductVersion:"))
}

/** The `uname -m` text. Bun reports `arm64` on Linux, where the kernel says `aarch64`. */
function architectureText(host: CodexOsHost): string {
  if (host.arch === "x64") return "x86_64"
  if (host.arch === "arm64") return host.osType === "Darwin" ? "arm64" : "aarch64"
  return host.arch || "unknown"
}

/** Find the OS values for one host. A missing file or command is not an error. */
export function detectCodexOsInfo(host: CodexOsHost): CodexOsInfo {
  const architecture = architectureText(host)
  switch (host.osType) {
    case "Linux": {
      const name = fromLsbRelease(host) ?? fromReleaseFiles(host)
      return { ...(name ?? { type: "Linux", version: UNKNOWN_VERSION }), architecture }
    }
    case "Darwin":
      return { type: "Mac OS", version: macOsVersion(host), architecture }
    case "Windows_NT":
      return { type: "Windows", version: versionText(host.osRelease), architecture }
    default:
      return {
        type: host.osType || UNKNOWN_VERSION,
        version: versionText(host.osRelease),
        architecture,
      }
  }
}

function processHost(): CodexOsHost {
  return {
    osType: os.type(),
    osRelease: os.release(),
    arch: os.arch(),
    exists: existsSync,
    readFile(path) {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return undefined
      }
    },
    run(command, args) {
      try {
        // The crate ignores the exit code, so only the stdout matters here.
        const result = spawnSync(command, args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: COMMAND_TIMEOUT_MS,
        })
        return result.stdout ?? undefined
      } catch {
        return undefined
      }
    },
  }
}

let cached: CodexOsInfo | undefined

/** The OS values of this process. The first call can start `lsb_release`. */
export function codexOsInfo(): CodexOsInfo {
  cached ??= detectCodexOsInfo(processHost())
  return cached
}
