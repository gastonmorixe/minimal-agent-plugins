import Foundation

/// A tiny HTTP/1.1 server over a UNIX domain socket.
///
/// One request per connection, Content-Length bodies only, no keep-alive.
/// - Single-instance lifetime `flock` on `<sock>.lock` before unlinking/binding.
/// - Records bound `(st_dev, st_ino)` and only unlinks in `stop()` if they match.
/// - Watches bound socket via kqueue vnode monitor (`O_EVTONLY`) plus periodic
///   `lstat` fallback to self-exit if unlinked or replaced.
/// - Routes `GET /ping` and `POST /ping` off the serial `work` queue so liveness
///   never blocks behind slow captures or AX calls.
final class HTTPServer {
    /// - clientGone: true when the client closed the connection. It is valid only
    ///   while the handler runs, because the descriptor closes after it.
    /// - endsAt: when the client stops to wait, on `HumanActivityMonitor.uptime`.
    typealias Handler = (_ route: String, _ body: [String: Any], _ clientGone: @escaping () -> Bool,
                         _ endsAt: TimeInterval) -> (status: Int, json: Any)
    typealias PingHandler = () -> (status: Int, json: Any)

    static let maxHeaderBytes = 1 * 1024 * 1024
    static let maxBodyBytes = 16 * 1024 * 1024

    private let socketPath: String
    private let handler: Handler
    private let pingHandler: PingHandler
    private let onSocketLost: ((String) -> Void)?

    private let work = DispatchQueue(label: "dev.example.computeruse.work")
    private let ioQueue = DispatchQueue(label: "dev.example.computeruse.io", attributes: .concurrent)
    private let monitorQueue = DispatchQueue(label: "dev.example.computeruse.monitor")
    private let ioLimit = DispatchSemaphore(value: 32)

    private let stateLock = NSLock()
    private var listenFD: Int32 = -1
    private var lockFD: Int32 = -1
    private var accepting = false
    private var stopped = false
    private var hasBoundStat = false
    private var boundDev: dev_t = 0
    private var boundIno: ino_t = 0
    private var vnodeSource: DispatchSourceFileSystemObject?
    private var inodeTimer: DispatchSourceTimer?

    init(
        socketPath: String,
        pingHandler: @escaping PingHandler,
        onSocketLost: ((String) -> Void)? = nil,
        handler: @escaping Handler
    ) {
        self.socketPath = socketPath
        self.pingHandler = pingHandler
        self.onSocketLost = onSocketLost
        self.handler = handler
    }

    /// Acquire `<sock>.lock` flock, bind + listen, record inode, and start socket monitor.
    func start() throws {
        let dir = (socketPath as NSString).deletingLastPathComponent
        try Paths.makePrivateDir(dir, owned: Paths.ownsDir(dir))

        // 1. Acquire exclusive non-blocking flock BEFORE touching socketPath.
        let lockPath = Paths.lockPath(socketPath: socketPath)
        let lfd = try Self.takeLock(lockPath)

        var cleanupLock = true
        defer {
            if cleanupLock { close(lfd) }
        }

        // 2. Safe to remove stale socket file now that we hold the exclusive flock.
        unlink(socketPath)

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Self.err("socket() failed: \(Self.errnoString())") }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
        guard pathBytes.count <= maxLen else {
            close(fd)
            throw Self.err("socket path too long (\(pathBytes.count) > \(maxLen)): \(socketPath)")
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: UInt8.self, capacity: maxLen + 1) { dst in
                for (i, b) in pathBytes.enumerated() { dst[i] = b }
                dst[pathBytes.count] = 0
            }
        }

        let size = socklen_t(MemoryLayout<sockaddr_un>.size)
        // Tighten umask around bind() to close the chmod TOCTOU window.
        let oldMask = umask(0o077)
        let bindResult = withUnsafePointer(to: &addr) { p -> Int32 in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, size)
            }
        }
        let bindErrno = errno
        umask(oldMask)
        guard bindResult == 0 else {
            close(fd)
            throw Self.err("bind() failed: \(String(cString: strerror(bindErrno)))")
        }
        _ = fchmodat(AT_FDCWD, socketPath, 0o600, AT_SYMLINK_NOFOLLOW)

        guard listen(fd, 64) == 0 else {
            let e = errno
            close(fd)
            unlink(socketPath)
            throw Self.err("listen() failed: \(String(cString: strerror(e)))")
        }

        var st = stat()
        guard lstat(socketPath, &st) == 0 else {
            let e = errno
            close(fd)
            unlink(socketPath)
            throw Self.err("lstat(\(socketPath)) failed: \(String(cString: strerror(e)))")
        }

        // Write daemon metadata into the locked file.
        let meta: [String: Any] = [
            "pid": Int(getpid()),
            "startTime": NSNumber(value: nowEpochMs()),
            "sockIno": NSNumber(value: UInt64(st.st_ino)),
            "sockDev": NSNumber(value: Int64(st.st_dev)),
        ]
        var metaData = Json.encode(meta)
        metaData.append(0x0a)
        _ = ftruncate(lfd, 0)
        _ = lseek(lfd, 0, SEEK_SET)
        metaData.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
                _ = write(lfd, base, raw.count)
            }
        }

        cleanupLock = false
        stateLock.lock()
        listenFD = fd
        lockFD = lfd
        boundDev = st.st_dev
        boundIno = st.st_ino
        hasBoundStat = true
        accepting = true
        stopped = false
        stateLock.unlock()

        DaemonState.shared.setSocket(path: socketPath, inode: UInt64(st.st_ino))
        startSocketMonitor(expectedDev: st.st_dev, expectedIno: st.st_ino)
    }

    /// The longest time that a helper needs to exit after its `ping` gives a 503: the
    /// limit of `AppShutdown` (1 s) and its `exit(0)` (0.5 s).
    static let lockWait: TimeInterval = 2

    /// The lock file with its `flock`. A client can start this helper while the old one
    /// still exits, so wait for the lock. The lock keeps two helpers off one socket.
    static func takeLock(_ path: String, wait: TimeInterval = lockWait) throws -> Int32 {
        let fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw err("open(\(path)) failed: \(errnoString())") }
        let end = HumanActivityMonitor.uptime() + wait
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            let e = errno
            if e == EWOULDBLOCK, HumanActivityMonitor.uptime() < end {
                usleep(20_000)
                continue
            }
            close(fd)
            if e == EWOULDBLOCK { throw err("another daemon holds \(path) (flock EWOULDBLOCK)") }
            throw err("flock(\(path)) failed: \(String(cString: strerror(e)))")
        }
        return fd
    }

    /// Run the accept loop (blocks the calling thread). Call on a background thread.
    func acceptLoop() {
        var backoffUs: useconds_t = 0
        while true {
            let (isAccepting, fd) = currentAcceptState()
            if !isAccepting || fd < 0 { break }

            let clientFD = accept(fd, nil, nil)
            if clientFD < 0 {
                let e = errno
                if !isCurrentlyAccepting() { break }
                if e == EINTR { continue }
                if e == EBADF || e == EINVAL || e == ENOTSOCK { break }
                if e == ECONNABORTED { continue }
                // Persistent error (EMFILE/ENFILE/ENOMEM/etc.): backoff to avoid 100% CPU spin.
                backoffUs = backoffUs == 0 ? 10_000 : min(backoffUs * 2, 250_000)
                usleep(backoffUs)
                continue
            }
            backoffUs = 0
            configureClientSocket(clientFD)

            ioLimit.wait()
            let limit = ioLimit
            ioQueue.async { [weak self] in
                defer { limit.signal() }
                guard let self else {
                    close(clientFD)
                    return
                }
                self.handleConnection(clientFD)
            }
        }
    }

    func stop() {
        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        stopped = true
        accepting = false
        let fd = listenFD
        listenFD = -1
        let lfd = lockFD
        lockFD = -1
        let hadStat = hasBoundStat
        let dev = boundDev
        let ino = boundIno
        let vsrc = vnodeSource
        vnodeSource = nil
        let itimer = inodeTimer
        inodeTimer = nil
        stateLock.unlock()

        vsrc?.cancel()
        itimer?.cancel()

        if fd >= 0 {
            _ = shutdown(fd, SHUT_RDWR)
            close(fd)
        }

        // Only unlink if the socket at socketPath still matches our bound (st_dev, st_ino).
        if hadStat {
            var st = stat()
            if lstat(socketPath, &st) == 0 && st.st_dev == dev && st.st_ino == ino {
                unlink(socketPath)
            }
        }

        if lfd >= 0 {
            close(lfd)
        }
    }

    // MARK: - Socket monitor

    private func startSocketMonitor(expectedDev: dev_t, expectedIno: ino_t) {
        var vsrc: DispatchSourceFileSystemObject?
        let checkSocketStillOurs: () -> Bool = { [socketPath] in
            var st = stat()
            return lstat(socketPath, &st) == 0 && st.st_dev == expectedDev && st.st_ino == expectedIno
        }
        let vfd = open(socketPath, O_EVTONLY | O_CLOEXEC)
        if vfd >= 0 {
            let src = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: vfd,
                eventMask: [.delete, .rename, .revoke],
                queue: monitorQueue
            )
            src.setEventHandler { [weak self] in
                guard let self, self.isCurrentlyAccepting() else { return }
                self.onSocketLost?("socket unlinked or replaced (vnode event)")
            }
            src.setCancelHandler {
                close(vfd)
            }
            src.resume()
            vsrc = src
        } else {
            // macOS returns EOPNOTSUPP on open(S_IFSOCK, O_EVTONLY); watch the
            // parent directory for unlink/rename writes and verify via lstat.
            let dirPath = (socketPath as NSString).deletingLastPathComponent
            let dfd = open(dirPath, O_EVTONLY | O_CLOEXEC)
            if dfd >= 0 {
                let src = DispatchSource.makeFileSystemObjectSource(
                    fileDescriptor: dfd,
                    eventMask: [.write, .delete, .rename, .revoke],
                    queue: monitorQueue
                )
                src.setEventHandler { [weak self] in
                    guard let self, self.isCurrentlyAccepting() else { return }
                    if !checkSocketStillOurs() {
                        self.onSocketLost?("socket unlinked or replaced (dir vnode event)")
                    }
                }
                src.setCancelHandler {
                    close(dfd)
                }
                src.resume()
                vsrc = src
            }
        }

        // Periodic lstat fallback (handles ancestor-dir rename or vnode edge cases).
        let timer = DispatchSource.makeTimerSource(queue: monitorQueue)
        timer.schedule(deadline: .now() + .seconds(2), repeating: .seconds(2))
        timer.setEventHandler { [weak self] in
            guard let self, self.isCurrentlyAccepting() else { return }
            if !checkSocketStillOurs() {
                self.onSocketLost?("socket inode missing or changed (lstat check)")
            }
        }
        timer.resume()

        stateLock.lock()
        if stopped {
            stateLock.unlock()
            vsrc?.cancel()
            timer.cancel()
        } else {
            vnodeSource = vsrc
            inodeTimer = timer
            stateLock.unlock()
        }
    }

    // MARK: - Thread-safe state helpers

    private func currentAcceptState() -> (Bool, Int32) {
        stateLock.lock()
        let res = (accepting, listenFD)
        stateLock.unlock()
        return res
    }

    private func isCurrentlyAccepting() -> Bool {
        stateLock.lock()
        let res = accepting
        stateLock.unlock()
        return res
    }

    private func configureClientSocket(_ fd: Int32) {
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        var tv = timeval(tv_sec: 5, tv_usec: 0)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var one: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    }

    // MARK: - Per-connection

    enum ParseResult {
        case ok(route: String, body: [String: Any], timeoutMs: Int, style: BadgeStyle?)
        case error(status: Int, message: String)
    }

    struct ParseError: Error, Equatable {
        let status: Int
        let message: String
    }

    struct HeaderParseResult: Equatable {
        let route: String
        let contentLength: Int
        let timeoutMs: Int
        let style: BadgeStyle?
    }

    static func parseHeaders(_ headerText: String) -> Result<HeaderParseResult, ParseError> {
        let lines = headerText.split(separator: "\r\n", omittingEmptySubsequences: false)
        guard let requestLine = lines.first else {
            return .failure(ParseError(status: 400, message: "missing request line"))
        }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else {
            return .failure(ParseError(status: 400, message: "malformed request line"))
        }
        let rawPath = String(parts[1])
        let pathNoQuery = rawPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? rawPath
        let route = pathNoQuery.hasPrefix("/") ? String(pathNoQuery.dropFirst()) : pathNoQuery

        var contentLength = 0
        for line in lines.dropFirst() {
            let lower = line.lowercased()
            if lower.hasPrefix("transfer-encoding:") {
                return .failure(ParseError(status: 400, message: "Transfer-Encoding is not supported"))
            }
            if lower.hasPrefix("content-length:") {
                let rawVal = line.drop(while: { $0 != ":" }).dropFirst()
                    .trimmingCharacters(in: .whitespaces)
                guard let parsedLen = Int(rawVal), parsedLen >= 0 else {
                    return .failure(ParseError(status: 400, message: "invalid Content-Length"))
                }
                if parsedLen > Self.maxBodyBytes {
                    return .failure(ParseError(status: 413, message: "request body exceeds \(Self.maxBodyBytes) bytes"))
                }
                contentLength = parsedLen
            }
        }
        return .success(HeaderParseResult(
            route: route,
            contentLength: contentLength,
            timeoutMs: Self.timeoutMs(headers: Array(lines.dropFirst())),
            style: BadgeStyle.asked(headers: Array(lines.dropFirst()))
        ))
    }

    static func parseBody(_ bodyData: Data, contentLength: Int) -> Result<[String: Any], ParseError> {
        if contentLength == 0 {
            return .success([:])
        }
        guard let parsed = Json.parseObject(bodyData) else {
            return .failure(ParseError(status: 400, message: "invalid JSON body"))
        }
        return .success(parsed)
    }

    private func handleConnection(_ fd: Int32) {
        // First, so the time in the `work` queue counts too.
        let startedAt = HumanActivityMonitor.uptime()
        switch readRequest(fd) {
        case let .error(status, message):
            writeResponse(fd, status: status, json: ["error": message])
            close(fd)
            return

        case let .ok(route, body, timeoutMs, style):
            // Release the concurrent I/O slot once request bytes are read (or after ping).
            if route == "ping" {
                let result = pingHandler()
                writeResponse(fd, status: result.status, json: result.json)
                close(fd)
                return
            }
            // Not in `work`: after an abort, the end must not wait for a slow
            // read. It also runs when its client is gone.
            if Self.isSessionEnd(route, body) {
                DaemonState.shared.beginWork()
                defer { DaemonState.shared.endWork() }
                let result = handler(route, body, { false }, startedAt + Double(timeoutMs) / 1000)
                writeResponse(fd, status: result.status, json: result.json)
                close(fd)
                return
            }
            work.async { [weak self] in
                defer { close(fd) }
                guard let self else { return }
                let gone = { peerClosed(fd) }
                // Nobody reads the response, so do not run the request.
                if gone() { return }
                // In the sequence of the requests: the last session that starts wins.
                if let style { StatusFeed.shared.use(style) }
                DaemonState.shared.beginWork()
                defer { DaemonState.shared.endWork() }
                let result = self.handler(route, body, gone, startedAt + Double(timeoutMs) / 1000)
                self.writeResponse(fd, status: result.status, json: result.json)
            }
        }
    }

    /// The end of an input session. `InputSessionStore.end` is thread safe.
    static func isSessionEnd(_ route: String, _ body: [String: Any]) -> Bool {
        route == "inputSession" && body["op"] as? String == "end"
    }

    /// The limit of a client that sends no `x-timeout-ms` (`REQUEST_TIMEOUT_MS`
    /// in lib/client.ts).
    static let defaultTimeoutMs = 30_000

    /// The time that the client waits, from its `x-timeout-ms` header. A value
    /// that is not an integer of 1 or more gives the default.
    static func timeoutMs<S: StringProtocol>(headers: [S]) -> Int {
        for line in headers {
            let parts = line.split(separator: ":", maxSplits: 1)
            guard parts.count == 2, parts[0].lowercased() == "x-timeout-ms" else { continue }
            if let ms = Int(parts[1].trimmingCharacters(in: .whitespaces)), ms >= 1 { return ms }
        }
        return defaultTimeoutMs
    }

    /// Read one HTTP request: request line + headers + Content-Length body.
    private func readRequest(_ fd: Int32) -> ParseResult {
        var buffer = Data()
        var headerEnd: Range<Data.Index>?
        while headerEnd == nil {
            guard let chunk = readChunk(fd), !chunk.isEmpty else { break }
            buffer.append(chunk)
            headerEnd = buffer.range(of: Data("\r\n\r\n".utf8))
            if buffer.count > Self.maxHeaderBytes {
                return .error(status: 431, message: "request headers too large")
            }
        }
        guard let he = headerEnd else {
            return .error(status: 400, message: "malformed request")
        }

        let headerData = buffer.subdata(in: buffer.startIndex..<he.lowerBound)
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            return .error(status: 400, message: "malformed request headers")
        }
        let headerInfo: HeaderParseResult
        switch Self.parseHeaders(headerText) {
        case .success(let info): headerInfo = info
        case .failure(let err): return .error(status: err.status, message: err.message)
        }

        let contentLength = headerInfo.contentLength
        var bodyData = buffer.subdata(in: he.upperBound..<buffer.endIndex)
        while bodyData.count < contentLength {
            let remaining = contentLength - bodyData.count
            guard let chunk = readChunk(fd, max: min(64 * 1024, remaining)), !chunk.isEmpty else {
                return .error(status: 400, message: "truncated request body")
            }
            bodyData.append(chunk)
        }
        if bodyData.count > contentLength {
            bodyData = bodyData.subdata(in: bodyData.startIndex..<(bodyData.startIndex + contentLength))
        }

        switch Self.parseBody(bodyData, contentLength: contentLength) {
        case .success(let parsed):
            return .ok(route: headerInfo.route, body: parsed, timeoutMs: headerInfo.timeoutMs,
                       style: headerInfo.style)
        case .failure(let err):
            return .error(status: err.status, message: err.message)
        }
    }

    private func readChunk(_ fd: Int32, max: Int = 64 * 1024) -> Data? {
        var buf = [UInt8](repeating: 0, count: max)
        while true {
            let n = read(fd, &buf, max)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return nil }
            return Data(buf[0..<n])
        }
    }

    private func writeResponse(_ fd: Int32, status: Int, json: Any) {
        let payload = Json.encode(json)
        let reason = Self.reason(status)
        var header = "HTTP/1.1 \(status) \(reason)\r\n"
        header += "Content-Type: application/json\r\n"
        header += "Content-Length: \(payload.count)\r\n"
        header += "Connection: close\r\n\r\n"
        var out = Data(header.utf8)
        out.append(payload)
        out.withUnsafeBytes { rawBuf in
            var off = 0
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            let total = rawBuf.count
            while off < total {
                let n = write(fd, base + off, total - off)
                if n < 0 && errno == EINTR { continue }
                if n <= 0 { break }
                off += n
            }
        }
    }

    private static func reason(_ status: Int) -> String {
        switch status {
        case 200: return "OK"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 409: return "Conflict"
        case 413: return "Payload Too Large"
        case 429: return "Too Many Requests"
        case 431: return "Request Header Fields Too Large"
        case 499: return "Client Closed Request"
        case 500: return "Internal Server Error"
        case 503: return "Service Unavailable"
        default: return "Status"
        }
    }

    private static func err(_ message: String) -> NSError {
        NSError(domain: "ComputerUseHelper.HTTPServer", code: 1,
                userInfo: [NSLocalizedDescriptionKey: message])
    }

    private static func errnoString() -> String { String(cString: strerror(errno)) }
}
