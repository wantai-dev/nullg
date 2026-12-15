import AppKit
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// Short-lived, auto-recycling ScreenCaptureKit NDJSON worker.
// Reads one JSON request per line from stdin, writes one JSON result per line to stdout.
// Exits cleanly on stdin EOF, idle timeout (AGY_SCK_IDLE_SEC, default 60s), or max frame count
// (AGY_SCK_MAX_FRAMES, default 200) so ReplayKit memory never accumulates across long sessions.

_ = CGMainDisplayID()
_ = NSApplication.shared

func envInt(_ key: String, defaultValue: Int, min minVal: Int) -> Int {
    let env = ProcessInfo.processInfo.environment
    let primary: String? = key.hasPrefix("AGY_") ? env["NULLG_" + key.dropFirst(4)] : nil
    let raw = (primary?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false) ? primary : env[key]
    if let raw = raw, let v = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)), v >= minVal {
        return v
    }
    return defaultValue
}

func roundMs(_ ms: Double) -> Double {
    return (ms * 10.0).rounded() / 10.0
}

func writeResponse(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
    var out = data
    out.append(0x0A)
    FileHandle.standardOutput.write(out)
}

func currentCGWindowBounds(_ wid: UInt32) -> CGRect? {
    guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(wid)) as? [[String: Any]],
          let first = list.first,
          let bd = first[kCGWindowBounds as String] as? NSDictionary else {
        return nil
    }
    var r = CGRect.zero
    return CGRectMakeWithDictionaryRepresentation(bd, &r) ? r : nil
}

@available(macOS 14.0, *)
final class SCKSessionCache {
    private var content: SCShareableContent?
    private var fetchedAt: CFAbsoluteTime = 0
    private var windowsById: [UInt32: SCWindow] = [:]
    private let cacheTTL: Double = 5.0

    func getContent(forceRefresh: Bool = false) async throws -> SCShareableContent {
        let now = CFAbsoluteTimeGetCurrent()
        if !forceRefresh, let c = content, (now - fetchedAt) < cacheTTL {
            return c
        }
        let fresh = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        var map: [UInt32: SCWindow] = [:]
        map.reserveCapacity(fresh.windows.count)
        for w in fresh.windows {
            map[w.windowID] = w
        }
        content = fresh
        windowsById = map
        fetchedAt = CFAbsoluteTimeGetCurrent()
        return fresh
    }

    func resolveWindow(_ wid: UInt32) async throws -> SCWindow? {
        guard let cgRect = currentCGWindowBounds(wid) else {
            return nil
        }
        let now = CFAbsoluteTimeGetCurrent()
        if let cached = windowsById[wid], (now - fetchedAt) < cacheTTL {
            let f = cached.frame
            if abs(f.origin.x - cgRect.origin.x) <= 2,
               abs(f.origin.y - cgRect.origin.y) <= 2,
               abs(f.width - cgRect.width) <= 2,
               abs(f.height - cgRect.height) <= 2 {
                return cached
            }
        }
        _ = try await getContent(forceRefresh: true)
        return windowsById[wid]
    }
}

func encodeImage(_ cg: CGImage, format: String) -> Data? {
    let outData = NSMutableData()
    let uti = (format == "png" ? UTType.png.identifier : UTType.jpeg.identifier) as CFString
    guard let dest = CGImageDestinationCreateWithData(outData, uti, 1, nil) else { return nil }
    let opts: CFDictionary? = format == "png" ? nil : ([kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
    CGImageDestinationAddImage(dest, cg, opts)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return outData as Data
}

func jsonFiniteDouble(_ val: Any?) -> Double? {
    guard let num = val as? NSNumber else { return nil }
    if CFGetTypeID(num) == CFBooleanGetTypeID() { return nil }
    let d = num.doubleValue
    return d.isFinite ? d : nil
}

func parseOptionalWindowId(_ val: Any?) -> (valid: Bool, wid: UInt32?) {
    guard let raw = val else { return (true, nil) }
    guard !(raw is NSNull), let d = jsonFiniteDouble(raw), d > 0, d <= Double(UInt32.max), d.rounded(.towardZero) == d else {
        return (false, nil)
    }
    return (true, UInt32(d))
}

func parseOptionalRect(_ val: Any?) -> (valid: Bool, rect: CGRect?) {
    guard let raw = val else { return (true, nil) }
    guard !(raw is NSNull),
          let d = raw as? [String: Any],
          let x = jsonFiniteDouble(d["x"]),
          let y = jsonFiniteDouble(d["y"]),
          let w = jsonFiniteDouble(d["width"]),
          let h = jsonFiniteDouble(d["height"]),
          w > 0, h > 0,
          (x + w).isFinite, (y + h).isFinite else {
        return (false, nil)
    }
    return (true, CGRect(x: x, y: y, width: w, height: h))
}

@available(macOS 14.0, *)
func handleRequest(_ req: [String: Any], cache: SCKSessionCache) async -> [String: Any] {
    guard let outPath = req["outPath"] as? String, !outPath.isEmpty else {
        return ["ok": false, "error": "missing_outPath"]
    }
    let format = ((req["format"] as? String) ?? "jpeg").lowercased() == "png" ? "png" : "jpeg"
    let resample: Bool
    if let rawResample = req["resampleToLogical"] {
        guard !(rawResample is NSNull),
              let num = rawResample as? NSNumber,
              CFGetTypeID(num) == CFBooleanGetTypeID() else {
            return ["ok": false, "error": "invalid_resample"]
        }
        resample = num.boolValue
    } else {
        resample = true
    }
    let parsedWid = parseOptionalWindowId(req["windowId"])
    guard parsedWid.valid else {
        return ["ok": false, "error": "invalid_window_id"]
    }
    // Validate region & crop strictly UP FRONT (before any ScreenCaptureKit call), even when windowId is set,
    // so null/malformed region or crop never triggers a capture or writes a screenshot.
    let parsedRegion = parseOptionalRect(req["region"])
    guard parsedRegion.valid else {
        return ["ok": false, "error": "invalid_region"]
    }
    let parsedCrop = parseOptionalRect(req["crop"])
    guard parsedCrop.valid else {
        return ["ok": false, "error": "invalid_crop"]
    }
    let wid = parsedWid.wid

    do {
        let tCap0 = CFAbsoluteTimeGetCurrent()
        let filter: SCContentFilter
        let cfg = SCStreamConfiguration()
        cfg.showsCursor = false
        cfg.scalesToFit = true

        var originX = 0.0
        var originY = 0.0
        var logicalW = 1
        var logicalH = 1
        var scale = 1.0

        if let wid = wid {
            guard let scWin = try await cache.resolveWindow(wid) else {
                return ["ok": false, "error": "window_not_found"]
            }
            filter = SCContentFilter(desktopIndependentWindow: scWin)
            cfg.ignoreShadowsSingleWindow = true
            originX = Double(scWin.frame.origin.x)
            originY = Double(scWin.frame.origin.y)
            logicalW = max(1, Int(scWin.frame.width.rounded()))
            logicalH = max(1, Int(scWin.frame.height.rounded()))
            scale = resample ? 1.0 : max(1.0, Double(filter.pointPixelScale))
            cfg.width = max(1, Int((scWin.frame.width * scale).rounded()))
            cfg.height = max(1, Int((scWin.frame.height * scale).rounded()))
        } else if let wantRect = parsedRegion.rect {
            let rx = Double(wantRect.origin.x)
            let ry = Double(wantRect.origin.y)
            let rw = Double(wantRect.size.width)
            let rh = Double(wantRect.size.height)
            let content = try await cache.getContent()
            guard let scDisp = content.displays.first(where: { $0.frame.contains(wantRect) }) else {
                return ["ok": false, "error": "multi_display_or_oob_region"]
            }
            filter = SCContentFilter(display: scDisp, excludingWindows: [])
            let localRect = CGRect(
                x: rx - Double(scDisp.frame.origin.x),
                y: ry - Double(scDisp.frame.origin.y),
                width: rw,
                height: rh
            )
            cfg.sourceRect = localRect
            originX = rx
            originY = ry
            logicalW = max(1, Int(rw.rounded()))
            logicalH = max(1, Int(rh.rounded()))
            scale = resample ? 1.0 : max(1.0, Double(filter.pointPixelScale))
            cfg.width = max(1, Int((rw * scale).rounded()))
            cfg.height = max(1, Int((rh * scale).rounded()))
        } else {
            let content = try await cache.getContent()
            let mainId = CGMainDisplayID()
            guard let scDisp = content.displays.first(where: { $0.displayID == mainId }) ?? content.displays.first else {
                return ["ok": false, "error": "display_not_found"]
            }
            filter = SCContentFilter(display: scDisp, excludingWindows: [])
            originX = Double(scDisp.frame.origin.x)
            originY = Double(scDisp.frame.origin.y)
            logicalW = max(1, Int(scDisp.frame.width.rounded()))
            logicalH = max(1, Int(scDisp.frame.height.rounded()))
            scale = resample ? 1.0 : max(1.0, Double(filter.pointPixelScale))
            cfg.width = max(1, Int((scDisp.frame.width * scale).rounded()))
            cfg.height = max(1, Int((scDisp.frame.height * scale).rounded()))
        }

        var cg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
        let capMs = (CFAbsoluteTimeGetCurrent() - tCap0) * 1000.0

        var croppedApplied = false
        var outOriginX = originX
        var outOriginY = originY
        var outLogicalW = Double(logicalW)
        var outLogicalH = Double(logicalH)

        if let cropRect = parsedCrop.rect {
            let cx = Double(cropRect.origin.x)
            let cy = Double(cropRect.origin.y)
            let cw = Double(cropRect.size.width)
            let ch = Double(cropRect.size.height)
            let lw = max(1.0, Double(logicalW))
            let lh = max(1.0, Double(logicalH))
            if cx >= lw || cy >= lh || (cx + cw) <= 0 || (cy + ch) <= 0 {
                return ["ok": false, "error": "crop_out_of_bounds"]
            }
            let rx = max(0.0, cx)
            let ry = max(0.0, cy)
            let rw = min(lw - rx, cw - max(0.0, -cx))
            let rh = min(lh - ry, ch - max(0.0, -cy))
            let sx = Double(cg.width) / lw
            let sy = Double(cg.height) / lh
            let x0 = (rx * sx).rounded(.down)
            let y0 = (ry * sy).rounded(.down)
            let x1 = ((rx + rw) * sx).rounded(.up)
            let y1 = ((ry + rh) * sy).rounded(.up)
            let pxRect = CGRect(
                x: x0,
                y: y0,
                width: max(1.0, x1 - x0),
                height: max(1.0, y1 - y0)
            ).intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
            guard !pxRect.isEmpty, let sub = cg.cropping(to: pxRect) else {
                return ["ok": false, "error": "crop_empty"]
            }
            cg = sub
            outOriginX = originX + Double(pxRect.origin.x) / sx
            outOriginY = originY + Double(pxRect.origin.y) / sy
            outLogicalW = Double(pxRect.width) / sx
            outLogicalH = Double(pxRect.height) / sy
            croppedApplied = true
        }

        let tEnc0 = CFAbsoluteTimeGetCurrent()
        guard let data = encodeImage(cg, format: format) else {
            return ["ok": false, "error": "encode_failed"]
        }
        let encMs = (CFAbsoluteTimeGetCurrent() - tEnc0) * 1000.0

        let tWr0 = CFAbsoluteTimeGetCurrent()
        let outURL = URL(fileURLWithPath: outPath)
        try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: outURL, options: [.atomic])
        let wrMs = (CFAbsoluteTimeGetCurrent() - tWr0) * 1000.0

        return [
            "ok": true,
            "byteLength": data.count,
            "pixelWidth": cg.width,
            "pixelHeight": cg.height,
            "originX": outOriginX,
            "originY": outOriginY,
            "logicalWidth": outLogicalW,
            "logicalHeight": outLogicalH,
            "cropped": croppedApplied,
            "captureMs": roundMs(capMs),
            "encodeMs": roundMs(encMs),
            "writeMs": roundMs(wrMs),
        ]
    } catch {
        return ["ok": false, "error": "sck_error: \(error.localizedDescription)"]
    }
}

func readLineWithTimeout(fd: Int32, timeoutMs: Int) -> String? {
    var buf = Data()
    var byte: UInt8 = 0
    let deadline = CFAbsoluteTimeGetCurrent() + Double(timeoutMs) / 1000.0
    while true {
        let remMs = Int32(max(1, min(1000, Int((deadline - CFAbsoluteTimeGetCurrent()) * 1000.0))))
        if CFAbsoluteTimeGetCurrent() >= deadline { return nil }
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

guard #available(macOS 14.0, *) else {
    fputs("ScreenCaptureKit SCScreenshotManager requires macOS 14.0+\n", stderr)
    exit(9)
}

let idleSec = envInt("AGY_SCK_IDLE_SEC", defaultValue: 60, min: 5)
let maxFrames = envInt("AGY_SCK_MAX_FRAMES", defaultValue: 200, min: 1)
let cache = SCKSessionCache()
var handled = 0

while handled < maxFrames {
    guard let line = readLineWithTimeout(fd: STDIN_FILENO, timeoutMs: idleSec * 1000) else {
        break
    }
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let req = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] else {
        writeResponse(["ok": false, "error": "invalid_json"])
        continue
    }
    if (req["cmd"] as? String) == "quit" {
        writeResponse(["ok": true, "bye": true])
        break
    }
    let sem = DispatchSemaphore(value: 0)
    var resp: [String: Any] = ["ok": false, "error": "internal"]
    Task {
        resp = await handleRequest(req, cache: cache)
        sem.signal()
    }
    sem.wait()
    writeResponse(resp)
    handled += 1
}
