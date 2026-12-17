import AppKit
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import UniformTypeIdentifiers

// MARK: - Screenshot + 1x Logical Point Scaling

struct CapturedImage {
    let savedPath: String
    let encodedData: Data?
    let mimeType: String
    let byteLength: Int
    let originX: Double
    let originY: Double
    let logicalWidth: Int
    let logicalHeight: Int
    let logicalWidthExact: Double
    let logicalHeightExact: Double
    let croppedApplied: Bool
    let captureBackend: String
    let captureFallbackReason: String?
    let captureMs: Double
    let encodeMs: Double
    let writeMs: Double
    let totalMs: Double
}

func jsonFiniteDouble(_ val: Any?) -> Double? {
    guard let num = val as? NSNumber else { return nil }
    if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
    let d = num.doubleValue
    return d.isFinite ? d : nil
}

func parseOptionalWindowId(_ args: [String: Any], key: String = "windowId") throws -> UInt32? {
    guard let raw = args[key] else { return nil }
    guard !(raw is NSNull),
          let d = jsonFiniteDouble(raw),
          d > 0,
          d <= Double(UInt32.max),
          d.rounded(.towardZero) == d else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_WINDOW_ID: '\(key)' must be a positive integer windowId (got non-integer, boolean, null, or out-of-range value)."
        ])
    }
    return UInt32(d)
}

func parseOptionalPid(_ args: [String: Any], key: String = "pid") throws -> Int32? {
    guard let raw = args[key] else { return nil }
    guard !(raw is NSNull),
          let d = jsonFiniteDouble(raw),
          d > 0,
          d <= Double(Int32.max),
          d.rounded(.towardZero) == d else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PID: '\(key)' must be a positive 32-bit integer PID (got non-integer, boolean, null, <= 0, or out-of-range value)."
        ])
    }
    return Int32(d)
}

func safeRoundedInt(_ v: Double) -> Int {
    guard v.isFinite else { return 0 }
    let r = v.rounded()
    if r >= Double(Int32.max) { return Int(Int32.max) }
    if r <= Double(Int32.min) { return Int(Int32.min) }
    return Int(r)
}

func parseOptionalBool(_ args: [String: Any], key: String, defaultValue: Bool = false) throws -> Bool {
    guard let raw = args[key] else { return defaultValue }
    guard !(raw is NSNull),
          let num = raw as? NSNumber,
          CFGetTypeID(num) == CFBooleanGetTypeID() else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: '\(key)' must be a JSON boolean (true or false)."
        ])
    }
    return num.boolValue
}

func parseOptionalBoundedInt(_ args: [String: Any], key: String, min minVal: Int, max maxVal: Int, defaultValue: Int) throws -> Int {
    guard let raw = args[key] else { return defaultValue }
    guard !(raw is NSNull),
          let d = jsonFiniteDouble(raw),
          d.rounded(.towardZero) == d,
          d >= Double(minVal),
          d <= Double(maxVal) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: '\(key)' must be an integer in [\(minVal), \(maxVal)] (got non-integer, boolean, null, or out-of-range value)."
        ])
    }
    return Int(d)
}

func parseOptionalAppName(_ args: [String: Any], key: String = "app") throws -> String? {
    guard let raw = args[key] else { return nil }
    guard !(raw is NSNull), let str = raw as? String else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: '\(key)' must be a non-empty string."
        ])
    }
    let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: '\(key)' must be a non-empty string."
        ])
    }
    return trimmed
}

func resolveSckHelperPath() -> String? {
    if compatEnv("NULLG_DISABLE_SCK", "AGY_DISABLE_SCK") == "1" {
        return nil
    }
    let execURL = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
    let dir = execURL.deletingLastPathComponent()
    let path = dir.appendingPathComponent("sck_helper").path
    return FileManager.default.isExecutableFile(atPath: path) ? path : nil
}

final class SCKWorkerClient: @unchecked Sendable {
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
        if reaped {
            childPid = -1
        }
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

    private func spawnLocked(helperPath: String) -> Bool {
        killAndReapLocked()
        // Never overwrite an unreaped childPid; caller falls back to screencapture and next attempt retries reaping.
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

        var cArgs: [UnsafeMutablePointer<CChar>?] = [strdup(helperPath), nil]
        defer { if let p = cArgs[0] { free(p) } }

        var envPtrs: [UnsafeMutablePointer<CChar>?] = []
        for (k, v) in ProcessInfo.processInfo.environment {
            envPtrs.append(strdup("\(k)=\(v)"))
        }
        envPtrs.append(nil)
        defer { for p in envPtrs { if let p { free(p) } } }

        var pid: pid_t = 0
        let rc = posix_spawn(&pid, helperPath, &fileActions, &attr, &cArgs, &envPtrs)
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
                if n > 0 {
                    sent += n
                } else if n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                    continue
                } else {
                    return (false, false, false)
                }
            }
            return (true, false, false)
        }
    }

    private func readJsonLine(_ fd: Int32, timeoutMs: Int, reqKey: String?) -> (line: Data?, timedOut: Bool, cancelled: Bool) {
        var buf = Data()
        var byte: UInt8 = 0
        let deadline = CFAbsoluteTimeGetCurrent() + Double(timeoutMs) / 1000.0
        while true {
            if requestTracker.isCancelled(reqKey) {
                return (nil, false, true)
            }
            let rem = deadline - CFAbsoluteTimeGetCurrent()
            if rem <= 0 {
                return (nil, true, false)
            }
            let waitMs = Int32(max(1, min(25, Int(rem * 1000.0))))
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let pr = Darwin.poll(&pfd, 1, waitMs)
            if pr == 0 { continue }
            if pr < 0 {
                if errno == EINTR { continue }
                return (nil, false, false)
            }
            if (pfd.revents & Int16(POLLIN)) != 0 {
                let n = Darwin.read(fd, &byte, 1)
                if n == 0 { return (nil, false, false) }
                if n < 0 {
                    if errno == EINTR { continue }
                    return (nil, false, false)
                }
                if byte == 0x0A {
                    return (buf, false, false)
                }
                buf.append(byte)
                if buf.count > 65536 {
                    return (nil, false, false)
                }
            } else if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 {
                return (nil, false, false)
            }
        }
    }

    enum CaptureAttempt {
        case ok([String: Any])
        case cancelled
        case fallback(String)
    }

    func capture(payload: [String: Any], timeoutMs: Int, reqKey: String?) -> CaptureAttempt {
        guard let helperPath = resolveSckHelperPath() else {
            return .fallback("sck_unavailable")
        }
        guard var lineData = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            return .fallback("sck_encode_req")
        }
        lineData.append(0x0A)

        // Wait briefly if another capture holds the warm worker (~70ms); otherwise fall back cleanly to screencapture.
        if !lock.lock(before: Date(timeIntervalSinceNow: 0.25)) {
            return .fallback("sck_busy")
        }
        defer { lock.unlock() }

        for attempt in 0..<2 {
            if requestTracker.isCancelled(reqKey) { return .cancelled }
            let reused = isAliveLocked()
            if !reused && !spawnLocked(helperPath: helperPath) {
                return .fallback("sck_spawn_failed")
            }
            let pid = childPid
            if requestTracker.registerPgid(reqKey, pgid: pid) {
                killAndReapLocked(reqKey: reqKey)
                return .cancelled
            }
            let callDeadline = CFAbsoluteTimeGetCurrent() + Double(timeoutMs) / 1000.0
            let wr = writeAll(inFd, data: lineData, deadline: callDeadline, reqKey: reqKey)
            if wr.cancelled {
                killAndReapLocked(reqKey: reqKey)
                return .cancelled
            }
            if wr.timedOut {
                killAndReapLocked(reqKey: reqKey)
                return .fallback("sck_write_timeout_\(timeoutMs)ms")
            }
            if !wr.ok {
                killAndReapLocked(reqKey: reqKey)
                if reused && attempt == 0 { continue } // worker exited cleanly on idle/maxFrames -> respawn once
                return .fallback("sck_write_failed")
            }
            let remReadMs = max(1, Int((callDeadline - CFAbsoluteTimeGetCurrent()) * 1000.0))
            let rd = readJsonLine(outFd, timeoutMs: remReadMs, reqKey: reqKey)
            if rd.cancelled {
                killAndReapLocked(reqKey: reqKey)
                return .cancelled
            }
            if rd.timedOut {
                killAndReapLocked(reqKey: reqKey)
                return .fallback("sck_timeout_\(timeoutMs)ms")
            }
            requestTracker.clearPgid(reqKey, pgid: pid)
            guard let raw = rd.line, !raw.isEmpty else {
                killAndReapLocked(reqKey: reqKey)
                if reused && attempt == 0 { continue }
                return .fallback("sck_eof")
            }
            guard let obj = (try? JSONSerialization.jsonObject(with: raw, options: [])) as? [String: Any] else {
                killAndReapLocked(reqKey: reqKey)
                return .fallback("sck_invalid_json")
            }
            if (obj["ok"] as? Bool) == true {
                return .ok(obj)
            }
            let errStr = (obj["error"] as? String) ?? "sck_unknown_error"
            return .fallback(errStr)
        }
        return .fallback("sck_retry_exhausted")
    }

    func shutdown() {
        lock.lock()
        killAndReapLocked()
        lock.unlock()
    }
}

let sckWorker = SCKWorkerClient()

func resizeCGImage(_ src: CGImage, width: Int, height: Int) -> CGImage {
    if src.width == width && src.height == height {
        return src
    }
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: max(1, width),
        height: max(1, height),
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return src
    }
    ctx.interpolationQuality = .high
    ctx.draw(src, in: CGRect(x: 0, y: 0, width: width, height: height))
    return ctx.makeImage() ?? src
}

func encodeCGImageData(_ img: CGImage, format: String) throws -> Data {
    let utType: CFString = format == "png" ? UTType.png.identifier as CFString : UTType.jpeg.identifier as CFString
    let outData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(outData, utType, 1, nil) else {
        throw NSError(domain: "agy.computer-use", code: 10, userInfo: [NSLocalizedDescriptionKey: "Failed to create in-memory image destination for format \(format)"])
    }
    var props: [CFString: Any] = [:]
    if format != "png" {
        props[kCGImageDestinationLossyCompressionQuality] = 0.84
    }
    CGImageDestinationAddImage(dest, img, props as CFDictionary)
    if !CGImageDestinationFinalize(dest) {
        throw NSError(domain: "agy.computer-use", code: 11, userInfo: [NSLocalizedDescriptionKey: "Failed to encode screenshot image for format \(format)"])
    }
    return outData as Data
}

func captureScreenOrWindow(
    windowId: UInt32?,
    region: CGRect?,
    outputPath: String?,
    format: String,
    resampleToLogical: Bool = true,
    includeEncodedData: Bool = false,
    cropRegion: CGRect? = nil,
    reqKey: String? = nil
) throws -> CapturedImage {
    let tTotal0 = CFAbsoluteTimeGetCurrent()
    try throwIfCancelled(reqKey)
    try ensureScreenshotDir()

    let normalizedFmt = format == "png" ? "png" : "jpeg"
    let ext = normalizedFmt == "png" ? "png" : "jpg"
    let mimeType = normalizedFmt == "png" ? "image/png" : "image/jpeg"

    let finalURL: URL
    if let custom = outputPath, !custom.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        finalURL = URL(fileURLWithPath: (custom as NSString).expandingTildeInPath)
        try FileManager.default.createDirectory(at: finalURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    } else {
        let fmt = ISO8601DateFormatter()
        let stamp = fmt.string(from: Date()).replacingOccurrences(of: ":", with: "-")
        finalURL = screenshotDir.appendingPathComponent("desktop-\(stamp)-\(UUID().uuidString.prefix(6)).\(ext)")
    }

    // Validate windowId existence up front (fast CGWindowList lookup) so missing windows fail immediately.
    var verifiedWinBounds: CGRect? = nil
    if let wid = windowId {
        guard let winBounds = findWindowBounds(windowId: wid) else {
            throw NSError(domain: "agy.computer-use", code: 20, userInfo: [NSLocalizedDescriptionKey: "Window id=\(wid) not found. Call desktop_list_windows first."])
        }
        verifiedWinBounds = winBounds
    }

    // Fast path: warm auto-recycling ScreenCaptureKit worker (~65-70ms warm, hardware scaling, optional in-memory crop).
    var sckFallbackReason: String? = nil
    if resolveSckHelperPath() != nil {
        var reqObj: [String: Any] = [
            "outPath": finalURL.path,
            "format": normalizedFmt,
            "resampleToLogical": resampleToLogical,
        ]
        if let wid = windowId { reqObj["windowId"] = wid }
        if let reg = region {
            reqObj["region"] = ["x": reg.origin.x, "y": reg.origin.y, "width": reg.size.width, "height": reg.size.height]
        }
        if let crop = cropRegion {
            reqObj["crop"] = ["x": crop.origin.x, "y": crop.origin.y, "width": crop.size.width, "height": crop.size.height]
        }
        let sckTimeoutMs = envInt("AGY_SCK_TIMEOUT_MS", defaultValue: 2500, min: 300)
        switch sckWorker.capture(payload: reqObj, timeoutMs: sckTimeoutMs, reqKey: reqKey) {
        case .cancelled:
            throw NSError(domain: "agy.computer-use", code: 60, userInfo: [
                NSLocalizedDescriptionKey: "CANCELLED: ScreenCaptureKit capture was cancelled by client."
            ])
        case .ok(let obj):
            if let errCrop = obj["error"] as? String {
                sckFallbackReason = errCrop
            } else {
                let ox = (obj["originX"] as? NSNumber)?.doubleValue ?? 0.0
                let oy = (obj["originY"] as? NSNumber)?.doubleValue ?? 0.0
                let lwD = (obj["logicalWidth"] as? NSNumber)?.doubleValue ?? 1.0
                let lhD = (obj["logicalHeight"] as? NSNumber)?.doubleValue ?? 1.0
                let capMs = (obj["captureMs"] as? NSNumber)?.doubleValue ?? 0.0
                let encMs = (obj["encodeMs"] as? NSNumber)?.doubleValue ?? 0.0
                let wrMs = (obj["writeMs"] as? NSNumber)?.doubleValue ?? 0.0
                let croppedApplied = (obj["cropped"] as? Bool) ?? false
                var byteLen = (obj["byteLength"] as? NSNumber)?.intValue ?? 0
                var inlineData: Data? = nil
                if includeEncodedData {
                    let loaded = try Data(contentsOf: finalURL)
                    inlineData = loaded
                    byteLen = loaded.count
                }
                if outputPath == nil || outputPath!.isEmpty {
                    pruneScreenshots(maxKeep: 3)
                }
                let totalMs = (CFAbsoluteTimeGetCurrent() - tTotal0) * 1000.0
                return CapturedImage(
                    savedPath: finalURL.path,
                    encodedData: inlineData,
                    mimeType: mimeType,
                    byteLength: byteLen,
                    originX: ox,
                    originY: oy,
                    logicalWidth: max(1, Int(lwD.rounded())),
                    logicalHeight: max(1, Int(lhD.rounded())),
                    logicalWidthExact: lwD > 0 ? lwD : 1.0,
                    logicalHeightExact: lhD > 0 ? lhD : 1.0,
                    croppedApplied: croppedApplied,
                    captureBackend: "sck",
                    captureFallbackReason: nil,
                    captureMs: roundMs(capMs),
                    encodeMs: roundMs(encMs),
                    writeMs: roundMs(wrMs),
                    totalMs: roundMs(totalMs)
                )
            }
        case .fallback(let reason):
            if reason == "crop_out_of_bounds" || reason == "crop_empty" || reason == "invalid_crop" {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "OCR crop region is empty, invalid, or out of bounds."
                ])
            }
            if reason == "invalid_region" {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_REGION: screenshot region must have finite width > 0 and height > 0."
                ])
            }
            if reason == "invalid_window_id" {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_WINDOW_ID: windowId must be a positive integer."
                ])
            }
            sckFallbackReason = reason
        }
    }

    let tempRawURL = screenshotDir.appendingPathComponent("raw-\(UUID().uuidString).png")
    defer { try? FileManager.default.removeItem(at: tempRawURL) }

    var originX = 0.0
    var originY = 0.0
    var targetW = 0
    var targetH = 0

    var args = ["-x"] // silent (no shutter sound)
    if let wid = windowId, let winBounds = verifiedWinBounds {
        originX = Double(winBounds.origin.x)
        originY = Double(winBounds.origin.y)
        targetW = max(1, Int(winBounds.width.rounded()))
        targetH = max(1, Int(winBounds.height.rounded()))
        // -o omits window drop shadow so image top-left matches kCGWindowBounds exactly
        args.append(contentsOf: ["-o", "-l", String(wid)])
    } else if let reg = region {
        let rx0 = Double(reg.origin.x).rounded(.down)
        let ry0 = Double(reg.origin.y).rounded(.down)
        let sumX = Double(reg.origin.x) + Double(reg.width)
        let sumY = Double(reg.origin.y) + Double(reg.height)
        guard sumX.isFinite, sumY.isFinite else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REGION: screenshot region endpoints overflow finite coordinates."
            ])
        }
        let rx1 = sumX.rounded(.up)
        let ry1 = sumY.rounded(.up)
        let spanX = rx1 - rx0
        let spanY = ry1 - ry0
        guard let ix0 = Int(exactly: rx0),
              let iy0 = Int(exactly: ry0),
              let iw = Int(exactly: spanX),
              let ih = Int(exactly: spanY),
              iw > 0, ih > 0 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REGION: screenshot region coordinates/dimensions exceed supported integer bounds."
            ])
        }
        originX = rx0
        originY = ry0
        targetW = iw
        targetH = ih
        let rectSpec = "\(ix0),\(iy0),\(iw),\(ih)"
        args.append(contentsOf: ["-R", rectSpec])
    } else {
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        originX = Double(mainBounds.origin.x)
        originY = Double(mainBounds.origin.y)
        targetW = max(1, Int(mainBounds.width.rounded()))
        targetH = max(1, Int(mainBounds.height.rounded()))
        args.append(contentsOf: ["-m"]) // main display
    }

    args.append(tempRawURL.path)

    let capTimeoutMs = envInt("AGY_SCREENCAPTURE_TIMEOUT_MS", defaultValue: 5000, min: 500)
    let runRes = try runProcessWithTimeout(
        executable: "/usr/sbin/screencapture",
        arguments: args,
        timeoutMs: capTimeoutMs,
        captureStdout: false,
        reqKey: reqKey
    )

    if runRes.cancelled {
        throw NSError(domain: "agy.computer-use", code: 60, userInfo: [
            NSLocalizedDescriptionKey: "CANCELLED: screencapture was cancelled by client."
        ])
    }

    if runRes.timedOut {
        throw NSError(domain: "agy.computer-use", code: 23, userInfo: [
            NSLocalizedDescriptionKey: "screencapture timed out after \(capTimeoutMs)ms and was terminated. Retry or switch to cua-driver get_window_state."
        ])
    }

    if runRes.exitCode != 0 || !FileManager.default.fileExists(atPath: tempRawURL.path) {
        let errText = String(data: runRes.stderr, encoding: .utf8) ?? ""
        let hasPerm = CGPreflightScreenCaptureAccess()
        let hint = hasPerm
            ? ""
            : " Screen Recording permission is missing: grant Screen Recording to Antigravity in macOS System Settings -> Privacy & Security -> Screen & System Audio Recording."
        throw NSError(domain: "agy.computer-use", code: 21, userInfo: [NSLocalizedDescriptionKey: "screencapture failed (exit \(runRes.exitCode)): \(errText.trimmingCharacters(in: .whitespacesAndNewlines)).\(hint)"])
    }

    var outData: Data? = nil
    var byteLength = 0
    var encodeMs = 0.0
    var writeMs = 0.0

    // Fast path: screencapture already produced a native-resolution PNG; avoid redundant decode + PNG re-encode (used by desktop_ocr).
    if !resampleToLogical && normalizedFmt == "png" {
        let tw0 = CFAbsoluteTimeGetCurrent()
        if FileManager.default.fileExists(atPath: finalURL.path) {
            try FileManager.default.removeItem(at: finalURL)
        }
        try FileManager.default.moveItem(at: tempRawURL, to: finalURL)
        if includeEncodedData {
            let loaded = try Data(contentsOf: finalURL)
            outData = loaded
            byteLength = loaded.count
        } else {
            let attrs = try? FileManager.default.attributesOfItem(atPath: finalURL.path)
            byteLength = (attrs?[.size] as? NSNumber)?.intValue ?? 0
        }
        writeMs = (CFAbsoluteTimeGetCurrent() - tw0) * 1000.0
    } else {
        let te0 = CFAbsoluteTimeGetCurrent()
        guard let srcSource = CGImageSourceCreateWithURL(tempRawURL as CFURL, nil),
              let rawCG = CGImageSourceCreateImageAtIndex(srcSource, 0, nil) else {
            throw NSError(domain: "agy.computer-use", code: 22, userInfo: [NSLocalizedDescriptionKey: "Unable to decode captured screenshot image."])
        }
        let outCG = resampleToLogical ? resizeCGImage(rawCG, width: targetW, height: targetH) : rawCG
        let encoded = try encodeCGImageData(outCG, format: normalizedFmt)
        encodeMs = (CFAbsoluteTimeGetCurrent() - te0) * 1000.0

        let tw0 = CFAbsoluteTimeGetCurrent()
        try encoded.write(to: finalURL, options: [.atomic])
        writeMs = (CFAbsoluteTimeGetCurrent() - tw0) * 1000.0
        byteLength = encoded.count
        if includeEncodedData {
            outData = encoded
        }
    }

    if outputPath == nil || outputPath!.isEmpty {
        pruneScreenshots(maxKeep: 3)
    }

    let totalMs = (CFAbsoluteTimeGetCurrent() - tTotal0) * 1000.0
    return CapturedImage(
        savedPath: finalURL.path,
        encodedData: outData,
        mimeType: mimeType,
        byteLength: byteLength,
        originX: originX,
        originY: originY,
        logicalWidth: targetW,
        logicalHeight: targetH,
        logicalWidthExact: Double(targetW),
        logicalHeightExact: Double(targetH),
        croppedApplied: false,
        captureBackend: sckFallbackReason == nil ? "screencapture" : "screencapture_fallback",
        captureFallbackReason: sckFallbackReason,
        captureMs: roundMs(runRes.elapsedMs),
        encodeMs: roundMs(encodeMs),
        writeMs: roundMs(writeMs),
        totalMs: roundMs(totalMs)
    )
}
