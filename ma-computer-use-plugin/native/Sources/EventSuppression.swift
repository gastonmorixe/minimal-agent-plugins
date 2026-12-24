import CoreGraphics

/// Configures the one shared `CGEventSource`, so posted synthetic events do not
/// suppress physical hardware input from the user.
///
/// CoreGraphics creates new `CGEventSource` instances with a 0.25 s default
/// suppression interval (`CGEventSource.h:233-234`) and empirically a zero
/// filter mask during both `.eventSuppressionStateSuppressionInterval` and
/// `.eventSuppressionStateRemoteMouseDrag` on modern macOS.
///
/// The source uses `.hidSystemState`, the state that passed the live check of
/// helper version 6. Its table is the hardware table, which has two effects:
/// 1. A button or a modifier that the agent holds can show in
///    `flagsState(.hidSystemState)` and `buttonState(.hidSystemState)`. The
///    detector reads them only in the quiet wait, before the agent posts.
/// 2. A new event can start with the modifier flags of the user, so each key
///    event sets its flags.
/// Do not make a source for each call. One long-lived source keeps one set of
/// suppression settings for all events.
enum EventSuppression {
    static let permitAll: CGEventFilterMask = [
        .permitLocalMouseEvents,
        .permitLocalKeyboardEvents,
        .permitSystemDefinedEvents,
    ]

    /// Creates a fresh unconfigured event source. Exposed for offline self-tests
    /// so `CGEventSource(stateID: .hidSystemState)` exists in one place.
    static func makeUnconfiguredSource() -> CGEventSource? {
        CGEventSource(stateID: .hidSystemState)
    }

    /// Disables local hardware event suppression for both suppression states.
    static func configure(_ source: CGEventSource) {
        source.localEventsSuppressionInterval = 0
        source.setLocalEventsFilterDuringSuppressionState(
            permitAll, state: .eventSuppressionStateSuppressionInterval
        )
        source.setLocalEventsFilterDuringSuppressionState(
            permitAll, state: .eventSuppressionStateRemoteMouseDrag
        )
    }

    /// True when `source` has a zero suppression interval and permits all local
    /// event classes in both suppression states.
    static func isConfigured(_ source: CGEventSource) -> Bool {
        let intervalMask = source.getLocalEventsFilterDuringSuppressionState(
            .eventSuppressionStateSuppressionInterval
        )
        let dragMask = source.getLocalEventsFilterDuringSuppressionState(
            .eventSuppressionStateRemoteMouseDrag
        )
        return source.localEventsSuppressionInterval == 0
            && intervalMask.contains(permitAll)
            && dragMask.contains(permitAll)
    }

    /// The single long-lived event source shared by `InputService` and
    /// `HeldButton.upEvent`. Tagged with `agentEventTag` so the human detector
    /// ignores synthetic events posted from it.
    static let sharedSource: CGEventSource? = {
        guard let source = makeUnconfiguredSource() else { return nil }
        source.userData = agentEventTag
        configure(source)
        return source
    }()
}
