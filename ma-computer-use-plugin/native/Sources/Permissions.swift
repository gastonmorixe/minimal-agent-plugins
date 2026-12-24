import ApplicationServices
import CoreGraphics
import AppKit
import Foundation

/// TCC permission checks + prompts for the three services a computer-use helper
/// touches: Accessibility (read AX + post events), Screen Recording (screenshots),
/// Input Monitoring (the detector in HumanActivity.swift sees that the user is
/// active, so each input route needs it).
///
/// When a terminal (or the CLI in a terminal) starts this helper, macOS checks
/// the grants of that terminal app, not of this binary. The helper signature
/// does not change the result. Give the grants to the terminal app.
enum Permissions {
    /// The grant hint for every "not granted" result. The user has no build
    /// tools and no `cud`, so the hint names only System Settings. A new grant
    /// can apply only after the terminal app starts again. Keep it the same as
    /// `GRANT_HINT` in `lib/missing-helper.ts` (a test compares the two).
    static let grantHint =
        "Give Accessibility, Screen Recording and Input Monitoring to the terminal app that runs " +
        "minimal-agent (System Settings > Privacy & Security). Then quit the terminal app, open it again, and try again."

    static func accessibilityTrusted(prompt: Bool) -> Bool {
        if prompt {
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            let opts = [key: true] as CFDictionary
            return AXIsProcessTrustedWithOptions(opts)
        }
        return AXIsProcessTrusted()
    }

    static func screenRecordingGranted() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    @discardableResult
    static func requestScreenRecording() -> Bool {
        CGRequestScreenCaptureAccess()
    }

    static func inputMonitoringGranted() -> Bool {
        CGPreflightListenEventAccess()
    }

    @discardableResult
    static func requestInputMonitoring() -> Bool {
        CGRequestListenEventAccess()
    }

    /// Status snapshot of all three.
    static func status() -> [String: Any] {
        [
            "ax": accessibilityTrusted(prompt: false),
            "screen": screenRecordingGranted(),
            "input": inputMonitoringGranted(),
        ]
    }

    /// Open the right System Settings privacy pane.
    static func openSettings(_ pane: String) {
        let anchor: String
        switch pane {
        case "ax", "accessibility": anchor = "Privacy_Accessibility"
        case "screen", "screencapture": anchor = "Privacy_ScreenCapture"
        case "input", "listenevent": anchor = "Privacy_ListenEvent"
        default: anchor = "Privacy_Accessibility"
        }
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            onMainSync {
                _ = NSWorkspace.shared.open(url)
            }
        }
    }

    /// Handle the `perms` route. With prompt:true, fires native prompts for any
    /// missing permission and opens the relevant Settings pane.
    static func handle(prompt: Bool, pane: String?) -> [String: Any] {
        var result = status()
        if prompt {
            var instructions: [String] = []
            if !(result["ax"] as? Bool ?? false) {
                _ = accessibilityTrusted(prompt: true)
                openSettings("ax")
                instructions.append(
                    "Enable the terminal app that runs minimal-agent under System Settings > Privacy & Security > Accessibility.")
            }
            if !(result["screen"] as? Bool ?? false) {
                requestScreenRecording()
                openSettings("screen")
                instructions.append(
                    "Enable the terminal app that runs minimal-agent under System Settings > Privacy & Security > Screen & System Audio Recording.")
            }
            if let pane, pane == "input", !(result["input"] as? Bool ?? false) {
                requestInputMonitoring()
                openSettings("input")
                instructions.append(
                    "Enable the terminal app that runs minimal-agent under System Settings > Privacy & Security > Input Monitoring.")
            }
            // Re-read after prompting (state may not flip until relaunch).
            result = status()
            if !instructions.isEmpty {
                result["instructions"] = instructions
                result["note"] = grantHint
            }
        }
        return result
    }
}
