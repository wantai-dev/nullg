import Darwin
import Foundation

// MARK: - Request Cancellation, Backpressure Queue & Process-Group Subprocess Runner

final class LockedDataBox: @unchecked Sendable {
    private let lock = NSLock()
    private var buf = Data()
    private var completed = false

    func append(_ bytes: UnsafeRawPointer, count: Int) {
        lock.lock()
        buf.append(bytes.assumingMemoryBound(to: UInt8.self), count: count)
        lock.unlock()
    }

    func markCompleted() {
        lock.lock()
        completed = true
        lock.unlock()
    }

    func snapshot() -> (data: Data, completed: Bool) {
        lock.lock()
        let copy = buf
        let done = completed
        lock.unlock()
        return (copy, done)
    }
}

final class SendableBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}

func requestIdKey(_ reqId: Any) -> String {
    if let s = reqId as? String { return "s:\(s)" }
    if let n = reqId as? NSNumber { return "n:\(n.stringValue)" }
    return "o:\(String(describing: reqId))"
}

final class RequestTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = Set<String>()
    private var activePgids: [String: pid_t] = [:]
    private var shuttingDown = false

    func cancel(_ key: String) {
        lock.lock()
        cancelled.insert(key)
        if let p = activePgids[key], p > 0 {
            // Keep lock held across kill() so clearPgid() before waitpid() prevents signaling a recycled PID/PGID.
            _ = Darwin.kill(-p, SIGTERM)
        }
        lock.unlock()
    }

    func cancelAllActive() {
        lock.lock()
        shuttingDown = true
        for p in activePgids.values where p > 0 {
            _ = Darwin.kill(-p, SIGTERM)
        }
        lock.unlock()
    }

    func forceKillAllActiveGroups() {
        lock.lock()
        shuttingDown = true
        for p in activePgids.values where p > 0 {
            // Keep lock held across kill() so clearPgid() before waitpid() prevents signaling a recycled PGID.
            _ = Darwin.kill(-p, SIGKILL)
        }
        lock.unlock()
    }

    func isCancelled(_ key: String?) -> Bool {
        lock.lock()
        let hit = shuttingDown || (key.map { cancelled.contains($0) } ?? false)
        lock.unlock()
        return hit
    }

    func registerPgid(_ key: String?, pgid: pid_t) -> Bool {
        lock.lock()
        let alreadyCancelled = shuttingDown || (key.map { cancelled.contains($0) } ?? false)
        if !alreadyCancelled, let k = key {
            activePgids[k] = pgid
        }
        lock.unlock()
        return alreadyCancelled
    }

    func clearPgid(_ key: String?, pgid: pid_t) {
        guard let k = key else { return }
        lock.lock()
        if activePgids[k] == pgid {
            activePgids.removeValue(forKey: k)
        }
        lock.unlock()
    }

    func finish(_ key: String) {
        lock.lock()
        cancelled.remove(key)
        activePgids.removeValue(forKey: key)
        lock.unlock()
    }
}

let requestTracker = RequestTracker()

final class BoundedWorkQueue: @unchecked Sendable {
    private let lock = NSLock()
    private let maxConcurrent: Int
    private let maxQueued: Int
    private let queue: DispatchQueue
    private var running = 0
    private var pending: [@Sendable () -> Void] = []

    init(label: String, maxConcurrent: Int, maxQueued: Int) {
        self.maxConcurrent = max(1, maxConcurrent)
        self.maxQueued = max(0, maxQueued)
        self.queue = DispatchQueue(label: label, qos: .userInitiated, attributes: .concurrent)
    }

    func tryEnqueue(_ work: @escaping @Sendable () -> Void) -> Bool {
        lock.lock()
        if running < maxConcurrent {
            running += 1
            lock.unlock()
            dispatch(work)
            return true
        }
        if pending.count < maxQueued {
            pending.append(work)
            lock.unlock()
            return true
        }
        lock.unlock()
        return false
    }

    private func dispatch(_ work: @escaping @Sendable () -> Void) {
        queue.async { [self] in
            work()
            self.completeOne()
        }
    }

    private func completeOne() {
        lock.lock()
        if !pending.isEmpty {
            let next = pending.removeFirst()
            lock.unlock()
            dispatch(next)
        } else {
            running = max(0, running - 1)
            lock.unlock()
        }
    }
}

func throwIfCancelled(_ reqKey: String?) throws {
    if requestTracker.isCancelled(reqKey) {
        throw NSError(domain: "agy.computer-use", code: 60, userInfo: [
            NSLocalizedDescriptionKey: "CANCELLED: request was cancelled by client."
        ])
    }
}

struct ProcessRunResult {
    let exitCode: Int32
    let stdout: Data
    let stderr: Data
    let timedOut: Bool
    let cancelled: Bool
    let elapsedMs: Double
}

func envInt(_ key: String, defaultValue: Int, min minVal: Int = 100) -> Int {
    let raw: String? = key.hasPrefix("AGY_")
        ? compatEnv("NULLG_" + key.dropFirst(4), key)
        : ProcessInfo.processInfo.environment[key]
    guard let raw = raw,
          let v = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
          v >= minVal else {
        return defaultValue
    }
    return v
}

func envDouble(_ key: String, defaultValue: Double, min minVal: Double = 0.05) -> Double {
    let raw: String? = key.hasPrefix("AGY_")
        ? compatEnv("NULLG_" + key.dropFirst(4), key)
        : ProcessInfo.processInfo.environment[key]
    guard let raw = raw,
          let v = Double(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
          v >= minVal else {
        return defaultValue
    }
    return v
}

func roundMs(_ ms: Double) -> Double {
    (ms * 10.0).rounded() / 10.0
}

func spawnDrainFd(_ fd: Int32, into box: LockedDataBox, group: DispatchGroup) {
    group.enter()
    DispatchQueue.global(qos: .userInitiated).async {
        var chunk = [UInt8](repeating: 0, count: 8192)
        while true {
            let n = chunk.withUnsafeMutableBytes { raw -> ssize_t in
                guard let base = raw.baseAddress else { return -1 }
                return Darwin.read(fd, base, raw.count)
            }
            if n > 0 {
                chunk.withUnsafeBytes { raw in
                    if let base = raw.baseAddress {
                        box.append(base, count: n)
                    }
                }
            } else if n == 0 {
                break
            } else if errno == EINTR {
                continue
            } else {
                break
            }
        }
        _ = Darwin.close(fd)
        box.markCompleted()
        group.leave()
    }
}

func runProcessWithTimeout(
    executable: String,
    arguments: [String],
    timeoutMs: Int,
    captureStdout: Bool = true,
    reqKey: String? = nil
) throws -> ProcessRunResult {
    try throwIfCancelled(reqKey)
    let t0 = CFAbsoluteTimeGetCurrent()

    var outFds: [Int32] = [-1, -1]
    var errFds: [Int32] = [-1, -1]
    if captureStdout {
        guard Darwin.pipe(&outFds) == 0 else {
            throw NSError(domain: "agy.computer-use", code: 18, userInfo: [NSLocalizedDescriptionKey: "pipe() failed for stdout (errno=\(errno))"])
        }
    }
    guard Darwin.pipe(&errFds) == 0 else {
        if outFds[0] >= 0 { _ = Darwin.close(outFds[0]) }
        if outFds[1] >= 0 { _ = Darwin.close(outFds[1]) }
        throw NSError(domain: "agy.computer-use", code: 18, userInfo: [NSLocalizedDescriptionKey: "pipe() failed for stderr (errno=\(errno))"])
    }

    var fileActions: posix_spawn_file_actions_t? = nil
    posix_spawn_file_actions_init(&fileActions)
    defer { posix_spawn_file_actions_destroy(&fileActions) }

    posix_spawn_file_actions_addopen(&fileActions, STDIN_FILENO, "/dev/null", O_RDONLY, 0)
    if captureStdout {
        posix_spawn_file_actions_adddup2(&fileActions, outFds[1], STDOUT_FILENO)
        posix_spawn_file_actions_addclose(&fileActions, outFds[0])
        posix_spawn_file_actions_addclose(&fileActions, outFds[1])
    } else {
        posix_spawn_file_actions_addopen(&fileActions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0)
    }
    posix_spawn_file_actions_adddup2(&fileActions, errFds[1], STDERR_FILENO)
    posix_spawn_file_actions_addclose(&fileActions, errFds[0])
    posix_spawn_file_actions_addclose(&fileActions, errFds[1])

    // Start child in its own process group (pgid == childPid) so timeout/cancel kills descendants like swift-frontend.
    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    defer { posix_spawnattr_destroy(&attr) }
    posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP))
    posix_spawnattr_setpgroup(&attr, 0)

    let allArgs = [executable] + arguments
    var cArgv: [UnsafeMutablePointer<CChar>?] = allArgs.map { strdup($0) } + [nil]
    defer { for p in cArgv { if let p = p { free(p) } } }

    let envPairs = ProcessInfo.processInfo.environment.map { "\($0.key)=\($0.value)" }
    var cEnvp: [UnsafeMutablePointer<CChar>?] = envPairs.map { strdup($0) } + [nil]
    defer { for p in cEnvp { if let p = p { free(p) } } }

    var childPid: pid_t = 0
    let spawnRc = posix_spawn(&childPid, executable, &fileActions, &attr, &cArgv, &cEnvp)

    // Always close write ends in parent immediately.
    if outFds[1] >= 0 { _ = Darwin.close(outFds[1]) }
    if errFds[1] >= 0 { _ = Darwin.close(errFds[1]) }

    if spawnRc != 0 || childPid <= 0 {
        if outFds[0] >= 0 { _ = Darwin.close(outFds[0]) }
        if errFds[0] >= 0 { _ = Darwin.close(errFds[0]) }
        throw NSError(domain: "agy.computer-use", code: 19, userInfo: [
            NSLocalizedDescriptionKey: "posix_spawn('\(executable)') failed with code \(spawnRc)."
        ])
    }

    let preCancelled = requestTracker.registerPgid(reqKey, pgid: childPid)
    defer { requestTracker.clearPgid(reqKey, pgid: childPid) }

    // Drain stdout and stderr concurrently BEFORE waiting for exit to prevent pipe-buffer deadlock.
    let outBox = LockedDataBox()
    let errBox = LockedDataBox()
    let readGroup = DispatchGroup()
    if captureStdout && outFds[0] >= 0 {
        spawnDrainFd(outFds[0], into: outBox, group: readGroup)
    } else {
        outBox.markCompleted()
    }
    spawnDrainFd(errFds[0], into: errBox, group: readGroup)

    let deadline = t0 + Double(max(100, timeoutMs)) / 1000.0
    var status: Int32 = 0
    var exited = false
    var timedOut = false
    var cancelled = preCancelled

    func childHasExitedNoReap() -> Bool {
        var si = siginfo_t()
        let rc = Darwin.waitid(P_PID, id_t(childPid), &si, WEXITED | WNOHANG | WNOWAIT)
        if rc == 0 && si.si_pid == childPid {
            return true
        }
        return rc < 0 && errno != EINTR
    }

    func reapChildLocked() {
        // Deregister PGID BEFORE reaping childPid so RequestTracker.cancel() can never signal a recycled PID.
        requestTracker.clearPgid(reqKey, pgid: childPid)
        while true {
            let r = Darwin.waitpid(childPid, &status, 0)
            if r < 0 && errno == EINTR { continue }
            break
        }
        exited = true
    }

    func terminateGroupAndReap() {
        _ = Darwin.kill(-childPid, SIGTERM)
        let termDeadline = CFAbsoluteTimeGetCurrent() + 0.25
        var leaderDone = false
        while CFAbsoluteTimeGetCurrent() < termDeadline {
            if childHasExitedNoReap() { leaderDone = true; break }
            usleep(5_000)
        }
        // Sweep the entire process group BEFORE reaping childPid so the PGID cannot be recycled first.
        _ = Darwin.kill(-childPid, SIGKILL)
        if !leaderDone {
            let killDeadline = CFAbsoluteTimeGetCurrent() + 0.5
            while CFAbsoluteTimeGetCurrent() < killDeadline {
                if childHasExitedNoReap() { leaderDone = true; break }
                usleep(5_000)
            }
        }
        if leaderDone {
            reapChildLocked()
        } else {
            requestTracker.clearPgid(reqKey, pgid: childPid)
            let r = Darwin.waitpid(childPid, &status, WNOHANG)
            if r == childPid || r < 0 { exited = true }
        }
    }

    var normalLeaderDone = false
    if cancelled {
        terminateGroupAndReap()
    } else {
        while true {
            if childHasExitedNoReap() {
                normalLeaderDone = true
                break
            }
            if requestTracker.isCancelled(reqKey) {
                cancelled = true
                terminateGroupAndReap()
                break
            }
            if CFAbsoluteTimeGetCurrent() >= deadline {
                timedOut = true
                terminateGroupAndReap()
                break
            }
            usleep(5_000)
        }
    }

    if normalLeaderDone && requestTracker.isCancelled(reqKey) {
        // Skip full 500ms pipe drain when shutting down/cancelled so SIGTERM-ignoring grandchildren are swept immediately.
        _ = Darwin.kill(-childPid, SIGKILL)
    }
    var drainDone = readGroup.wait(timeout: .now() + .milliseconds(500))
    if normalLeaderDone {
        // Sweep any lingering grandchild (e.g. swift-frontend) BEFORE reaping childPid to avoid PID/PGID reuse races.
        _ = Darwin.kill(-childPid, SIGKILL)
        if drainDone == .timedOut {
            drainDone = readGroup.wait(timeout: .now() + .milliseconds(250))
        }
        reapChildLocked()
    }
    _ = drainDone
    let outSnap = outBox.snapshot()
    let errSnap = errBox.snapshot()
    let elapsedMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000.0

    let code: Int32
    if timedOut || cancelled || !exited {
        code = -1
    } else if (status & 0x7f) == 0 {
        code = (status >> 8) & 0xff
    } else {
        code = -(status & 0x7f)
    }
    return ProcessRunResult(
        exitCode: code,
        stdout: outSnap.data,
        stderr: errSnap.data,
        timedOut: timedOut,
        cancelled: cancelled,
        elapsedMs: elapsedMs
    )
}
