import Foundation

/// The rules of `find`: which text counts for `title`, which matches stay and
/// when the walk stops. Pure: `AXService.find` makes the Accessibility reads.
struct FindSearch {
    /// The attribute that holds the text of the `title` filter.
    enum Field: String {
        case title, description, help
    }

    /// The first attribute that holds `text`, or nil. Help counts only when
    /// there is no title and no description, the same as in a snapshot line.
    /// Else "Delete" finds a "Send" button with "Send and delete the draft".
    static func field(holding text: String, title: String?, description: @autoclosure () -> String?,
                      help: @autoclosure () -> String?) -> Field? {
        func hit(_ s: String?) -> Bool { s?.localizedCaseInsensitiveContains(text) ?? false }
        if hit(title) { return .title }
        let description = description()
        if hit(description) { return .description }
        guard (title ?? "").isEmpty, (description ?? "").isEmpty else { return nil }
        return hit(help()) ? .help : nil
    }

    static let maxVisits = 6_000
    static let maxDepth = 40

    let limit: Int
    /// True when the time is used.
    let expired: () -> Bool
    /// The search did not see each element, or a match was dropped.
    private(set) var truncated = false
    private var visits = 0
    /// The title matches, and all matches when there is no `title` filter.
    private var main: [[String: Any]] = []
    private var others: [[String: Any]] = []

    init(limit: Int, expired: @escaping () -> Bool) {
        self.limit = max(0, limit)
        self.expired = expired
    }

    /// True when the walk can visit one more element. Only `main` can stop it:
    /// a title match can come after many matches in the description or help.
    mutating func hasRoom() -> Bool {
        if main.count >= limit || visits >= Self.maxVisits {
            truncated = true
            return false
        }
        return hasTime()
    }

    /// `hasRoom` for an element at this depth. It counts the visit.
    mutating func enter(depth: Int) -> Bool {
        if depth > Self.maxDepth { truncated = true }
        guard depth <= Self.maxDepth, hasRoom() else { return false }
        visits += 1
        return true
    }

    mutating func hasTime() -> Bool {
        if expired() {
            truncated = true
            return false
        }
        return true
    }

    /// A part of the tree could not be read or checked.
    mutating func missedPart() { truncated = true }

    /// True when there is a place for the match. Ask before the reads of its body.
    mutating func hasPlace(_ field: Field?) -> Bool {
        if field == nil || field == .title || others.count < limit { return true }
        truncated = true
        return false
    }

    /// Add a match. `field`: nil when there is no `title` filter.
    mutating func add(_ body: [String: Any], _ field: Field?) {
        guard let field else { main.append(body); return }
        let marked = body.merging(["matchedBy": field.rawValue]) { $1 }
        if field == .title { main.append(marked) } else { others.append(marked) }
    }

    /// The title matches come first, so `matches[0]` of a batch ref is the
    /// nearest one.
    var result: [String: Any] {
        let all = main + others
        let shown = Array(all.prefix(limit))
        return ["matches": shown, "count": shown.count, "truncated": truncated || all.count > limit]
    }
}
