import CoreGraphics
import Foundation

// `mouse` with `op:"path"`: many freehand strokes in one request. The client
// (lib/strokes.ts) maps the drawing to screen points and calculates the curves,
// so each stroke here is a plain polyline.
//
// The full plan is checked before the first press. Then each stroke has its own
// checks of the window, the element and the time, and each event has the
// checkpoint of `InputService`. No text and no log line has a point.

/// One stroke of a `path`, in screen points.
struct PathStroke {
    var points: [CGPoint]
    /// The indexes of the points that the model gave. Nil: all of them. The others come
    /// from the curve.
    var given: Set<Int>?

    /// The pause after the move to point `i`, in microseconds. The up comes after the last
    /// point, which is the end of the line, so that point always has the long pause.
    func pause(after i: Int) -> useconds_t {
        i == points.count - 1 || given?.contains(i) ?? true ? InputService.pathPointPause : InputService.curvePointPause
    }
}

/// The time plan of a `path`. Pure.
enum PathPlan {
    /// The most strokes of one request. `MAX_PATH_STROKES` in lib/strokes.ts.
    static let maxStrokes = 300

    /// The planned time for the checks before one stroke. It is a budget, not a
    /// measured value. The time is also read again before each stroke.
    static let checkTime: TimeInterval = 0.03

    /// The planned time of one move above its pause: a late wake, the checkpoint
    /// and the post. A budget too.
    static let moveTime: TimeInterval = 0.002

    /// The planned time of one window check in a long stroke. A budget too.
    static let windowCheckTime: TimeInterval = 0.01

    /// The most time of that check, because the button is down. With no answer, the
    /// stroke ends.
    static let windowCheckLimit: TimeInterval = 0.25

    /// The planned time of one stroke, with the pauses of `InputService.stroke` and with
    /// no checks before the press.
    static func strokeTime(_ stroke: PathStroke) -> TimeInterval {
        let count = stroke.points.count
        let moves = stroke.points.indices.dropFirst()
        // One pause comes after the down, and one after the up.
        let pauses = moves.reduce(InputService.pressPause + InputService.curvePointPause) { $0 + stroke.pause(after: $1) }
        let checks = Double(max(0, count - 2) / InputService.strokeCheckInterval) * windowCheckTime
        return Double(pauses) / 1_000_000 + Double(moves.count) * moveTime + checks
    }

    /// The number of strokes, from the first one, that fit in `seconds`.
    static func strokesThatFit(_ strokes: [PathStroke], seconds: TimeInterval) -> Int {
        var used: TimeInterval = 0
        for (i, stroke) in strokes.enumerated() {
            used += checkTime + strokeTime(stroke)
            // The small part is for the rounding of the sum.
            if used > seconds + 0.000_001 { return i }
        }
        return strokes.count
    }

    /// A point outside `frame`, as the index of its stroke and of the point.
    static func outside(_ strokes: [PathStroke], _ frame: CGRect) -> (stroke: Int, point: Int)? {
        for (i, stroke) in strokes.enumerated() {
            if let p = stroke.points.firstIndex(where: { !frame.contains($0) }) { return (i, p) }
        }
        return nil
    }
}

extension Router {
    // MARK: - Parse

    static func parsePath(_ body: Body, button: CGMouseButton, clamp: (CGPoint) -> CGPoint?) -> ParsedInput {
        guard body.int("windowId") != nil || body.int("pid") != nil else {
            return .bad("mouse path requires windowId or pid")
        }
        guard let list = body.any("strokes") as? [Any], !list.isEmpty else {
            return .bad("mouse path requires strokes: a list of flat lists [x,y,x,y]")
        }
        guard list.count <= PathPlan.maxStrokes else {
            return .bad("mouse path accepts \(PathPlan.maxStrokes) strokes maximum")
        }
        var strokes: [PathStroke] = []
        for (i, item) in list.enumerated() {
            guard let flat = item as? [Any] else { return .bad("stroke \(i) must be a flat list of numbers") }
            let numbers = flat.compactMap(finiteNumber)
            guard numbers.count == flat.count else { return .bad("stroke \(i) has a value that is not a finite number") }
            guard numbers.count % 2 == 0 else { return .bad("stroke \(i) has a point with no y") }
            guard numbers.count >= 4 else { return .bad("stroke \(i) needs 2 points or more") }
            let points = stride(from: 0, to: numbers.count, by: 2).map { CGPoint(x: numbers[$0], y: numbers[$0 + 1]) }
            strokes.append(PathStroke(points: points))
        }
        // Only for a curve: the points that need the long pause.
        if let value = body.any("given") {
            let lists = value as? [Any] ?? []
            guard lists.count == strokes.count else { return .bad("given must have one list of indexes for each stroke") }
            for (i, item) in lists.enumerated() {
                let indexes = (item as? [Any])?.map { finiteNumber($0).flatMap(Int.init(exactly:)) } ?? [nil]
                guard indexes.allSatisfy({ $0.map(strokes[i].points.indices.contains) ?? false }) else {
                    return .bad("given must have only indexes of points: see stroke \(i)")
                }
                strokes[i].given = Set(indexes.compactMap { $0 })
            }
        }
        // A plan longer than a session is refused for its time later. So do not ask
        // macOS for the displays of each point after that limit.
        let possible = PathPlan.strokesThatFit(strokes, seconds: InputSessionStore.maxAge)
        for (i, stroke) in strokes.prefix(possible).enumerated() {
            if let p = stroke.points.firstIndex(where: { clamp($0) == nil }) {
                return .bad("stroke \(i), point \(p) must be on-screen")
            }
        }
        return .ok(.path(strokes: strokes, button: button))
    }

    /// Not a boolean and not a string.
    private static func finiteNumber(_ value: Any) -> Double? {
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }

    // MARK: - Run

    /// Draw the strokes. The caller activated the target. After a stop of the call,
    /// `handleInput` sends the stop, with `total` and `partial` of this reply.
    static func runPath(_ strokes: [PathStroke], button: CGMouseButton, target: AXService.InputTarget?,
                        call: InputCall, effects: InputEffects) -> (reply: Reply, completed: Int) {
        let total = strokes.count
        var completed = 0
        /// The button went down for a stroke that is not complete.
        var partial = false

        func refusal(_ status: Int, _ code: String?, _ text: String, _ more: [String: Any] = [:]) -> Reply {
            var json: [String: Any] = ["ok": false, "error": text, "completed": completed, "total": total]
            if let code { json["code"] = code }
            if partial { json["partial"] = true }
            return (status, json.merging(more) { a, _ in a })
        }
        /// The end of each error after the first press.
        func progress() -> String {
            if completed == 0, !partial { return "nothing was drawn" }
            return "\(completed) of \(total) strokes are complete"
                + (partial ? ", and a part of stroke \(completed) is drawn" : "")
                + ". Read the screen, then send the strokes from index \(completed)"
        }

        // With only a pid, this also selects the window, so all strokes go to one window.
        guard var target, let frame = effects.windowFrame(&target, nil) else {
            return (refusal(409, "window_not_found", "the target window could not be read; nothing was drawn"), 0)
        }
        if let bad = PathPlan.outside(strokes, frame) {
            return (refusal(409, "point_not_in_window",
                            "stroke \(bad.stroke), point \(bad.point) is outside the target window; nothing was drawn"), 0)
        }
        let fits = PathPlan.strokesThatFit(strokes, seconds: call.secondsLeft())
        if fits < total {
            return (refusal(400, "path_too_long_for_time",
                            "only \(fits) of \(total) strokes fit in the time that remains; nothing was drawn. "
                                + "Send the strokes in parts", ["fits": fits]), 0)
        }

        /// The checks before each stroke, and again in a long stroke.
        /// - limit: the maximum time of the window read, in a stroke.
        func windowRefusal(limit: TimeInterval? = nil) -> Reply? {
            // The kill switch can come during a long plan.
            if let message = effects.disabled() { return refusal(429, nil, "\(message) \(progress())") }
            guard effects.frontPid() == target.pid else {
                return refusal(409, "window_changed", "a different app came to the front; \(progress())")
            }
            guard let now = effects.windowFrame(&target, limit) else {
                return refusal(409, "window_changed", "the target window closed or cannot be read; \(progress())")
            }
            guard Geometry.framesMatch(now, frame, tolerance: 1) else {
                return refusal(409, "window_changed", "the target window moved or changed its size; \(progress())")
            }
            return nil
        }
        /// The checks immediately before the press of one stroke.
        func check(_ stroke: PathStroke) -> Reply? {
            let points = stroke.points
            if let changed = windowRefusal() { return changed }
            // Each stroke has its own time for these reads, as one click.
            call.restartPointTime()
            if let covered = effects.point(points[0], target, call.pointTimeLeft()) {
                let code = (covered.json as? [String: Any])?["code"] as? String
                return refusal(covered.status, code,
                               "the start of stroke \(completed) is not in the target window, or it could not be read; \(progress())")
            }
            // Stricter than `drag`, which only blocks the keys after such a press.
            if SecureField.clickedFieldError(effects.clickedField(points[0], call.pointTimeLeft()).verdict) != nil {
                return refusal(409, "secure_field",
                               "stroke \(completed) starts on a secure (password) field; \(progress())")
            }
            // The checks can take longer than planned.
            guard call.secondsLeft() >= PathPlan.strokeTime(stroke) else {
                return refusal(409, "path_too_long_for_time", "the time of the request ended; \(progress())")
            }
            // As for a click: the password check possibly got no answer.
            guard call.pointTimeLeft() > 0 else {
                let failure = InputService.Failure.pointNoAnswer
                return refusal(failure.status, failure.code,
                               "the app at the start of stroke \(completed) did not answer in time; \(progress())")
            }
            return nil
        }

        var refused: Reply?
        /// The end of the last full stroke, and the points of a stroke that did not end.
        var trail: [CGPoint] = []
        let outcome = effects.aroundPath(call, { trail }) {
            for stroke in strokes {
                let points = stroke.points
                guard call.checkpoint() == nil else { break }
                if let reply = check(stroke) {
                    // An active user wins over a window that the user moved.
                    _ = call.checkpoint()
                    refused = reply
                    break
                }
                // Not after an act of the user, or "Paused" would change to "on".
                call.unlessHumanActive { effects.cursor(.begin(.drawing, at: points.last)) }
                trail += points
                let drawn = effects.stroke(stroke, button, call) {
                    partial = true
                    // A slow app must not keep the button down until the client stops to wait.
                    refused = call.secondsLeft() > 0 ? windowRefusal(limit: PathPlan.windowCheckLimit)
                        : refusal(409, "path_too_long_for_time", "the time of the request ended; \(progress())")
                    partial = false
                    if refused != nil { _ = call.checkpoint() }
                    return refused == nil
                }
                guard drawn.completed == 1 else {
                    partial = drawn.pressed
                    return InputService.Outcome(completed: completed, failure: drawn.failure)
                }
                trail = points.suffix(1)
                completed += 1
            }
            return InputService.Outcome(completed: completed)
        }

        if let refused { return (refused, completed) }
        if let failure = outcome.failure {
            return (refusal(failure.status, nil, "\(failure.message); \(progress())"), completed)
        }
        guard completed == total else { return (refusal(409, nil, "input stopped"), completed) }
        var json: [String: Any] = ["ok": true, "completed": completed, "total": total]
        if let via = outcome.via { json["via"] = via }
        // Nothing comes after the last stroke, so no check of a next stroke finds this.
        if effects.windowFrame(&target, nil).map({ Geometry.framesMatch($0, frame, tolerance: 1) }) != true {
            json["warning"] = "the target window changed during the last stroke; read the screen"
        }
        return ((200, json), completed)
    }
}
