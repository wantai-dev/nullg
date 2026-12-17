import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO

struct DesktopObserveSpec {
    let waitMs: Int
    let grid: Bool
    let gridStep: Int?
    let zoom: (x1: Double, y1: Double, x2: Double, y2: Double)?
    let zoomMaxWidth: Int
    let zoomPadding: Double
    let format: String
}

private func parseOptionalDesktopObserve(_ args: [String: Any]) throws -> DesktopObserveSpec? {
    guard let raw = args["observe"] else { return nil }
    if raw is NSNull {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: 'observe' must be a boolean or options object."
        ])
    }
    if let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() {
        if !num.boolValue { return nil }
        return DesktopObserveSpec(waitMs: 200, grid: false, gridStep: nil, zoom: nil, zoomMaxWidth: 500, zoomPadding: 0.20, format: "jpeg")
    }
    guard let obj = raw as? [String: Any] else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: 'observe' must be a boolean or options object."
        ])
    }
    let waitMs = try parseOptionalBoundedInt(obj, key: "waitMs", min: 0, max: 2000, defaultValue: 200)
    let grid = try parseOptionalBool(obj, key: "grid", defaultValue: false)
    var gridStep: Int? = nil
    if obj["gridStep"] != nil {
        gridStep = try parseOptionalBoundedInt(obj, key: "gridStep", min: 25, max: 400, defaultValue: 50)
    }
    var zoomBox: (x1: Double, y1: Double, x2: Double, y2: Double)? = nil
    if let rawZoom = obj["zoom"] {
        guard !(rawZoom is NSNull),
              let zObj = rawZoom as? [String: Any],
              let x1 = jsonFiniteDouble(zObj["x1"]),
              let y1 = jsonFiniteDouble(zObj["y1"]),
              let x2 = jsonFiniteDouble(zObj["x2"]),
              let y2 = jsonFiniteDouble(zObj["y2"]),
              x2 > x1, y2 > y1 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_ZOOM: observe.zoom must provide finite {x1, y1, x2, y2} with x2 > x1 and y2 > y1."
            ])
        }
        zoomBox = (x1, y1, x2, y2)
    }
    let zoomMaxWidth = try parseOptionalBoundedInt(obj, key: "zoomMaxWidth", min: 64, max: 1600, defaultValue: 500)
    let zoomPadding = max(0.0, min(1.0, jsonFiniteDouble(obj["zoomPadding"]) ?? 0.20))
    let rawFmt = ((obj["format"] as? String) ?? "jpeg").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard rawFmt == "jpeg" || rawFmt == "png" else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: observe.format must be 'jpeg' or 'png'."
        ])
    }
    return DesktopObserveSpec(
        waitMs: waitMs,
        grid: grid,
        gridStep: gridStep,
        zoom: zoomBox,
        zoomMaxWidth: zoomMaxWidth,
        zoomPadding: zoomPadding,
        format: rawFmt
    )
}

private func buildDesktopObservation(
    spec: DesktopObserveSpec,
    windowId: UInt32?,
    reusedCapture: CapturedImage?,
    reqKey: String?
) throws -> (meta: [String: Any], imageData: Data?, mimeType: String?) {
    if let w = windowId, let info = findWindowBoundsAndPid(windowId: w), info.pid > 0,
       let owner = NSRunningApplication(processIdentifier: info.pid) {
        try enforceReadPolicy(bundleId: owner.bundleIdentifier, appName: owner.localizedName)
    }
    let needNative = (spec.zoom != nil)
    let cap: CapturedImage
    if let existing = reusedCapture, !needNative, spec.format == "jpeg" {
        cap = existing
    } else {
        cap = try captureScreenOrWindow(
            windowId: windowId,
            region: nil,
            outputPath: nil,
            format: needNative ? "png" : spec.format,
            resampleToLogical: !needNative,
            includeEncodedData: !needNative && !spec.grid,
            reqKey: reqKey
        )
    }

    var finalPath = cap.savedPath
    var finalData = cap.encodedData
    var finalMime = cap.mimeType
    var finalBytes = cap.byteLength
    var finalOriginX = cap.originX
    var finalOriginY = cap.originY
    var finalLogicalW = cap.logicalWidthExact
    var finalLogicalH = cap.logicalHeightExact
    var zoomMeta: [String: Any]? = nil
    var gridMeta: [String: Any]? = nil

    if spec.zoom != nil || spec.grid {
        var workingCG: CGImage
        if let zb = spec.zoom {
            let zr = try cropZoomImage(
                sourcePath: cap.savedPath,
                baseOriginX: cap.originX,
                baseOriginY: cap.originY,
                baseLogicalW: cap.logicalWidthExact,
                baseLogicalH: cap.logicalHeightExact,
                x1: zb.x1, y1: zb.y1, x2: zb.x2, y2: zb.y2,
                paddingRatio: spec.zoomPadding,
                maxWidthPx: spec.zoomMaxWidth
            )
            workingCG = zr.cgImage
            finalOriginX = zr.originX
            finalOriginY = zr.originY
            finalLogicalW = zr.cropLogicalW
            finalLogicalH = zr.cropLogicalH
            zoomMeta = [
                "paddedLocalRect": [
                    "x": Int(zr.paddedLocalRect.origin.x.rounded()),
                    "y": Int(zr.paddedLocalRect.origin.y.rounded()),
                    "width": Int(zr.paddedLocalRect.width.rounded()),
                    "height": Int(zr.paddedLocalRect.height.rounded()),
                ],
                "outputPixels": ["width": zr.outputPixelW, "height": zr.outputPixelH],
                "scaleToLogical": [
                    "x": (zr.scaleToLogicalX * 10000).rounded() / 10000,
                    "y": (zr.scaleToLogicalY * 10000).rounded() / 10000,
                ],
            ]
        } else {
            guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: cap.savedPath) as CFURL, nil),
                  let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
                throw NSError(domain: "agy.computer-use", code: 26, userInfo: [
                    NSLocalizedDescriptionKey: "Failed to decode screenshot for observe grid post-processing."
                ])
            }
            workingCG = cg
        }
        if spec.grid {
            let gr = overlayCoordinateGrid(
                on: workingCG,
                logicalW: finalLogicalW,
                logicalH: finalLogicalH,
                labelOffsetX: spec.zoom != nil ? (finalOriginX - cap.originX) : 0,
                labelOffsetY: spec.zoom != nil ? (finalOriginY - cap.originY) : 0,
                requestedStep: spec.gridStep
            )
            workingCG = gr.image
            gridMeta = ["enabled": true, "stepPoints": gr.stepPoints]
        }
        let encoded = try encodeCGImageData(workingCG, format: spec.format)
        let ext = spec.format == "png" ? "png" : "jpg"
        let destURL = screenshotDir.appendingPathComponent("desktop-obs-\(UUID().uuidString.prefix(8)).\(ext)")
        try encoded.write(to: destURL, options: [.atomic])
        finalPath = destURL.path
        finalData = encoded
        finalMime = spec.format == "png" ? "image/png" : "image/jpeg"
        finalBytes = encoded.count
        pruneScreenshots(maxKeep: 3)
    } else if finalData == nil {
        if let rawData = try? Data(contentsOf: URL(fileURLWithPath: cap.savedPath)) {
            finalData = rawData
            finalBytes = rawData.count
        }
    }

    var shotMeta: [String: Any] = [
        "filePath": finalPath,
        "mimeType": finalMime,
        "byteLength": finalBytes,
        "captureBackend": cap.captureBackend,
        "imageSizePoints": ["width": safeRoundedInt(finalLogicalW), "height": safeRoundedInt(finalLogicalH)],
        "screenOriginOffset": ["x": safeRoundedInt(finalOriginX), "y": safeRoundedInt(finalOriginY)],
        "totalMs": cap.totalMs,
    ]
    if let zm = zoomMeta { shotMeta["zoom"] = zm }
    if let gm = gridMeta { shotMeta["grid"] = gm }
    return (shotMeta, finalData, finalMime)
}

func handleToolCall(name: String, args: [String: Any], reqKey: String? = nil) throws -> Any {
    try throwIfCancelled(reqKey)
    switch name {
    case "desktop_check_permissions":
        let promptAX = try parseOptionalBool(args, key: "promptAccessibility", defaultValue: false)
        let promptSR = try parseOptionalBool(args, key: "promptScreenRecording", defaultValue: false)

        let axTrusted: Bool
        if promptAX {
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            axTrusted = AXIsProcessTrustedWithOptions(opts)
        } else {
            axTrusted = AXIsProcessTrusted()
        }

        let srGranted = promptSR ? CGRequestScreenCaptureAccess() : CGPreflightScreenCaptureAccess()
        let displays = getDisplays().map { d -> [String: Any] in
            [
                "displayId": d.displayId,
                "isMain": d.isMain,
                "origin": ["x": d.originX, "y": d.originY],
                "sizePoints": ["width": d.widthPoints, "height": d.heightPoints],
                "pixelSize": ["width": d.pixelWidth, "height": d.pixelHeight],
                "scaleFactor": d.scaleFactor,
            ]
        }
        let locked = isScreenLocked()
        let guidance: String
        if !axTrusted || !srGranted {
            guidance = "Grant missing permissions to Antigravity in macOS System Settings -> Privacy & Security -> Accessibility / Screen & System Audio Recording."
        } else if locked {
            guidance = "macOS screen is currently locked (CGSSessionScreenIsLocked=1). Ask the user to unlock the screen before running interactive Computer Use tools."
        } else {
            guidance = "All Computer Use permissions are active."
        }
        return [
            "accessibilityGranted": axTrusted,
            "screenRecordingGranted": srGranted,
            "screenLocked": locked,
            "displays": displays,
            "guidance": guidance,
        ]

    case "desktop_list_windows":
        let filter = args["app"] as? String
        let includeOffscreen = try parseOptionalBool(args, key: "includeOffscreen", defaultValue: false)
        let wins = listOnScreenWindows(appFilter: filter, includeOffscreen: includeOffscreen)
        var out: [String: Any] = [
            "count": wins.count,
            "screenLocked": isScreenLocked(),
            "windows": wins,
            "contentSecurity": buildContentSecurity(sourceKind: "desktop_list_windows", sourceOrigin: "window_server", payload: wins),
        ]
        if includeOffscreen { out["includeOffscreen"] = true }
        return out

    case "desktop_focus_app":
        let locked = isScreenLocked()
        let appName = try parseOptionalAppName(args)
        let pidVal = try parseOptionalPid(args)
        let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
        let targetApp = try resolveRunningAppStrict(
            appName: appName,
            pid: pidVal,
            windowId: nil,
            allowFrontmostFallback: false,
            requireKnownBundleIdForWindow: false
        )
        try enforceWritePolicy(
            bundleId: targetApp.bundleIdentifier,
            appName: targetApp.localizedName,
            targetLabel: "focus_app",
            confirmSensitive: confirmSensitive,
            kind: .click
        )
        _ = targetApp.activate(options: [.activateAllWindows])
        var frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        let focusDeadline = CFAbsoluteTimeGetCurrent() + 0.50
        while frontPid != targetApp.processIdentifier && CFAbsoluteTimeGetCurrent() < focusDeadline {
            try throwIfCancelled(reqKey)
            usleep(25_000)
            frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        }
        var fallbackUsed = false
        if frontPid != targetApp.processIdentifier && !locked, let bundleURL = targetApp.bundleURL {
            fallbackUsed = true
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            let sem = DispatchSemaphore(value: 0)
            NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { _, _ in
                sem.signal()
            }
            _ = sem.wait(timeout: .now() + .milliseconds(400))
            let retryDeadline = CFAbsoluteTimeGetCurrent() + 0.25
            while frontPid != targetApp.processIdentifier && CFAbsoluteTimeGetCurrent() < retryDeadline {
                try throwIfCancelled(reqKey)
                usleep(25_000)
                frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
            }
        }
        let activated = (frontPid == targetApp.processIdentifier)
        var raisedWindowTitle: String? = nil
        if let wantTitle = args["windowTitle"] as? String, !wantTitle.isEmpty, AXIsProcessTrusted(), !locked {
            let appElem = makeTimedAppElement(pid: targetApp.processIdentifier)
            if let wins: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) {
                for w in wins {
                    let t: String = axAttr(w, kAXTitleAttribute as String) ?? ""
                    if t.lowercased().contains(wantTitle.lowercased()) {
                        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
                        raisedWindowTitle = t
                        break
                    }
                }
            }
        }
        let actualFront = NSWorkspace.shared.frontmostApplication
        return [
            "activated": activated,
            "verified": activated,
            "fallbackUsed": fallbackUsed,
            "screenLocked": locked,
            "appName": targetApp.localizedName ?? "",
            "pid": targetApp.processIdentifier,
            "actualFrontmostPid": actualFront?.processIdentifier ?? -1,
            "actualFrontmostApp": actualFront?.localizedName ?? "",
            "raisedWindowTitle": raisedWindowTitle as Any,
        ]

    case "desktop_screenshot":
        if let rawFrames = args["exportGifFrames"] {
            guard !(rawFrames is NSNull), let framePaths = rawFrames as? [String] else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_PARAM: exportGifFrames must be an array of 2..30 absolute image paths."
                ])
            }
            let gifDelayMs = (args["gifDelayMs"] as? NSNumber)?.intValue ?? 500
            let gifMaxW = (args["gifMaxWidth"] as? NSNumber)?.intValue ?? 800
            let gifRes = try exportAnimatedGIF(
                framePaths: framePaths,
                outputPath: args["outputPath"] as? String,
                delayMs: gifDelayMs,
                maxWidth: gifMaxW
            )
            return [
                "ok": true,
                "mode": "gif_export",
                "filePath": gifRes.filePath,
                "byteLength": gifRes.byteLength,
                "mimeType": "image/gif",
                "frameCount": gifRes.frameCount,
                "width": gifRes.width,
                "height": gifRes.height,
                "delayMs": gifRes.delayMs,
            ]
        }
        let wid = try parseOptionalWindowId(args)
        if let w = wid, let info = findWindowBoundsAndPid(windowId: w), info.pid > 0,
           let owner = NSRunningApplication(processIdentifier: info.pid) {
            try enforceReadPolicy(bundleId: owner.bundleIdentifier, appName: owner.localizedName)
        }
        var region: CGRect? = nil
        let hasAnyRegKey = ["x", "y", "width", "height"].contains { args[$0] != nil }
        if hasAnyRegKey {
            guard let x = jsonFiniteDouble(args["x"]),
                  let y = jsonFiniteDouble(args["y"]),
                  let w = jsonFiniteDouble(args["width"]),
                  let h = jsonFiniteDouble(args["height"]),
                  w > 0, h > 0,
                  (x + w).isFinite, (y + h).isFinite,
                  let _ = Int(exactly: x.rounded(.down)),
                  let _ = Int(exactly: y.rounded(.down)),
                  let iw = Int(exactly: (x + w).rounded(.up) - x.rounded(.down)),
                  let ih = Int(exactly: (y + h).rounded(.up) - y.rounded(.down)),
                  iw > 0, ih > 0 else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_REGION: desktop_screenshot region requires finite in-range x, y, width > 0, height > 0."
                ])
            }
            region = CGRect(x: x, y: y, width: w, height: h)
        }
        var zoomBox: (x1: Double, y1: Double, x2: Double, y2: Double)? = nil
        if let rawZoom = args["zoom"] {
            guard !(rawZoom is NSNull),
                  let zObj = rawZoom as? [String: Any],
                  let x1 = jsonFiniteDouble(zObj["x1"]),
                  let y1 = jsonFiniteDouble(zObj["y1"]),
                  let x2 = jsonFiniteDouble(zObj["x2"]),
                  let y2 = jsonFiniteDouble(zObj["y2"]),
                  x2 > x1, y2 > y1 else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_ZOOM: zoom must provide finite {x1, y1, x2, y2} with x2 > x1 and y2 > y1."
                ])
            }
            zoomBox = (x1, y1, x2, y2)
        }
        let zoomMaxWidth = (args["zoomMaxWidth"] as? NSNumber)?.intValue ?? 500
        let zoomPadding = jsonFiniteDouble(args["zoomPadding"]) ?? 0.20
        let drawGrid = try parseOptionalBool(args, key: "grid", defaultValue: false)
        let gridStep = (args["gridStep"] as? NSNumber)?.intValue
        let format = (args["format"] as? String) ?? "jpeg"
        let normalizedFmt = format == "png" ? "png" : "jpeg"
        let outPath = args["outputPath"] as? String
        let inline = try parseOptionalBool(args, key: "inline", defaultValue: true)

        // When zooming, capture at native Retina scale first so cropped details remain crisp.
        let needNative = (zoomBox != nil)
        let cap = try captureScreenOrWindow(
            windowId: wid,
            region: region,
            outputPath: (zoomBox == nil && !drawGrid) ? outPath : nil,
            format: needNative ? "png" : normalizedFmt,
            resampleToLogical: !needNative,
            includeEncodedData: inline && zoomBox == nil && !drawGrid,
            reqKey: reqKey
        )

        var finalPath = cap.savedPath
        var finalData = cap.encodedData
        var finalMime = cap.mimeType
        var finalBytes = cap.byteLength
        var finalOriginX = cap.originX
        var finalOriginY = cap.originY
        var finalLogicalW = cap.logicalWidthExact
        var finalLogicalH = cap.logicalHeightExact
        var outPxW = cap.logicalWidth
        var outPxH = cap.logicalHeight
        var zoomMeta: [String: Any]? = nil
        var gridMeta: [String: Any]? = nil

        if zoomBox != nil || drawGrid {
            var workingCG: CGImage
            if let zb = zoomBox {
                let zr = try cropZoomImage(
                    sourcePath: cap.savedPath,
                    baseOriginX: cap.originX,
                    baseOriginY: cap.originY,
                    baseLogicalW: cap.logicalWidthExact,
                    baseLogicalH: cap.logicalHeightExact,
                    x1: zb.x1, y1: zb.y1, x2: zb.x2, y2: zb.y2,
                    paddingRatio: zoomPadding,
                    maxWidthPx: zoomMaxWidth
                )
                workingCG = zr.cgImage
                finalOriginX = zr.originX
                finalOriginY = zr.originY
                finalLogicalW = zr.cropLogicalW
                finalLogicalH = zr.cropLogicalH
                outPxW = zr.outputPixelW
                outPxH = zr.outputPixelH
                zoomMeta = [
                    "paddedLocalRect": [
                        "x": Int(zr.paddedLocalRect.origin.x.rounded()),
                        "y": Int(zr.paddedLocalRect.origin.y.rounded()),
                        "width": Int(zr.paddedLocalRect.width.rounded()),
                        "height": Int(zr.paddedLocalRect.height.rounded()),
                    ],
                    "outputPixels": ["width": zr.outputPixelW, "height": zr.outputPixelH],
                    "scaleToLogical": [
                        "x": (zr.scaleToLogicalX * 10000).rounded() / 10000,
                        "y": (zr.scaleToLogicalY * 10000).rounded() / 10000,
                    ],
                ]
            } else {
                guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: cap.savedPath) as CFURL, nil),
                      let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "Cannot decode captured image for post-processing."])
                }
                workingCG = cg
                outPxW = cg.width
                outPxH = cg.height
            }

            if drawGrid {
                let gr = overlayCoordinateGrid(
                    on: workingCG,
                    logicalW: finalLogicalW,
                    logicalH: finalLogicalH,
                    labelOffsetX: zoomBox != nil ? (finalOriginX - cap.originX) : 0,
                    labelOffsetY: zoomBox != nil ? (finalOriginY - cap.originY) : 0,
                    requestedStep: gridStep
                )
                workingCG = gr.image
                gridMeta = ["enabled": true, "stepPoints": gr.stepPoints]
            }

            let encoded = try encodeCGImageData(workingCG, format: normalizedFmt)
            let ext = normalizedFmt == "png" ? "png" : "jpg"
            let destURL: URL
            if let custom = outPath, !custom.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                destURL = URL(fileURLWithPath: (custom as NSString).expandingTildeInPath)
                try FileManager.default.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            } else {
                let tag = zoomBox != nil ? "zoom" : "grid"
                destURL = screenshotDir.appendingPathComponent("desktop-\(tag)-\(UUID().uuidString.prefix(8)).\(ext)")
            }
            try encoded.write(to: destURL, options: [.atomic])
            if cap.savedPath != destURL.path {
                try? FileManager.default.removeItem(atPath: cap.savedPath)
            }
            finalPath = destURL.path
            finalData = inline ? encoded : nil
            finalMime = normalizedFmt == "png" ? "image/png" : "image/jpeg"
            finalBytes = encoded.count
            pruneScreenshots(maxKeep: 3)
        }

        let coordNote: String
        if zoomBox != nil {
            coordNote = "Zoom crop: click at x = screenOriginOffset.x + imageX * zoom.scaleToLogical.x, y = screenOriginOffset.y + imageY * zoom.scaleToLogical.y."
        } else {
            coordNote = "1:1 logical point scale: click at x = screenOriginOffset.x + imageX, y = screenOriginOffset.y + imageY."
        }
        var meta: [String: Any] = [
            "filePath": finalPath,
            "mimeType": finalMime,
            "byteLength": finalBytes,
            "inline": inline,
            "captureBackend": cap.captureBackend,
            "screenLocked": isScreenLocked(),
            "imageSizePoints": ["width": Int(finalLogicalW.rounded()), "height": Int(finalLogicalH.rounded())],
            "imageSizePixels": ["width": outPxW, "height": outPxH],
            "screenOriginOffset": ["x": Int(finalOriginX.rounded()), "y": Int(finalOriginY.rounded())],
            "timingMs": [
                "capture": cap.captureMs,
                "encode": cap.encodeMs,
                "write": cap.writeMs,
                "total": cap.totalMs,
            ],
            "coordinateNote": coordNote,
        ]
        if let zm = zoomMeta { meta["zoom"] = zm }
        if let gm = gridMeta { meta["grid"] = gm }
        if let reason = cap.captureFallbackReason { meta["captureFallbackReason"] = reason }
        return ToolCallOutput(payload: meta, imageData: finalData, imageMimeType: inline ? finalMime : nil)

    case "desktop_ocr":
        let wid = try parseOptionalWindowId(args)
        if let w = wid, let info = findWindowBoundsAndPid(windowId: w), info.pid > 0,
           let owner = NSRunningApplication(processIdentifier: info.pid) {
            try enforceReadPolicy(bundleId: owner.bundleIdentifier, appName: owner.localizedName)
        }
        let query = args["query"] as? String
        let forceRev3 = try parseOptionalBool(args, key: "forceRev3", defaultValue: false)
        let levelStr = ((args["level"] as? String) ?? "accurate").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard levelStr == "accurate" || levelStr == "fast" else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: desktop_ocr level must be 'accurate' or 'fast'."
            ])
        }
        var langs: [String]? = nil
        if let rawLangs = args["languages"], !(rawLangs is NSNull) {
            guard let arr = rawLangs as? [String] else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_PARAM: desktop_ocr languages must be an array of BCP-47 strings."
                ])
            }
            let clean = arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            if !clean.isEmpty { langs = clean }
        }
        // Validate AGY_OCR_REVISION up front BEFORE capturing or rotating any screenshot on disk!
        _ = try parseValidatedOcrRevisionEnv()
        var relRegion: CGRect? = nil
        if let rawReg = args["region"] {
            guard !(rawReg is NSNull),
                  let regObj = rawReg as? [String: Any],
                  let rx = jsonFiniteDouble(regObj["x"]),
                  let ry = jsonFiniteDouble(regObj["y"]),
                  let rw = jsonFiniteDouble(regObj["width"]),
                  let rh = jsonFiniteDouble(regObj["height"]),
                  rw > 0, rh > 0 else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_REGION: desktop_ocr region must provide finite numeric {x, y, width > 0, height > 0}."
                ])
            }
            relRegion = CGRect(x: rx, y: ry, width: rw, height: rh)
        }
        if let imagePath = args["imagePath"] as? String, !imagePath.isEmpty {
            let url = URL(fileURLWithPath: (imagePath as NSString).expandingTildeInPath)
            guard let dims = readImagePixelDimensions(url: url) else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "Cannot load image at \(imagePath)"])
            }
            var ocrPath = url.path
            var ox = 0.0, oy = 0.0
            var lw = Double(dims.width), lh = Double(dims.height)
            var tempCropPath: String? = nil
            var cropMs = 0.0
            if let reg = relRegion {
                let tc0 = CFAbsoluteTimeGetCurrent()
                let cropped = try cropImageForOCR(sourcePath: url.path, logicalW: Double(dims.width), logicalH: Double(dims.height), relRegion: reg)
                cropMs = roundMs((CFAbsoluteTimeGetCurrent() - tc0) * 1000.0)
                ocrPath = cropped.tempPath
                tempCropPath = cropped.tempPath
                ox = cropped.cropOriginDx
                oy = cropped.cropOriginDy
                lw = cropped.cropLogicalW
                lh = cropped.cropLogicalH
            }
            defer { if let tp = tempCropPath { try? FileManager.default.removeItem(atPath: tp) } }
            let ocrRes = try performOCR(
                imagePath: ocrPath, originX: ox, originY: oy, logicalW: lw, logicalH: lh,
                query: query, forceRev3: forceRev3, level: levelStr, languages: langs, reqKey: reqKey
            )
            var timing: [String: Any] = ["ocr": ocrRes.ocrMs]
            if cropMs > 0 { timing["crop"] = cropMs }
            var out: [String: Any] = [
                "source": url.path,
                "ocrBackend": ocrRes.backend,
                "level": levelStr,
                "timingMs": timing,
                "count": ocrRes.items.count,
                "items": ocrRes.items,
            ]
            if let wp = ocrRes.workerPid { out["workerPid"] = wp }
            if let reason = ocrRes.fallbackReason { out["fallbackReason"] = reason }
            if ocrRes.backend.contains("rev2") {
                out["languagesNote"] = "Vision Revision 2 .accurate supports zh-Hans, zh-Hant, en-US (full ja-JP requires Revision 3)."
            }
            out["contentSecurity"] = buildContentSecurity(sourceKind: "desktop_ocr", sourceOrigin: "image:\(url.lastPathComponent)", payload: ocrRes.items)
            return out
        }
        let cap = try captureScreenOrWindow(windowId: wid, region: nil, outputPath: nil, format: "png", resampleToLogical: false, cropRegion: relRegion, reqKey: reqKey)
        var ocrPath = cap.savedPath
        var ox = cap.originX, oy = cap.originY
        var lw = cap.logicalWidthExact, lh = cap.logicalHeightExact
        var tempCropPath: String? = nil
        var cropMs = 0.0
        if let reg = relRegion, !cap.croppedApplied {
            let tc0 = CFAbsoluteTimeGetCurrent()
            let cropped = try cropImageForOCR(sourcePath: cap.savedPath, logicalW: cap.logicalWidthExact, logicalH: cap.logicalHeightExact, relRegion: reg)
            cropMs = roundMs((CFAbsoluteTimeGetCurrent() - tc0) * 1000.0)
            ocrPath = cropped.tempPath
            tempCropPath = cropped.tempPath
            ox = cap.originX + cropped.cropOriginDx
            oy = cap.originY + cropped.cropOriginDy
            lw = cropped.cropLogicalW
            lh = cropped.cropLogicalH
        }
        defer { if let tp = tempCropPath { try? FileManager.default.removeItem(atPath: tp) } }
        let ocrRes = try performOCR(
            imagePath: ocrPath, originX: ox, originY: oy, logicalW: lw, logicalH: lh,
            query: query, forceRev3: forceRev3, level: levelStr, languages: langs, reqKey: reqKey
        )
        var timing: [String: Any] = [
            "capture": cap.captureMs,
            "write": cap.writeMs,
            "ocr": ocrRes.ocrMs,
            "total": roundMs(cap.totalMs + cropMs + ocrRes.ocrMs),
        ]
        if cap.encodeMs > 0 { timing["encode"] = cap.encodeMs }
        if cropMs > 0 { timing["crop"] = cropMs }
        var out: [String: Any] = [
            "screenshotPath": cap.savedPath,
            "captureBackend": cap.captureBackend,
            "ocrBackend": ocrRes.backend,
            "level": levelStr,
            "screenLocked": isScreenLocked(),
            "screenOriginOffset": ["x": Int(cap.originX.rounded()), "y": Int(cap.originY.rounded())],
            "timingMs": timing,
            "count": ocrRes.items.count,
            "items": ocrRes.items,
        ]
        if let wp = ocrRes.workerPid { out["workerPid"] = wp }
        if let cReason = cap.captureFallbackReason { out["captureFallbackReason"] = cReason }
        if ocrRes.backend.contains("rev2") {
            out["languagesNote"] = "Vision Revision 2 .accurate supports zh-Hans, zh-Hant, en-US (full ja-JP requires Revision 3)."
        }
        if let reason = ocrRes.fallbackReason { out["fallbackReason"] = reason }
        let ocrSrc = wid.map { "window:\($0)" } ?? "display:main"
        out["contentSecurity"] = buildContentSecurity(sourceKind: "desktop_ocr", sourceOrigin: ocrSrc, payload: ocrRes.items)
        return out

    case "desktop_ax_tree":
        let locked = isScreenLocked()
        let wid = try parseOptionalWindowId(args)
        let appName = try parseOptionalAppName(args)
        let pidVal = try parseOptionalPid(args)
        let targetApp = try resolveRunningAppStrict(
            appName: appName,
            pid: pidVal,
            windowId: wid,
            allowFrontmostFallback: true,
            requireKnownBundleIdForWindow: wid != nil
        )
        try enforceReadPolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName)

        let rootRef = args["rootRef"] as? String
        let skeleton = try parseOptionalBool(args, key: "skeleton", defaultValue: false)
        let format = ((args["format"] as? String) ?? "json").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard format == "json" || format == "compact" else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: desktop_ax_tree format must be 'json' or 'compact'."
            ])
        }
        let sinceParam = (args["since"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let includeScreenshot = try parseOptionalBool(args, key: "includeScreenshot", defaultValue: false)
        let maxDepth = (args["maxDepth"] as? NSNumber)?.intValue ?? 12
        let maxNodes = (args["maxNodes"] as? NSNumber)?.intValue ?? 150
        let maxVisited = (args["maxVisited"] as? NSNumber)?.intValue ?? 2400
        let timeoutMs = (args["timeoutMs"] as? NSNumber)?.intValue ?? 1500
        let interactiveOnly = try parseOptionalBool(args, key: "interactiveOnly", defaultValue: false)
        let query = args["query"] as? String
        let titlesFilter = args["titles"] as? [String]

        let scopeSig = makeAXScopeSignature(
            pid: targetApp.processIdentifier,
            windowId: wid,
            rootRef: rootRef,
            skeleton: skeleton,
            interactiveOnly: interactiveOnly,
            query: query,
            titlesFilter: titlesFilter,
            maxDepth: maxDepth,
            maxNodes: maxNodes,
            maxVisited: maxVisited,
            format: format
        )
        let priorLookup: (baseline: AXDiffBaseline?, reason: String?) = {
            if let s = sinceParam, !s.isEmpty {
                return axSnapshotStore.lookupBaseline(since: s, scopeSignature: scopeSig)
            }
            return (nil, nil)
        }()

        let dump = try dumpAXTree(
            app: targetApp,
            windowId: wid,
            rootRef: rootRef,
            skeleton: skeleton,
            maxDepth: maxDepth,
            maxNodes: maxNodes,
            maxVisited: maxVisited,
            timeoutMs: timeoutMs,
            interactiveOnly: interactiveOnly,
            query: query,
            titlesFilter: titlesFilter,
            reqKey: reqKey
        )

        var fullOut: [String: Any] = [
            "snapshotId": dump.snapshotId,
            "isSubView": dump.isSubView,
            "appName": targetApp.localizedName ?? "",
            "pid": targetApp.processIdentifier,
            "screenLocked": locked,
            "format": format,
            "nodeCount": dump.nodes.count,
            "visitedNodes": dump.visitedNodes,
            "truncated": dump.truncated,
            "elapsedMs": dump.elapsedMs,
        ]
        if format == "compact" {
            fullOut["tree"] = formatCompactAXTree(dump.nodes)
        } else {
            fullOut["nodes"] = dump.nodes
        }
        if let psid = dump.parentSnapshotId { fullOut["parentSnapshotId"] = psid }
        if let w = wid { fullOut["windowId"] = w }
        if let reason = dump.truncationReason { fullOut["truncationReason"] = reason }
        if locked && dump.nodes.isEmpty {
            fullOut["warning"] = "macOS screen is currently locked (CGSSessionScreenIsLocked=1); AXUIElement queries return 0 nodes until unlocked."
        }
        // Always scan full dump.nodes so unchanged hidden prompt injections remain reported under incremental diff.
        fullOut["contentSecurity"] = buildContentSecurity(
            sourceKind: "desktop_ax_tree",
            sourceOrigin: targetApp.bundleIdentifier ?? targetApp.localizedName ?? "unknown",
            payload: dump.nodes
        )

        let approxBytes = serializedJSONByteLength(dump.nodes) ?? (dump.nodes.count * 256)
        let baseline = AXDiffBaseline(
            snapshotId: dump.snapshotId,
            scopeSignature: scopeSig,
            records: dump.diffRecords,
            approxBytes: approxBytes
        )
        axSnapshotStore.storeBaseline(baseline)

        var finalPayload: [String: Any]
        if let s = sinceParam, !s.isEmpty {
            finalPayload = applyAXSnapshotDiff(
                sinceParam: s,
                scopeSignature: scopeSig,
                newSnapshotId: dump.snapshotId,
                newRecords: dump.diffRecords,
                baseBaseline: priorLookup.baseline,
                baseLookupReason: priorLookup.reason,
                format: format,
                fullPayload: fullOut
            )
        } else {
            finalPayload = fullOut
        }

        if includeScreenshot, let shotWid = wid ?? dump.effectiveWindowId {
            if let cap = try? captureScreenOrWindow(
                windowId: shotWid,
                region: nil,
                outputPath: nil,
                format: "jpeg",
                resampleToLogical: true,
                includeEncodedData: true,
                reqKey: reqKey
            ) {
                finalPayload["screenshot"] = [
                    "filePath": cap.savedPath,
                    "byteLength": cap.byteLength,
                    "captureBackend": cap.captureBackend,
                    "imageSizePoints": ["width": cap.logicalWidth, "height": cap.logicalHeight],
                    "screenOriginOffset": ["x": safeRoundedInt(cap.originX), "y": safeRoundedInt(cap.originY)],
                    "totalMs": cap.totalMs,
                ]
                return ToolCallOutput(payload: finalPayload, imageData: cap.encodedData, imageMimeType: cap.mimeType)
            }
        }
        return finalPayload

    case "desktop_ax_press":
        let wid = try parseOptionalWindowId(args)
        let appName = try parseOptionalAppName(args)
        let pidVal = try parseOptionalPid(args)
        let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
        let skipFp = try parseOptionalBool(args, key: "skipFingerprintCheck", defaultValue: false)
        let exactOnly = try parseOptionalBool(args, key: "exact", defaultValue: false)
        if let ref = args["ref"] as? String, !ref.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            var expectedPid: Int32? = nil
            if appName != nil || pidVal != nil || wid != nil {
                let resolvedApp = try resolveRunningAppStrict(
                    appName: appName,
                    pid: pidVal,
                    windowId: wid,
                    allowFrontmostFallback: false,
                    requireKnownBundleIdForWindow: wid != nil
                )
                expectedPid = resolvedApp.processIdentifier
            }
            var res = try pressAXRef(
                rawRef: ref,
                expectedPid: expectedPid,
                expectedWindowId: wid,
                confirmSensitive: confirmSensitive,
                skipFingerprintCheck: skipFp,
                reqKey: reqKey
            )
            res["contentSecurity"] = buildContentSecurity(
                sourceKind: "desktop_ax_press",
                sourceOrigin: appName ?? (expectedPid.map { "pid:\($0)" } ?? "ax_ref"),
                payload: res
            )
            return res
        }
        let matcher = try parseTitleMatchers(
            title: args["title"] as? String,
            titles: args["titles"] as? [String],
            titleRegex: args["titleRegex"] as? String
        )
        guard !matcher.queries.isEmpty || matcher.regex != nil else {
            throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Provide either 'ref' (from desktop_ax_tree), 'title', 'titles', or 'titleRegex'."])
        }
        let targetApp = try resolveRunningAppStrict(
            appName: appName,
            pid: pidVal,
            windowId: wid,
            allowFrontmostFallback: true,
            requireKnownBundleIdForWindow: wid != nil
        )
        let role = args["role"] as? String
        var res = try pressAXElement(
            app: targetApp,
            windowId: wid,
            roleFilter: role,
            titleQueries: matcher.queries,
            titleRegex: matcher.regex,
            exactOnly: exactOnly,
            confirmSensitive: confirmSensitive,
            reqKey: reqKey
        )
        res["contentSecurity"] = buildContentSecurity(
            sourceKind: "desktop_ax_press",
            sourceOrigin: targetApp.bundleIdentifier ?? targetApp.localizedName ?? "unknown",
            payload: res
        )
        return res

    case "desktop_ax_batch":
        return try runAXBatch(args: args, reqKey: reqKey)

    case "desktop_invoke_menu":
        let appName = try parseOptionalAppName(args)
        let pidVal = try parseOptionalPid(args)
        let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
        guard let pathSegs = args["path"] as? [String], !pathSegs.isEmpty else {
            throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "INVALID_PARAM: 'path' must be a non-empty array of menu segment strings."])
        }
        let targetApp = try resolveRunningAppStrict(
            appName: appName,
            pid: pidVal,
            windowId: nil,
            allowFrontmostFallback: true,
            requireKnownBundleIdForWindow: false
        )
        var res = try invokeAXMenu(app: targetApp, path: pathSegs, confirmSensitive: confirmSensitive, reqKey: reqKey)
        res["contentSecurity"] = buildContentSecurity(
            sourceKind: "desktop_invoke_menu",
            sourceOrigin: targetApp.bundleIdentifier ?? targetApp.localizedName ?? "unknown",
            payload: res
        )
        return res

    case "desktop_window_control":
        return try handleWindowControl(args: args, reqKey: reqKey)

    case "desktop_app":
        return try handleDesktopApp(args: args, reqKey: reqKey)

    case "desktop_mouse":
        guard let action = args["action"] as? String,
              let x = jsonFiniteDouble(args["x"]),
              let y = jsonFiniteDouble(args["y"]),
              abs(x) <= 1_000_000, abs(y) <= 1_000_000 else {
            throw NSError(domain: "agy.computer-use", code: 43, userInfo: [NSLocalizedDescriptionKey: "action and finite in-range numeric x, y are required."])
        }
        var toX: Double? = nil
        var toY: Double? = nil
        if args["toX"] != nil || args["toY"] != nil {
            guard let tx = jsonFiniteDouble(args["toX"]),
                  let ty = jsonFiniteDouble(args["toY"]),
                  abs(tx) <= 1_000_000, abs(ty) <= 1_000_000 else {
                throw NSError(domain: "agy.computer-use", code: 43, userInfo: [NSLocalizedDescriptionKey: "toX and toY must be finite in-range numbers."])
            }
            toX = tx
            toY = ty
        }
        let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
        let verifyVisualChange = try parseOptionalBool(args, key: "verifyVisualChange", defaultValue: false)
        let restoreFocus = try parseOptionalBool(args, key: "restoreFocus", defaultValue: true)
        let obsSpec = try parseOptionalDesktopObserve(args)
        let parsedWid = try parseOptionalWindowId(args)
        let mouseAppName = try parseOptionalAppName(args)
        let delivery = try validateDeliveryTarget(
            deliveryMode: args["deliveryMode"] as? String,
            pid: try parseOptionalPid(args),
            windowId: parsedWid,
            appName: mouseAppName
        )
        // Enforce app-level write policy BEFORE any capture or flash-focus side effects.
        if delivery.mode == "background", let bgApp = delivery.app {
            var bgLabel: String? = nil
            if action != "move" && action != "scroll" && AXIsProcessTrusted() {
                let appElem = makeTimedAppElement(pid: bgApp.processIdentifier)
                var hitEl: AXUIElement?
                if AXUIElementCopyElementAtPosition(appElem, Float(x), Float(y), &hitEl) == .success, let el = hitEl {
                    let fp = axFingerprintAttrs(el)
                    let joined = [fp.title, fp.desc].filter { !$0.isEmpty }.joined(separator: " ")
                    if !joined.isEmpty { bgLabel = joined }
                }
            }
            try enforceWritePolicy(
                bundleId: bgApp.bundleIdentifier,
                appName: bgApp.localizedName,
                targetLabel: bgLabel,
                confirmSensitive: confirmSensitive,
                kind: .click
            )
        } else if action != "move", let boundApp = delivery.app {
            try enforceWritePolicy(
                bundleId: boundApp.bundleIdentifier,
                appName: boundApp.localizedName,
                targetLabel: nil,
                confirmSensitive: confirmSensitive,
                kind: .click
            )
        }
        let deltaY = Int32(try parseOptionalBoundedInt(args, key: "deltaY", min: -100_000, max: 100_000, defaultValue: -300))
        let deltaX = Int32(try parseOptionalBoundedInt(args, key: "deltaX", min: -100_000, max: 100_000, defaultValue: 0))
        let repeatCount = try parseOptionalBoundedInt(args, key: "repeatCount", min: 1, max: 30, defaultValue: 1)
        let intervalMs = try parseOptionalBoundedInt(args, key: "intervalMs", min: 10, max: 200, defaultValue: 25)
        let steps = try parseOptionalBoundedInt(args, key: "steps", min: 1, max: 60, defaultValue: 12)
        let stepDelayMs = try parseOptionalBoundedInt(args, key: "stepDelayMs", min: 5, max: 100, defaultValue: 12)
        let holdStartMs = try parseOptionalBoundedInt(args, key: "holdStartMs", min: 0, max: 500, defaultValue: 0)
        let holdEndMs = try parseOptionalBoundedInt(args, key: "holdEndMs", min: 0, max: 500, defaultValue: 0)
        let mods = args["modifiers"] as? [String]

        // Validate gesture duration cap BEFORE any pre-capture side effects
        if action == "scroll" && (repeatCount - 1) * intervalMs > 5000 {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: scroll gesture duration \((repeatCount - 1) * intervalMs)ms exceeds 5000ms cap."
            ])
        }
        if action == "drag" && (holdStartMs + steps * stepDelayMs + holdEndMs) > 5000 {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: drag gesture duration \(holdStartMs + steps * stepDelayMs + holdEndMs)ms exceeds 5000ms cap."
            ])
        }

        var visualWid = parsedWid
        if (verifyVisualChange || obsSpec != nil) && visualWid == nil, let bgApp = delivery.app {
            let appElem = makeTimedAppElement(pid: bgApp.processIdentifier)
            let wins: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) ?? []
            if wins.count == 1 { visualWid = axWindowId(of: wins[0]) }
        }
        var beforeTmp: String? = nil
        var afterTmp: String? = nil
        var visualOwnerPid: Int32? = nil
        var preCaptureSkippedReason: String? = nil
        defer {
            if let p = beforeTmp { try? FileManager.default.removeItem(atPath: p) }
            if let p = afterTmp { try? FileManager.default.removeItem(atPath: p) }
        }
        if verifyVisualChange, let vwid = visualWid {
            if let info = findWindowBoundsAndPid(windowId: vwid), info.pid > 0,
               let owner = NSRunningApplication(processIdentifier: info.pid) {
                try enforceReadPolicy(bundleId: owner.bundleIdentifier, appName: owner.localizedName)
                visualOwnerPid = info.pid
            }
            let tmpPath = NSTemporaryDirectory() + "agy-vdiff-before-\(UUID().uuidString.prefix(8)).jpg"
            if let cap = try? captureScreenOrWindow(windowId: vwid, region: nil, outputPath: tmpPath, format: "jpeg", resampleToLogical: true, includeEncodedData: false, reqKey: reqKey) {
                beforeTmp = cap.savedPath
            } else {
                preCaptureSkippedReason = "pre_capture_failed"
            }
        }

        var res: [String: Any]
        if delivery.mode == "hid" {
            let wrapped = try withFlashHidFocus(
                targetApp: delivery.app,
                windowId: parsedWid,
                restoreFocus: restoreFocus,
                reqKey: reqKey
            ) {
                if action == "scroll" {
                    for hit in inspectWriteTargetsAtPoint(x: x, y: y) {
                        try enforceWritePolicy(bundleId: hit.bundleId, appName: hit.appName, targetLabel: nil, confirmSensitive: confirmSensitive, kind: .click)
                    }
                } else if action != "move" {
                    for hit in inspectWriteTargetsAtPoint(x: x, y: y) {
                        try enforceWritePolicy(bundleId: hit.bundleId, appName: hit.appName, targetLabel: hit.label, confirmSensitive: confirmSensitive, kind: .click)
                    }
                    if action == "drag", let tx = toX, let ty = toY {
                        for dstHit in inspectWriteTargetsAtPoint(x: tx, y: ty) {
                            try enforceWritePolicy(bundleId: dstHit.bundleId, appName: dstHit.appName, targetLabel: dstHit.label, confirmSensitive: confirmSensitive, kind: .click)
                        }
                    }
                }
                return try performMouseAction(
                    action: action, x: x, y: y, toX: toX, toY: toY,
                    deltaX: deltaX, deltaY: deltaY, modifiers: mods,
                    deliveryMode: delivery.mode, targetPid: delivery.pid,
                    repeatCount: repeatCount, intervalMs: intervalMs,
                    steps: steps, stepDelayMs: stepDelayMs,
                    holdStartMs: holdStartMs, holdEndMs: holdEndMs,
                    reqKey: reqKey
                )
            }
            res = wrapped.value
            if wrapped.meta.flashFocused {
                res["flashFocused"] = true
                res["focusRestored"] = wrapped.meta.focusRestored
                res["cursorRestored"] = wrapped.meta.cursorRestored
                if wrapped.meta.yieldedForUserInputMs > 0 {
                    res["yieldedForUserInputMs"] = wrapped.meta.yieldedForUserInputMs
                }
            } else if wrapped.meta.focusRestored {
                res["focusRestored"] = true
            }
        } else {
            res = try performMouseAction(
                action: action, x: x, y: y, toX: toX, toY: toY,
                deltaX: deltaX, deltaY: deltaY, modifiers: mods,
                deliveryMode: delivery.mode, targetPid: delivery.pid,
                repeatCount: repeatCount, intervalMs: intervalMs,
                steps: steps, stepDelayMs: stepDelayMs,
                holdStartMs: holdStartMs, holdEndMs: holdEndMs,
                reqKey: reqKey
            )
        }

        // Focus is already restored! Wait ONCE for post-action settle (reusing capture for both visualDiff & observe).
        let settleMs = max(verifyVisualChange ? 160 : 0, obsSpec?.waitMs ?? 0)
        if settleMs > 0 && (verifyVisualChange || obsSpec != nil) {
            try cancellableSleepMs(settleMs, reqKey: reqKey)
        }

        var reusedAfterCap: CapturedImage? = nil
        if verifyVisualChange {
            if let bPath = beforeTmp, let vwid = visualWid {
                try throwIfCancelled(reqKey)
                var canCaptureAfter = true
                if let info = findWindowBoundsAndPid(windowId: vwid), info.pid > 0 {
                    if let expectedOwner = visualOwnerPid, info.pid != expectedOwner {
                        canCaptureAfter = false
                        res["visualDiffSkipped"] = "window_owner_changed"
                    } else if let owner = NSRunningApplication(processIdentifier: info.pid) {
                        try enforceReadPolicy(bundleId: owner.bundleIdentifier, appName: owner.localizedName)
                    }
                } else {
                    canCaptureAfter = false
                    res["visualDiffSkipped"] = "window_closed_after_action"
                }
                if canCaptureAfter {
                    let keepForObserve = (obsSpec != nil && obsSpec!.zoom == nil && obsSpec!.format == "jpeg")
                    let tmpAfter = keepForObserve ? nil : (NSTemporaryDirectory() + "agy-vdiff-after-\(UUID().uuidString.prefix(8)).jpg")
                    if let capAfter = try? captureScreenOrWindow(
                        windowId: vwid,
                        region: nil,
                        outputPath: tmpAfter,
                        format: "jpeg",
                        resampleToLogical: true,
                        includeEncodedData: keepForObserve && !(obsSpec?.grid ?? false),
                        reqKey: reqKey
                    ) {
                        if !keepForObserve { afterTmp = capAfter.savedPath }
                        reusedAfterCap = capAfter
                        if let diff = computeVisualDiff(beforePath: bPath, afterPath: capAfter.savedPath) {
                            res["visualDiff"] = visualDiffDict(diff)
                            if delivery.mode == "background" && !diff.changed && action != "move" {
                                res["backgroundIgnoredSuspected"] = true
                                res["hint"] = "No visual change detected after background CGEventPostToPid; target app may ignore background CGEvents. Retry with desktop_ax_press or deliveryMode='hid' (auto flash-focus & restoreFocus:true)."
                            }
                        } else {
                            res["visualDiffSkipped"] = "visual_diff_compute_failed"
                        }
                    } else {
                        res["visualDiffSkipped"] = "post_capture_failed"
                    }
                }
            } else if let skipReason = preCaptureSkippedReason {
                res["visualDiffSkipped"] = skipReason
            } else {
                res["visualDiffSkipped"] = "Pass windowId (or single-window background target) to enable verifyVisualChange."
            }
        }

        if let obs = obsSpec {
            if visualWid == nil && delivery.app != nil {
                res["observationSkipped"] = "Pass windowId (or target a single-window app) to enable single-window observe."
                return res
            }
            do {
                let built = try buildDesktopObservation(
                    spec: obs,
                    windowId: visualWid,
                    reusedCapture: reusedAfterCap,
                    reqKey: reqKey
                )
                res["observation"] = ["screenshot": built.meta]
                if let imgData = built.imageData, let mime = built.mimeType {
                    return ToolCallOutput(payload: res, imageData: imgData, imageMimeType: mime)
                }
            } catch {
                res["observationError"] = error.localizedDescription
            }
        }
        return res

    case "desktop_keyboard":
        let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
        let restoreFocus = try parseOptionalBool(args, key: "restoreFocus", defaultValue: true)
        let obsSpec = try parseOptionalDesktopObserve(args)
        let parsedWid = try parseOptionalWindowId(args)
        let keyAppName = try parseOptionalAppName(args)
        let delivery = try validateDeliveryTarget(
            deliveryMode: args["deliveryMode"] as? String,
            pid: try parseOptionalPid(args),
            windowId: parsedWid,
            appName: keyAppName
        )
        let policyApp = delivery.app ?? NSWorkspace.shared.frontmostApplication
        let focusedLabel = inspectFocusedKeyboardLabel(app: policyApp)
        let typedPreview = (args["text"] as? String)
        let combinedLabel = [focusedLabel, typedPreview].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " | ")
        try enforceWritePolicy(
            bundleId: policyApp?.bundleIdentifier,
            appName: policyApp?.localizedName,
            targetLabel: combinedLabel.isEmpty ? nil : combinedLabel,
            confirmSensitive: confirmSensitive,
            kind: .keyboard
        )
        let rawText = args["text"] as? String
        let rawCombo = args["keyCombo"] as? String
        if (rawText == nil || rawText!.isEmpty) && (rawCombo == nil || rawCombo!.isEmpty) {
            throw NSError(domain: "agy.computer-use", code: 44, userInfo: [NSLocalizedDescriptionKey: "Provide either 'text' or 'keyCombo'."])
        }

        var actionsDone: [String] = []
        var flashMeta: FlashHidResult? = nil
        let runKeyOps: () throws -> Void = {
            if let text = rawText, !text.isEmpty {
                try typeUnicodeText(text, deliveryMode: delivery.mode, targetPid: delivery.pid)
                actionsDone.append("typed(\(text.count) chars)")
            }
            if let combo = rawCombo, !combo.isEmpty {
                try sendKeyCombo(combo, deliveryMode: delivery.mode, targetPid: delivery.pid)
                actionsDone.append("keyCombo(\(combo))")
            }
        }
        if delivery.mode == "hid" {
            let wrapped = try withFlashHidFocus(
                targetApp: delivery.app,
                windowId: parsedWid,
                restoreFocus: restoreFocus,
                reqKey: reqKey,
                body: runKeyOps
            )
            flashMeta = wrapped.meta
        } else {
            try runKeyOps()
        }

        var res: [String: Any] = ["ok": true, "deliveryMode": delivery.mode, "executed": actionsDone]
        if let pid = delivery.pid {
            res["pid"] = pid
        }
        if let fm = flashMeta {
            if fm.flashFocused {
                res["flashFocused"] = true
                res["focusRestored"] = fm.focusRestored
                res["cursorRestored"] = fm.cursorRestored
                if fm.yieldedForUserInputMs > 0 { res["yieldedForUserInputMs"] = fm.yieldedForUserInputMs }
            } else if fm.focusRestored {
                res["focusRestored"] = true
            }
        }
        if let obs = obsSpec {
            var obsWid = parsedWid
            if obsWid == nil, let boundApp = delivery.app {
                let appElem = makeTimedAppElement(pid: boundApp.processIdentifier)
                let wins: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) ?? []
                if wins.count == 1 { obsWid = axWindowId(of: wins[0]) }
            }
            if obsWid == nil && delivery.app != nil {
                res["observationSkipped"] = "Pass windowId (or target a single-window app) to enable single-window observe."
                return res
            }
            if obs.waitMs > 0 {
                try cancellableSleepMs(obs.waitMs, reqKey: reqKey)
            }
            do {
                let built = try buildDesktopObservation(spec: obs, windowId: obsWid, reusedCapture: nil, reqKey: reqKey)
                res["observation"] = ["screenshot": built.meta]
                if let imgData = built.imageData, let mime = built.mimeType {
                    return ToolCallOutput(payload: res, imageData: imgData, imageMimeType: mime)
                }
            } catch {
                res["observationError"] = error.localizedDescription
            }
        }
        return res

    case "desktop_clipboard":
        return try handleRichClipboard(args: args)

    default:
        throw NSError(domain: "agy.computer-use", code: 404, userInfo: [NSLocalizedDescriptionKey: "Unknown tool: \(name)"])
    }
}
