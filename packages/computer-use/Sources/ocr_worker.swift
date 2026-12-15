import CoreML
import Darwin
import Foundation
import ImageIO
import Vision

// Short-lived, auto-recycling Apple Vision offline OCR NDJSON worker.
// Reads one JSON request per line from stdin, writes one JSON response per line to stdout.
// Exits cleanly on stdin EOF, idle timeout (AGY_OCR_IDLE_SEC, default 60s), or max runs
// (AGY_OCR_MAX_RUNS, default 200) so Vision model memory never accumulates across long sessions.
// Forces CPU-only compute stages to avoid macOS 27 ANECompilerService.xpc stalls.

func envInt(_ key: String, defaultValue: Int, min minVal: Int) -> Int {
    let env = ProcessInfo.processInfo.environment
    let primary: String? = key.hasPrefix("AGY_") ? env["NULLG_" + key.dropFirst(4)] : nil
    let raw = (primary?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? primary : env[key]
    if let raw = raw,
       let v = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
       v >= minVal {
        return v
    }
    return defaultValue
}

func roundMs(_ ms: Double) -> Double {
    return (ms * 10.0).rounded() / 10.0
}

func jsonFiniteDouble(_ val: Any?) -> Double? {
    guard let num = val as? NSNumber else { return nil }
    if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
    let d = num.doubleValue
    return d.isFinite ? d : nil
}

func writeResponse(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
    var out = data
    out.append(0x0A)
    FileHandle.standardOutput.write(out)
}

func readLineWithTimeout(fd: Int32, timeoutMs: Int) -> String? {
    var buf = Data()
    var byte: UInt8 = 0
    let deadline = CFAbsoluteTimeGetCurrent() + Double(timeoutMs) / 1000.0
    while true {
        if CFAbsoluteTimeGetCurrent() >= deadline { return nil }
        let remMs = Int32(max(1, min(1000, Int((deadline - CFAbsoluteTimeGetCurrent()) * 1000.0))))
        var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let pr = Darwin.poll(&pfd, 1, remMs)
        if pr == 0 { continue }
        if pr < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if (pfd.revents & Int16(POLLIN)) != 0 {
            let n = Darwin.read(fd, &byte, 1)
            if n == 0 { return nil } // EOF
            if n < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if byte == 0x0A {
                return String(data: buf, encoding: .utf8)
            }
            buf.append(byte)
            if buf.count > 65536 { return nil }
        } else if (pfd.revents & Int16(POLLHUP | POLLERR | POLLNVAL)) != 0 {
            return nil
        }
    }
}

let cachedCpuDevices: [MLComputeDevice] = MLComputeDevice.allComputeDevices.filter {
    if case .cpu = $0 { return true }
    return false
}
var supportedLangsCache: [Int: Set<String>] = [:]

func handleOcrRequest(_ reqObj: [String: Any]) -> [String: Any] {
    let t0 = CFAbsoluteTimeGetCurrent()
    guard let imagePath = reqObj["imagePath"] as? String, !imagePath.isEmpty else {
        return ["ok": false, "error": "missing_image_path"]
    }
    guard let originX = jsonFiniteDouble(reqObj["originX"]),
          let originY = jsonFiniteDouble(reqObj["originY"]),
          let logicalW = jsonFiniteDouble(reqObj["logicalW"]),
          let logicalH = jsonFiniteDouble(reqObj["logicalH"]),
          logicalW > 0, logicalH > 0 else {
        return ["ok": false, "error": "invalid_dimensions"]
    }
    let qLower = ((reqObj["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    var requestedRev: Int? = nil
    if let rawRev = reqObj["revision"], !(rawRev is NSNull) {
        let parsed: Int?
        if let n = jsonFiniteDouble(rawRev), n.rounded(.towardZero) == n {
            parsed = Int(n)
        } else if let s = rawRev as? String, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parsed = Int(s.trimmingCharacters(in: .whitespacesAndNewlines))
        } else {
            parsed = nil
        }
        guard let r = parsed, VNRecognizeTextRequest.supportedRevisions.contains(r) else {
            return ["ok": false, "error": "unsupported_revision"]
        }
        requestedRev = r
    }

    let levelStr = ((reqObj["level"] as? String) ?? "accurate").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard levelStr == "accurate" || levelStr == "fast" else {
        return ["ok": false, "error": "invalid_level"]
    }

    let preferredLangs: [String]
    if let rawLangs = reqObj["languages"] as? [String], !rawLangs.isEmpty {
        let cleaned = rawLangs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        preferredLangs = cleaned.isEmpty ? ["zh-Hans", "zh-Hant", "en-US", "ja-JP"] : cleaned
    } else {
        preferredLangs = ["zh-Hans", "zh-Hant", "en-US", "ja-JP"]
    }

    let maxDimension: Int
    if let rawMaxDim = reqObj["maxDimension"], !(rawMaxDim is NSNull),
       let n = jsonFiniteDouble(rawMaxDim), n >= 0 {
        maxDimension = Int(n.rounded())
    } else {
        maxDimension = 1600
    }

    let imgURL = URL(fileURLWithPath: imagePath)
    guard let src = CGImageSourceCreateWithURL(imgURL as CFURL, nil) else {
        return ["ok": false, "error": "cannot_decode_image"]
    }
    var downscaled = false
    let cg: CGImage
    if maxDimension > 0,
       let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
       let pxW = props[kCGImagePropertyPixelWidth] as? Int,
       let pxH = props[kCGImagePropertyPixelHeight] as? Int,
       max(pxW, pxH) > maxDimension,
       let thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, [
           kCGImageSourceCreateThumbnailFromImageAlways: true,
           kCGImageSourceThumbnailMaxPixelSize: maxDimension,
           kCGImageSourceCreateThumbnailWithTransform: true,
       ] as CFDictionary) {
        cg = thumb
        downscaled = true
    } else if let full = CGImageSourceCreateImageAtIndex(src, 0, nil) {
        cg = full
    } else {
        return ["ok": false, "error": "cannot_decode_image"]
    }

    let req = VNRecognizeTextRequest()
    if let rev = requestedRev {
        req.revision = rev
    }
    // Vision Revision 2 `.fast` drops CJK and SIGTRAPs in EspressoModelWrapper under CPU-only
    // compute staging on macOS 27.2 (Build 26B123). Use `.accurate` with language correction disabled instead.
    let useNativeFast = (levelStr == "fast" && req.revision >= 3)
    req.recognitionLevel = useNativeFast ? .fast : .accurate
    req.usesLanguageCorrection = (levelStr == "accurate")
    let effectiveLevel = (levelStr == "fast" && !useNativeFast) ? "accurate_no_lm" : levelStr

    let cacheKey = req.revision * 10 + (useNativeFast ? 1 : 0)
    let supportedSet: Set<String>?
    if let cached = supportedLangsCache[cacheKey] {
        supportedSet = cached
    } else if let list = try? req.supportedRecognitionLanguages() {
        let s = Set(list)
        supportedLangsCache[cacheKey] = s
        supportedSet = s
    } else {
        supportedSet = nil
    }
    if let s = supportedSet {
        let filtered = preferredLangs.filter { s.contains($0) }
        req.recognitionLanguages = filtered.isEmpty ? ["en-US"] : filtered
    } else {
        req.recognitionLanguages = preferredLangs
    }

    if let cpuDev = cachedCpuDevices.first,
       let stages = try? req.supportedComputeStageDevices.keys {
        for stage in stages {
            req.setComputeDevice(cpuDev, for: stage)
        }
    }

    do {
        let handler = VNImageRequestHandler(cgImage: cg, options: [:])
        try handler.perform([req])
    } catch {
        return ["ok": false, "error": "vision_error: \(error.localizedDescription)"]
    }

    var items: [[String: Any]] = []
    for obs in req.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let text = top.string
        if !qLower.isEmpty && !text.lowercased().contains(qLower) {
            continue
        }
        let box = obs.boundingBox
        let x = originX + Double(box.minX) * logicalW
        let y = originY + Double(1.0 - box.maxY) * logicalH
        let w = Double(box.width) * logicalW
        let h = Double(box.height) * logicalH
        let cx = x + w / 2.0
        let cy = y + h / 2.0

        items.append([
            "text": text,
            "confidence": (Double(top.confidence) * 100).rounded() / 100,
            "centerX": Int(cx.rounded()),
            "centerY": Int(cy.rounded()),
            "bounds": [
                "x": Int(x.rounded()),
                "y": Int(y.rounded()),
                "width": Int(w.rounded()),
                "height": Int(h.rounded()),
            ],
        ])
    }

    // Bucket by 12px rows so the comparator satisfies strict weak ordering (transitive, no cycles).
    items.sort { a, b in
        let ay = a["centerY"] as? Int ?? 0
        let by = b["centerY"] as? Int ?? 0
        let aRow = ay / 12
        let bRow = by / 12
        if aRow != bRow { return aRow < bRow }
        let ax = a["centerX"] as? Int ?? 0
        let bx = b["centerX"] as? Int ?? 0
        if ax != bx { return ax < bx }
        return ay < by
    }

    return [
        "ok": true,
        "items": items,
        "ocrMs": roundMs((CFAbsoluteTimeGetCurrent() - t0) * 1000.0),
        "revision": req.revision,
        "level": levelStr,
        "effectiveLevel": effectiveLevel,
        "downscaled": downscaled,
        "languages": req.recognitionLanguages,
        "workerPid": Int(getpid()),
    ]
}

_ = Darwin.signal(SIGPIPE, SIG_IGN)
let idleSec = envInt("AGY_OCR_IDLE_SEC", defaultValue: 60, min: 5)
let maxRuns = envInt("AGY_OCR_MAX_RUNS", defaultValue: 200, min: 1)
var handled = 0

while handled < maxRuns {
    guard let line = readLineWithTimeout(fd: STDIN_FILENO, timeoutMs: idleSec * 1000) else {
        break
    }
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let reqObj = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else {
        writeResponse(["ok": false, "error": "invalid_json"])
        continue
    }
    if (reqObj["cmd"] as? String) == "quit" {
        writeResponse(["ok": true, "bye": true])
        break
    }
    let resp = autoreleasepool { handleOcrRequest(reqObj) }
    writeResponse(resp)
    handled += 1
}
