import CoreGraphics
import CoreML
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

// MARK: - Vision OCR (Auto-Recycling Worker + Precompiled Binary + Apple-Signed /usr/bin/swift Fallback)

struct OCRRunResult {
    let items: [[String: Any]]
    let backend: String
    let ocrMs: Double
    let fallbackReason: String?
    let workerPid: Int?
}

func resolveOcrWorkerPath() -> String? {
    if compatEnv("NULLG_DISABLE_OCR_WORKER", "AGY_DISABLE_OCR_WORKER") == "1" {
        return nil
    }
    let execDir = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()
    let path = execDir.appendingPathComponent("ocr_worker").path
    return FileManager.default.isExecutableFile(atPath: path) ? path : nil
}

final class OCRWorkerClient: @unchecked Sendable {
    private let lock = NSLock()
    private var childPid: pid_t = -1
    private var inFd: Int32 = -1
    private var outFd: Int32 = -1

    private func closeFdsLocked() {
        if inFd >= 0 { Darwin.close(inFd); inFd = -1 }
        if outFd >= 0 { Darwin.close(outFd); outFd = -1 }
    }

    private func killAndReapLocked(reqKey: String? = nil) {
        closeFdsLocked()
        guard childPid > 0 else { return }
        let pid = childPid
        _ = Darwin.kill(-pid, SIGKILL)
        requestTracker.clearPgid(reqKey, pgid: pid)
        var status: Int32 = 0
        var reaped = false
        let deadline = CFAbsoluteTimeGetCurrent() + 0.8
        while CFAbsoluteTimeGetCurrent() < deadline {
            let r = Darwin.waitpid(pid, &status, WNOHANG)
            if r == pid { reaped = true; break }
            if r < 0 {
                if errno == EINTR { continue }
                reaped = true; break
            }
            usleep(5_000)
        }
        if !reaped {
            _ = Darwin.kill(-pid, SIGKILL)
            let r = Darwin.waitpid(pid, &status, WNOHANG)
            if r == pid || (r < 0 && errno != EINTR) { reaped = true }
        }
        if reaped { childPid = -1 }
    }

    private func isAliveLocked() -> Bool {
        guard childPid > 0, inFd >= 0, outFd >= 0 else { return false }
        var si = siginfo_t()
        let rc = Darwin.waitid(P_PID, id_t(childPid), &si, WEXITED | WNOHANG | WNOWAIT)
        if rc == 0 && si.si_pid == childPid {
            killAndReapLocked()
            return false
        }
        if rc < 0 && errno != EINTR {
            killAndReapLocked()
            return false
        }
        return true
    }

    private func spawnLocked(workerPath: String) -> Bool {
        killAndReapLocked()
        guard childPid <= 0 else { return false }
        var inPipe: [Int32] = [-1, -1]
        var outPipe: [Int32] = [-1, -1]
        guard Darwin.pipe(&inPipe) == 0 else { return false }
        guard Darwin.pipe(&outPipe) == 0 else {
            Darwin.close(inPipe[0]); Darwin.close(inPipe[1])
            return false
        }
        let devNull = Darwin.open("/dev/null", O_WRONLY)

        var fileActions: posix_spawn_file_actions_t? = nil
        posix_spawn_file_actions_init(&fileActions)
        defer { posix_spawn_file_actions_destroy(&fileActions) }
        posix_spawn_file_actions_adddup2(&fileActions, inPipe[0], STDIN_FILENO)
        posix_spawn_file_actions_adddup2(&fileActions, outPipe[1], STDOUT_FILENO)
        if devNull >= 0 {
            posix_spawn_file_actions_adddup2(&fileActions, devNull, STDERR_FILENO)
        }
        posix_spawn_file_actions_addclose(&fileActions, inPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, inPipe[1])
        posix_spawn_file_actions_addclose(&fileActions, outPipe[0])
        posix_spawn_file_actions_addclose(&fileActions, outPipe[1])
        if devNull >= 0 { posix_spawn_file_actions_addclose(&fileActions, devNull) }

        var attr: posix_spawnattr_t? = nil
        posix_spawnattr_init(&attr)
        defer { posix_spawnattr_destroy(&attr) }
        posix_spawnattr_setflags(&attr, Int16(POSIX_SPAWN_SETPGROUP))
        posix_spawnattr_setpgroup(&attr, 0)

        var cArgs: [UnsafeMutablePointer<CChar>?] = [strdup(workerPath), nil]
        defer { if let p = cArgs[0] { free(p) } }

        var envPtrs: [UnsafeMutablePointer<CChar>?] = []
        for (k, v) in ProcessInfo.processInfo.environment {
            envPtrs.append(strdup("\(k)=\(v)"))
        }
        envPtrs.append(nil)
        defer { for p in envPtrs { if let p { free(p) } } }

        var pid: pid_t = 0
        let rc = posix_spawn(&pid, workerPath, &fileActions, &attr, &cArgs, &envPtrs)
        Darwin.close(inPipe[0])
        Darwin.close(outPipe[1])
        if devNull >= 0 { Darwin.close(devNull) }
        if rc != 0 || pid <= 0 {
            Darwin.close(inPipe[1])
            Darwin.close(outPipe[0])
            return false
        }
        self.childPid = pid
        self.inFd = inPipe[1]
        self.outFd = outPipe[0]
        let flags = Darwin.fcntl(inPipe[1], F_GETFL)
        guard flags >= 0, Darwin.fcntl(inPipe[1], F_SETFL, flags | O_NONBLOCK) == 0 else {
            killAndReapLocked()
            return false
        }
        return true
    }

    private func writeAll(_ fd: Int32, data: Data, deadline: CFAbsoluteTime, reqKey: String?) -> (ok: Bool, timedOut: Bool, cancelled: Bool) {
        return data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return (true, false, false) }
            var sent = 0
            let total = data.count
            while sent < total {
                if requestTracker.isCancelled(reqKey) { return (false, false, true) }
                let rem = deadline - CFAbsoluteTimeGetCurrent()
                if rem <= 0 { return (false, true, false) }
                let waitMs = Int32(max(1, min(25, Int(rem * 1000.0))))
                var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                let pr = Darwin.poll(&pfd, 1, waitMs)
                if pr == 0 { continue }
                if pr < 0 {
                    if errno == EINTR { continue }
                    return (false, false, false)
                }
                if (pfd.revents & Int16(POLLERR | POLLHUP | POLLNVAL)) != 0 {
                    return (false, false, false)
                }
                let n = Darwin.write(fd, base.advanced(by: sent), total - sent)
                if n > 0 { sent += n }
                else if n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) { continue }
                else { return (false, false, false) }
            }
            return (true, false, false)
        }
    }

    private func readJsonLine(_ fd: Int32, timeoutMs: Int, reqKey: String?) -> (line: Data?, timedOut: Bool, cancelled: Bool) {
        var buf = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)
        let maxBytes = 4 * 1024 * 1024
        let deadline = CFAbsoluteTimeGetCurrent() + Double(timeoutMs) / 1000.0
        while true {
            if requestTracker.isCancelled(reqKey) { return (nil, false, true) }
            let rem = deadline - CFAbsoluteTimeGetCurrent()
            if rem <= 0 { return (nil, true, false) }
            let waitMs = Int32(max(1, min(25, Int(rem * 1000.0))))
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let pr = Darwin.poll(&pfd, 1, waitMs)
            if pr == 0 { continue }
            if pr < 0 {
                if errno == EINTR { continue }
                return (nil, false, false)
            }
            if (pfd.revents & Int16(POLLIN)) != 0 {
                // Single-byte reads are only needed if pipelining; requests are strictly serialized under `lock`.
                let n = Darwin.read(fd, &chunk, chunk.count)
                if n == 0 { return (nil, false, false) }
                if n < 0 {
                    if errno == EINTR { continue }
                    return (nil, false, false)
                }
                if let nlIdx = chunk[0..<n].firstIndex(of: 0x0A) {
                    buf.append(contentsOf: chunk[0..<nlIdx])
                    return (buf, false, false)
                }
                buf.append(contentsOf: chunk[0..<n])
                if buf.count > maxBytes { return (nil, false, false) }
            } else if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 {
                return (nil, false, false)
            }
        }
    }

    enum Attempt {
        case ok(items: [[String: Any]], elapsedMs: Double, workerPid: Int?)
        case cancelled
        case unavailable
        case fallback(String)
    }

    func run(payload: [String: Any], timeoutMs: Int, reqKey: String?) -> Attempt {
        guard let workerPath = resolveOcrWorkerPath() else {
            return .unavailable
        }
        guard var lineData = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            return .fallback("ocr_worker_encode_req")
        }
        lineData.append(0x0A)

        if !lock.lock(before: Date(timeIntervalSinceNow: 0.4)) {
            return .fallback("ocr_worker_busy")
        }
        defer { lock.unlock() }

        let t0 = CFAbsoluteTimeGetCurrent()
        for attempt in 0..<2 {
            if requestTracker.isCancelled(reqKey) { return .cancelled }
            let reused = isAliveLocked()
            if !reused && !spawnLocked(workerPath: workerPath) {
                return .fallback("ocr_worker_spawn_failed")
            }
            let pid = childPid
            if requestTracker.registerPgid(reqKey, pgid: pid) {
                killAndReapLocked(reqKey: reqKey)
                return .cancelled
            }
            // Freshly spawned ocr_worker loads Vision Rev 2 CoreML/Espresso weights on its first frame
            // (up to ~5-6s under load); keep warm reused calls tightly bounded at timeoutMs.
            let effectiveTimeoutMs = reused ? timeoutMs : max(timeoutMs, 10_000)
            let callDeadline = CFAbsoluteTimeGetCurrent() + Double(effectiveTimeoutMs) / 1000.0
            let wr = writeAll(inFd, data: lineData, deadline: callDeadline, reqKey: reqKey)
            if wr.cancelled { killAndReapLocked(reqKey: reqKey); return .cancelled }
            if wr.timedOut { killAndReapLocked(reqKey: reqKey); return .fallback("ocr_worker_write_timeout_\(effectiveTimeoutMs)ms") }
            if !wr.ok {
                killAndReapLocked(reqKey: reqKey)
                if reused && attempt == 0 { continue }
                return .fallback("ocr_worker_write_failed")
            }
            let remReadMs = max(1, Int((callDeadline - CFAbsoluteTimeGetCurrent()) * 1000.0))
            let rd = readJsonLine(outFd, timeoutMs: remReadMs, reqKey: reqKey)
            if rd.cancelled { killAndReapLocked(reqKey: reqKey); return .cancelled }
            if rd.timedOut { killAndReapLocked(reqKey: reqKey); return .fallback("ocr_worker_timeout_\(effectiveTimeoutMs)ms") }
            requestTracker.clearPgid(reqKey, pgid: pid)
            guard let raw = rd.line, !raw.isEmpty else {
                killAndReapLocked(reqKey: reqKey)
                if reused && attempt == 0 { continue }
                return .fallback("ocr_worker_eof")
            }
            guard let obj = (try? JSONSerialization.jsonObject(with: raw, options: [])) as? [String: Any] else {
                killAndReapLocked(reqKey: reqKey)
                return .fallback("ocr_worker_invalid_json")
            }
            if (obj["ok"] as? Bool) == true, let rawItems = obj["items"] as? [Any] {
                var items: [[String: Any]] = []
                items.reserveCapacity(rawItems.count)
                var valid = true
                for el in rawItems {
                    guard let d = el as? [String: Any] else { valid = false; break }
                    items.append(d)
                }
                if valid {
                    let wp = (obj["workerPid"] as? NSNumber)?.intValue
                    return .ok(items: items, elapsedMs: roundMs((CFAbsoluteTimeGetCurrent() - t0) * 1000.0), workerPid: wp)
                }
                killAndReapLocked(reqKey: reqKey)
                return .fallback("ocr_worker_invalid_items")
            }
            let errStr = (obj["error"] as? String) ?? "ocr_worker_unknown_error"
            return .fallback(errStr)
        }
        return .fallback("ocr_worker_retry_exhausted")
    }

    func shutdown() {
        lock.lock()
        defer { lock.unlock() }
        if inFd >= 0 {
            if let quitData = "{\"cmd\":\"quit\"}\n".data(using: .utf8) {
                quitData.withUnsafeBytes { ptr in
                    if let base = ptr.baseAddress { _ = Darwin.write(inFd, base, quitData.count) }
                }
            }
            Darwin.close(inFd); inFd = -1
        }
        if childPid > 0 {
            let pid = childPid
            var status: Int32 = 0
            let deadline = CFAbsoluteTimeGetCurrent() + 0.35
            while CFAbsoluteTimeGetCurrent() < deadline {
                let r = Darwin.waitpid(pid, &status, WNOHANG)
                if r == pid || (r < 0 && errno != EINTR) {
                    closeFdsLocked()
                    childPid = -1
                    return
                }
                usleep(5_000)
            }
        }
        killAndReapLocked()
    }
}

let ocrWorker = OCRWorkerClient()

func resolveOcrPaths() -> (binaryPath: String?, scriptPath: String?) {
    let fm = FileManager.default
    let execDir = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().deletingLastPathComponent()

    let siblingBin = execDir.appendingPathComponent("ocr_helper").path
    let bin: String? = fm.isExecutableFile(atPath: siblingBin) ? siblingBin : nil

    let siblingScript = execDir.appendingPathComponent("ocr_helper.swift").path
    let repoScript = execDir.deletingLastPathComponent().appendingPathComponent("Sources/ocr_helper.swift").path
    let script: String?
    if fm.fileExists(atPath: siblingScript) {
        script = siblingScript
    } else if fm.fileExists(atPath: repoScript) {
        script = repoScript
    } else {
        script = nil
    }
    return (bin, script)
}

func parseOCROutput(_ data: Data) throws -> [[String: Any]] {
    let obj = try JSONSerialization.jsonObject(with: data, options: [])
    guard let arr = obj as? [Any] else {
        throw NSError(domain: "agy.computer-use", code: 28, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_OCR_OUTPUT: expected top-level JSON array."
        ])
    }
    var out: [[String: Any]] = []
    out.reserveCapacity(arr.count)
    for el in arr {
        guard let dict = el as? [String: Any] else {
            throw NSError(domain: "agy.computer-use", code: 28, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_OCR_OUTPUT: expected every OCR item to be a JSON object."
            ])
        }
        out.append(dict)
    }
    return out
}

func cropImageForOCR(
    sourcePath: String,
    logicalW: Double,
    logicalH: Double,
    relRegion: CGRect
) throws -> (tempPath: String, cropOriginDx: Double, cropOriginDy: Double, cropLogicalW: Double, cropLogicalH: Double) {
    let srcURL = URL(fileURLWithPath: sourcePath)
    guard let src = CGImageSourceCreateWithURL(srcURL as CFURL, nil),
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "Cannot decode image for OCR region crop at \(sourcePath)"])
    }
    let lw = max(1.0, logicalW)
    let lh = max(1.0, logicalH)
    let rawX = Double(relRegion.origin.x)
    let rawY = Double(relRegion.origin.y)
    let rawW = Double(relRegion.size.width)
    let rawH = Double(relRegion.size.height)
    if rawW <= 0 || rawH <= 0 || rawX >= lw || rawY >= lh || (rawX + rawW) <= 0 || (rawY + rawH) <= 0 {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "OCR crop region is empty or out of bounds."])
    }
    let rx = max(0.0, rawX)
    let ry = max(0.0, rawY)
    let rw = min(lw - rx, rawW - max(0.0, -rawX))
    let rh = min(lh - ry, rawH - max(0.0, -rawY))

    let scaleX = Double(cg.width) / lw
    let scaleY = Double(cg.height) / lh
    let x0 = (rx * scaleX).rounded(.down)
    let y0 = (ry * scaleY).rounded(.down)
    let x1 = ((rx + rw) * scaleX).rounded(.up)
    let y1 = ((ry + rh) * scaleY).rounded(.up)
    let pxRect = CGRect(
        x: x0,
        y: y0,
        width: max(1.0, x1 - x0),
        height: max(1.0, y1 - y0)
    ).intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))

    guard !pxRect.isEmpty, let cropped = cg.cropping(to: pxRect) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "OCR crop region is empty or out of bounds."])
    }
    try ensureScreenshotDir()
    let tmpURL = screenshotDir.appendingPathComponent("ocr-crop-\(UUID().uuidString).png")
    let data = try encodeCGImageData(cropped, format: "png")
    try data.write(to: tmpURL, options: [.atomic])
    // Return exact pixel-aligned logical dimensions so fractional DPI / non-integer crop never drifts.
    return (
        tmpURL.path,
        Double(pxRect.origin.x) / scaleX,
        Double(pxRect.origin.y) / scaleY,
        Double(pxRect.width) / scaleX,
        Double(pxRect.height) / scaleY
    )
}

final class OCRRev3CircuitBreaker: @unchecked Sendable {
    private let lock = NSLock()
    private var openUntil: CFAbsoluteTime = 0
    private var lastReason: String = ""
    private var halfOpenInFlight = false
    private var probeGen: UInt64 = 0
    private var stateEpoch: UInt64 = 0

    private func cooldownSec() -> Double {
        if let raw = compatEnv("NULLG_OCR_REV3_COOLDOWN_SEC", "AGY_OCR_REV3_COOLDOWN_SEC"),
           let v = Double(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
           v.isFinite {
            return max(0.0, v)
        }
        return 600.0
    }

    func checkBeforeRev3(forceRev3: Bool) -> (skip: Bool, reason: String?, probeToken: UInt64, observedEpoch: UInt64) {
        let cd = cooldownSec()
        let now = CFAbsoluteTimeGetCurrent()
        lock.lock()
        defer { lock.unlock() }
        if forceRev3 || cd <= 0 {
            return (false, nil, 0, stateEpoch)
        }
        if openUntil > now {
            let rem = max(1, Int((openUntil - now).rounded(.up)))
            return (true, "rev3_circuit_open(\(rem)s left; \(lastReason))", 0, stateEpoch)
        }
        if openUntil > 0 {
            if halfOpenInFlight {
                return (true, "rev3_half_open_probe_in_flight(\(lastReason))", 0, stateEpoch)
            }
            probeGen &+= 1
            if probeGen == 0 { probeGen = 1 }
            halfOpenInFlight = true
            return (false, nil, probeGen, stateEpoch)
        }
        return (false, nil, 0, stateEpoch)
    }

    func finishProbe(token: UInt64) {
        guard token != 0 else { return }
        lock.lock()
        if probeGen == token {
            halfOpenInFlight = false
        }
        lock.unlock()
    }

    func recordSuccess(expectedEpoch: UInt64, probeToken: UInt64, reqKey: String?) {
        lock.lock()
        defer { lock.unlock() }
        if requestTracker.isCancelled(reqKey) { return }
        if probeToken != 0 {
            guard probeGen == probeToken else { return }
        } else {
            guard stateEpoch == expectedEpoch else { return }
        }
        let changed = openUntil != 0 || halfOpenInFlight || !lastReason.isEmpty
        openUntil = 0
        lastReason = ""
        halfOpenInFlight = false
        probeGen &+= 1
        if changed { stateEpoch &+= 1 }
    }

    func recordTripped(reason: String, expectedEpoch: UInt64, probeToken: UInt64, reqKey: String?) {
        let cd = cooldownSec()
        guard cd > 0 else { return }
        lock.lock()
        defer { lock.unlock() }
        if requestTracker.isCancelled(reqKey) { return }
        if probeToken != 0 {
            guard probeGen == probeToken else { return }
        } else {
            guard stateEpoch == expectedEpoch else { return }
        }
        openUntil = CFAbsoluteTimeGetCurrent() + cd
        lastReason = reason
        halfOpenInFlight = false
        probeGen &+= 1
        stateEpoch &+= 1
    }
}

let ocrRev3Breaker = OCRRev3CircuitBreaker()

func parseValidatedOcrRevisionEnv() throws -> String? {
    let env = ProcessInfo.processInfo.environment
    let nullgRaw = env["NULLG_OCR_REVISION"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let agyRaw = env["AGY_OCR_REVISION"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let keyName = !nullgRaw.isEmpty ? "NULLG_OCR_REVISION" : "AGY_OCR_REVISION"
    let raw = !nullgRaw.isEmpty ? nullgRaw : agyRaw
    if !raw.isEmpty && !["2", "3", "auto"].contains(raw) {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_ENV: \(keyName)='\(raw)' is unsupported (expected '2', '3', or 'auto')."
        ])
    }
    return (raw.isEmpty || raw == "auto") ? nil : raw
}

func performOCR(
    imagePath: String,
    originX: Double,
    originY: Double,
    logicalW: Double,
    logicalH: Double,
    query: String?,
    forceRev3: Bool = false,
    level: String = "accurate",
    languages: [String]? = nil,
    reqKey: String? = nil
) throws -> OCRRunResult {
    try throwIfCancelled(reqKey)
    let paths = resolveOcrPaths()
    let hasCustomTuning = (level != "accurate") || (languages != nil && !(languages!.isEmpty))
    let langsCsv = (languages ?? []).joined(separator: ",")
    let commonArgs = [
        imagePath,
        String(originX),
        String(originY),
        String(logicalW),
        String(logicalH),
        query ?? "",
    ]
    func appendTuningArgs(_ baseWithRev: [String]) -> [String] {
        if !hasCustomTuning { return baseWithRev }
        var res = baseWithRev
        while res.count < 7 { res.append("") }
        res.append(level)
        if !langsCsv.isEmpty { res.append(langsCsv) }
        return res
    }
    func workerPayload(revision: Int?) -> [String: Any] {
        var p: [String: Any] = [
            "imagePath": imagePath,
            "originX": originX,
            "originY": originY,
            "logicalW": logicalW,
            "logicalH": logicalH,
            "query": query ?? "",
            "level": level,
        ]
        if let rev = revision { p["revision"] = rev }
        if let langs = languages, !langs.isEmpty { p["languages"] = langs }
        return p
    }
    let hasExplicitBinTimeout = compatEnv("NULLG_OCR_BIN_TIMEOUT_MS", "AGY_OCR_BIN_TIMEOUT_MS") != nil
    let binTimeoutMs: Int = {
        if let raw = compatEnv("NULLG_OCR_BIN_TIMEOUT_MS", "AGY_OCR_BIN_TIMEOUT_MS"),
           let v = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)), v >= 500 {
            return v
        }
        return 8000
    }()
    let standaloneBinTimeoutMs = hasExplicitBinTimeout ? binTimeoutMs : max(binTimeoutMs, 10_000)
    let swiftTimeoutMs: Int = {
        if let raw = compatEnv("NULLG_OCR_SWIFT_TIMEOUT_MS", "AGY_OCR_SWIFT_TIMEOUT_MS"),
           let v = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)), v >= 1000 {
            return v
        }
        return 10000
    }()

    func runRev2Only(
        workerBackend: String,
        binBackend: String,
        swiftBackend: String,
        fallbackReason: String?,
        label: String,
        contextClause: String,
        retryVerb: String,
        cancelMsg: String
    ) throws -> OCRRunResult {
        var combinedReason = fallbackReason
        switch ocrWorker.run(payload: workerPayload(revision: 2), timeoutMs: binTimeoutMs, reqKey: reqKey) {
        case .ok(let items, let elapsedMs, let wp):
            return OCRRunResult(items: items, backend: workerBackend, ocrMs: elapsedMs, fallbackReason: fallbackReason, workerPid: wp)
        case .cancelled:
            throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: cancelMsg])
        case .unavailable:
            break
        case .fallback(let wReason):
            combinedReason = [fallbackReason, wReason].compactMap { $0 }.joined(separator: "; ")
        }

        let executable: String
        let execArgs: [String]
        let timeoutMs: Int
        let backend: String
        let errPrefix: String
        if let binPath = paths.binaryPath {
            executable = binPath
            execArgs = appendTuningArgs(commonArgs + ["2"])
            timeoutMs = standaloneBinTimeoutMs
            backend = binBackend
            errPrefix = "Vision OCR \(label)"
        } else if let scriptPath = paths.scriptPath {
            executable = "/usr/bin/swift"
            execArgs = [scriptPath] + appendTuningArgs(commonArgs + ["2"])
            timeoutMs = swiftTimeoutMs
            backend = swiftBackend
            errPrefix = "Vision OCR swift \(label)"
        } else {
            throw NSError(domain: "agy.computer-use", code: 27, userInfo: [
                NSLocalizedDescriptionKey: "Vision OCR \(label) failed (missing ocr_helper binary/script) \(contextClause)."
            ])
        }
        let res = try {
            do {
                return try runProcessWithTimeout(executable: executable, arguments: execArgs, timeoutMs: timeoutMs, reqKey: reqKey)
            } catch {
                if requestTracker.isCancelled(reqKey) {
                    throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: cancelMsg])
                }
                throw NSError(domain: "agy.computer-use", code: 27, userInfo: [
                    NSLocalizedDescriptionKey: "\(errPrefix) failed (spawn_error: \(error.localizedDescription)) \(contextClause). Pass forceRev3:true to \(retryVerb) Revision 3."
                ])
            }
        }()
        if res.cancelled || requestTracker.isCancelled(reqKey) {
            throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: cancelMsg])
        }
        if !res.timedOut && res.exitCode == 0, let rev2Items = try? parseOCROutput(res.stdout) {
            return OCRRunResult(items: rev2Items, backend: backend, ocrMs: roundMs(res.elapsedMs), fallbackReason: combinedReason, workerPid: nil)
        }
        let errDetail = res.timedOut ? "timeout_\(timeoutMs)ms" : (res.exitCode != 0 ? "exit_\(res.exitCode)" : "invalid_json")
        throw NSError(domain: "agy.computer-use", code: 27, userInfo: [
            NSLocalizedDescriptionKey: "\(errPrefix) failed (\(errDetail)) \(contextClause). Pass forceRev3:true to \(retryVerb) Revision 3."
        ])
    }

    let pinnedRev = try parseValidatedOcrRevisionEnv()
    if !forceRev3, pinnedRev == "2" {
        return try runRev2Only(
            workerBackend: "worker_rev2_pinned",
            binBackend: "binary_rev2_pinned",
            swiftBackend: "swift_rev2_pinned",
            fallbackReason: "env_AGY_OCR_REVISION=2",
            label: "rev2 pinned",
            contextClause: "under AGY_OCR_REVISION=2",
            retryVerb: "try",
            cancelMsg: "CANCELLED: desktop_ocr was cancelled by client."
        )
    }

    // Circuit breaker: when macOS Vision Revision 3 is deadlocked system-wide (both binary and /usr/bin/swift timed out),
    // bypass the 4s+10s wait during cooldown and run Revision 2 (.accurate, CPU-only) immediately.
    let breaker = ocrRev3Breaker.checkBeforeRev3(forceRev3: forceRev3 || pinnedRev == "3")
    if breaker.skip {
        return try runRev2Only(
            workerBackend: "worker_rev2_cached_fallback",
            binBackend: "binary_rev2_cached_fallback",
            swiftBackend: "swift_rev2_cached_fallback",
            fallbackReason: breaker.reason,
            label: "rev2 cached fallback",
            contextClause: "while \(breaker.reason ?? "rev3 circuit open")",
            retryVerb: "retry",
            cancelMsg: "CANCELLED: desktop_ocr rev2 cached fallback was cancelled by client."
        )
    }
    defer { ocrRev3Breaker.finishProbe(token: breaker.probeToken) }

    var fallbackReason: String? = nil
    let workerRev: Int? = (pinnedRev == "3") ? 3 : nil
    switch ocrWorker.run(payload: workerPayload(revision: workerRev), timeoutMs: binTimeoutMs, reqKey: reqKey) {
    case .ok(let items, let elapsedMs, let wp):
        ocrRev3Breaker.recordSuccess(expectedEpoch: breaker.observedEpoch, probeToken: breaker.probeToken, reqKey: reqKey)
        return OCRRunResult(items: items, backend: "worker", ocrMs: elapsedMs, fallbackReason: nil, workerPid: wp)
    case .cancelled:
        throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr was cancelled by client."])
    case .unavailable:
        break
    case .fallback(let wReason):
        fallbackReason = wReason
    }

    // Prefer precompiled arm64 binary (~0.4-0.6s). On macOS 27 ad-hoc binaries can occasionally hang in Vision/Espresso XPC,
    // so enforce a hard timeout (process-group kill) and automatically fall back to Apple-signed /usr/bin/swift ocr_helper.swift.
    // Pass explicit "3" when pinned to AGY_OCR_REVISION=3 so future Vision defaults cannot silently drift.
    let primaryArgs = appendTuningArgs(pinnedRev == "3" ? (commonArgs + ["3"]) : commonArgs)
    if let binPath = paths.binaryPath {
        let res = try runProcessWithTimeout(executable: binPath, arguments: primaryArgs, timeoutMs: standaloneBinTimeoutMs, reqKey: reqKey)
        if res.cancelled {
            throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr was cancelled by client."])
        }
        if !res.timedOut && res.exitCode == 0 {
            if let items = try? parseOCROutput(res.stdout) {
                ocrRev3Breaker.recordSuccess(expectedEpoch: breaker.observedEpoch, probeToken: breaker.probeToken, reqKey: reqKey)
                return OCRRunResult(items: items, backend: "binary", ocrMs: roundMs(res.elapsedMs), fallbackReason: fallbackReason, workerPid: nil)
            }
            fallbackReason = [fallbackReason, "binary_invalid_json"].compactMap { $0 }.joined(separator: "; ")
        } else if res.timedOut {
            fallbackReason = [fallbackReason, "binary_timeout_\(standaloneBinTimeoutMs)ms"].compactMap { $0 }.joined(separator: "; ")
        } else {
            let errBrief = (String(data: res.stderr, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(120)
            let bReason = "binary_exit_\(res.exitCode)\(errBrief.isEmpty ? "" : ": \(errBrief)")"
            fallbackReason = [fallbackReason, bReason].compactMap { $0 }.joined(separator: "; ")
        }
        if paths.scriptPath == nil {
            throw NSError(domain: "agy.computer-use", code: 26, userInfo: [
                NSLocalizedDescriptionKey: "Vision OCR binary failed (\(fallbackReason ?? "unknown")) and ocr_helper.swift fallback is unavailable."
            ])
        }
    }

    guard let scriptPath = paths.scriptPath else {
        throw NSError(domain: "agy.computer-use", code: 25, userInfo: [
            NSLocalizedDescriptionKey: "Neither precompiled ocr_helper nor ocr_helper.swift was found beside executable."
        ])
    }

    let swiftRes = try runProcessWithTimeout(
        executable: "/usr/bin/swift",
        arguments: [scriptPath] + primaryArgs,
        timeoutMs: swiftTimeoutMs,
        reqKey: reqKey
    )
    if swiftRes.cancelled {
        throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr fallback was cancelled by client."])
    }
    if swiftRes.timedOut {
        if requestTracker.isCancelled(reqKey) {
            throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr fallback was cancelled by client."])
        }
        let rev3Reason = [fallbackReason, "swift_timeout_\(swiftTimeoutMs)ms"].compactMap { $0 }.joined(separator: "; ")
        ocrRev3Breaker.recordTripped(reason: rev3Reason, expectedEpoch: breaker.observedEpoch, probeToken: breaker.probeToken, reqKey: reqKey)
        var rev2ErrNote = ""
        if let binPath = paths.binaryPath {
            let rev2Args = appendTuningArgs(commonArgs + ["2"])
            do {
                let rev2Res = try runProcessWithTimeout(executable: binPath, arguments: rev2Args, timeoutMs: standaloneBinTimeoutMs, reqKey: reqKey)
                if rev2Res.cancelled || requestTracker.isCancelled(reqKey) {
                    throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr rev2 fallback was cancelled by client."])
                }
                if !rev2Res.timedOut && rev2Res.exitCode == 0, let rev2Items = try? parseOCROutput(rev2Res.stdout) {
                    return OCRRunResult(
                        items: rev2Items,
                        backend: "binary_rev2_fallback",
                        ocrMs: roundMs(rev2Res.elapsedMs),
                        fallbackReason: rev3Reason,
                        workerPid: nil
                    )
                }
                let r2Detail = rev2Res.timedOut ? "timeout_\(standaloneBinTimeoutMs)ms" : (rev2Res.exitCode != 0 ? "exit_\(rev2Res.exitCode)" : "invalid_json")
                rev2ErrNote = "; rev2 fallback failed (\(r2Detail))"
            } catch let err as NSError where err.code == 60 {
                throw err
            } catch {
                if requestTracker.isCancelled(reqKey) {
                    throw NSError(domain: "agy.computer-use", code: 60, userInfo: [NSLocalizedDescriptionKey: "CANCELLED: desktop_ocr rev2 fallback was cancelled by client."])
                }
                rev2ErrNote = "; rev2 fallback failed (spawn_error: \(error.localizedDescription))"
            }
        }
        throw NSError(domain: "agy.computer-use", code: 27, userInfo: [
            NSLocalizedDescriptionKey: "Vision OCR swift helper timed out after \(swiftTimeoutMs)ms\(fallbackReason.map { " (after \($0))" } ?? "")\(rev2ErrNote)."
        ])
    }
    if swiftRes.exitCode != 0 {
        let errStr = String(data: swiftRes.stderr, encoding: .utf8) ?? ""
        throw NSError(domain: "agy.computer-use", code: 26, userInfo: [
            NSLocalizedDescriptionKey: "Vision OCR helper failed (exit \(swiftRes.exitCode)): \(errStr.trimmingCharacters(in: .whitespacesAndNewlines))"
        ])
    }
    let items = try parseOCROutput(swiftRes.stdout)
    ocrRev3Breaker.recordSuccess(expectedEpoch: breaker.observedEpoch, probeToken: breaker.probeToken, reqKey: reqKey)
    let backend = fallbackReason == nil ? "swift" : "swift_fallback"
    return OCRRunResult(items: items, backend: backend, ocrMs: roundMs(swiftRes.elapsedMs), fallbackReason: fallbackReason, workerPid: nil)
}

func readImagePixelDimensions(url: URL) -> (width: Int, height: Int)? {
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
       let w = props[kCGImagePropertyPixelWidth] as? Int,
       let h = props[kCGImagePropertyPixelHeight] as? Int,
       w > 0, h > 0 {
        return (w, h)
    }
    guard let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
    return (cg.width, cg.height)
}
