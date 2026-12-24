import Foundation

/// Minimal helpers around Foundation's JSONSerialization for the dynamic
/// request/response bodies the daemon speaks. Requests arrive as `[String: Any]`,
/// responses are built as `[String: Any]` / `[Any]` and serialized back.
enum Json {
    /// Parse a JSON object body. Returns an empty dict for empty/blank input,
    /// nil only when the bytes are present but not a JSON object.
    static func parseObject(_ data: Data) -> [String: Any]? {
        if data.isEmpty { return [:] }
        let trimmed = data.trimmingTrailingWhitespaceLikeBytes()
        if trimmed.isEmpty { return [:] }
        guard let obj = try? JSONSerialization.jsonObject(with: trimmed, options: [.fragmentsAllowed])
        else { return nil }
        if let dict = obj as? [String: Any] { return dict }
        return nil
    }

    /// Serialize any JSON-compatible value to UTF-8 bytes. JSON has no NaN and
    /// no infinity, so they become null.
    static func encode(_ value: Any) -> Data {
        // `data` raises an Objective-C exception for a value that is not valid.
        // `try?` does not catch it, so test the value first.
        let safe: Any? = isValid(value) ? value : [finite(value)].first(where: isValid)
        if let safe, let data = try? JSONSerialization.data(
            withJSONObject: safe, options: [.fragmentsAllowed, .sortedKeys])
        {
            return data
        }
        // Fallback: stringify defensively.
        let fallback = ["error": "failed to encode response"]
        return (try? JSONSerialization.data(withJSONObject: fallback)) ?? Data("{}".utf8)
    }

    /// In an array, because the test refuses a string or a number at the top.
    private static func isValid(_ value: Any) -> Bool {
        JSONSerialization.isValidJSONObject([value])
    }

    /// A copy with null for each number that is not finite.
    private static func finite(_ value: Any) -> Any {
        if let dict = value as? [String: Any] { return dict.mapValues(finite) }
        if let list = value as? [Any] { return list.map(finite) }
        if let number = value as? NSNumber, !number.doubleValue.isFinite { return NSNull() }
        return value
    }
}

extension Data {
    fileprivate func trimmingTrailingWhitespaceLikeBytes() -> Data {
        var end = count
        let ws: Set<UInt8> = [0x20, 0x09, 0x0a, 0x0d]
        while end > 0, ws.contains(self[startIndex + end - 1]) { end -= 1 }
        var start = 0
        while start < end, ws.contains(self[startIndex + start]) { start += 1 }
        return subdata(in: (startIndex + start)..<(startIndex + end))
    }
}

/// Typed accessors over a `[String: Any]` request body.
struct Body {
    let raw: [String: Any]
    init(_ raw: [String: Any]) { self.raw = raw }

    func string(_ key: String) -> String? { raw[key] as? String }
    func bool(_ key: String) -> Bool? {
        if let b = raw[key] as? Bool { return b }
        if let n = raw[key] as? NSNumber { return n.boolValue }
        return nil
    }
    private static func isBool(_ n: NSNumber) -> Bool {
        CFGetTypeID(n) == CFBooleanGetTypeID()
    }

    func int(_ key: String) -> Int? {
        if let n = raw[key] as? NSNumber {
            if Self.isBool(n) { return nil }
            if CFNumberIsFloatType(n) {
                let d = n.doubleValue
                guard d.isFinite, d == d.rounded(.towardZero) else { return nil }
                return Int(exactly: d)
            }
            let d = n.doubleValue
            if d < 0 { return Int(exactly: n.int64Value) }
            return Int(exactly: n.uint64Value)
        }
        if let s = raw[key] as? String { return Int(s) }
        return nil
    }
    func double(_ key: String) -> Double? {
        if let n = raw[key] as? NSNumber {
            if Self.isBool(n) { return nil }
            let d = n.doubleValue
            return d.isFinite ? d : nil
        }
        if let s = raw[key] as? String, let d = Double(s), d.isFinite { return d }
        return nil
    }
    func cgFloat(_ key: String) -> CGFloat? {
        if let d = double(key) { return CGFloat(d) }
        return nil
    }
    /// True when `key` is absent, or when its value is an exact integer in
    /// `range`. Booleans, non-integer floats, non-finite numbers, and values
    /// outside `range` give false. A string that is not an integer counts as
    /// absent, as in `int`.
    func intFits(_ key: String, _ range: ClosedRange<Int64>) -> Bool {
        if let n = raw[key] as? NSNumber {
            if Self.isBool(n) { return false }
            if CFNumberIsFloatType(n) {
                let d = n.doubleValue
                guard d.isFinite, d == d.rounded(.towardZero) else { return false }
                guard let v = Int64(exactly: d) else { return false }
                return range.contains(v)
            }
            let d = n.doubleValue
            if d < 0 { return range.contains(n.int64Value) }
            guard let v = Int64(exactly: n.uint64Value) else { return false }
            return range.contains(v)
        }
        if let s = raw[key] as? String, let v = Int64(s) { return range.contains(v) }
        return true
    }
    func stringArray(_ key: String) -> [String]? { raw[key] as? [String] }
    /// A value that may be string/number/bool, for setValue.
    func any(_ key: String) -> Any? { raw[key] }
}
