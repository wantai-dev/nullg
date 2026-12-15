import AppKit
import CoreGraphics
import Darwin
import Foundation
import ImageIO

// MARK: - Screenshot Zoom Crop (+20% padding) & Coordinate Grid Overlay (v1.7.0 / v1.8.0)

struct ZoomedImageResult {
    let cgImage: CGImage
    let originX: Double
    let originY: Double
    let cropLogicalW: Double
    let cropLogicalH: Double
    let outputPixelW: Int
    let outputPixelH: Int
    let scaleToLogicalX: Double
    let scaleToLogicalY: Double
    let paddedLocalRect: CGRect
}

func cropZoomImage(
    sourcePath: String,
    baseOriginX: Double,
    baseOriginY: Double,
    baseLogicalW: Double,
    baseLogicalH: Double,
    x1: Double,
    y1: Double,
    x2: Double,
    y2: Double,
    paddingRatio: Double = 0.20,
    maxWidthPx: Int = 500
) throws -> ZoomedImageResult {
    guard x2 > x1, y2 > y1, baseLogicalW > 0, baseLogicalH > 0 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_ZOOM: zoom requires finite x2 > x1 and y2 > y1."
        ])
    }
    let srcURL = URL(fileURLWithPath: sourcePath)
    guard let src = CGImageSourceCreateWithURL(srcURL as CFURL, nil),
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "Cannot decode captured image for zoom at \(sourcePath)."
        ])
    }
    let rawW = x2 - x1
    let rawH = y2 - y1
    let pad = max(0.0, min(1.0, paddingRatio))
    let px1 = max(0.0, x1 - rawW * pad)
    let py1 = max(0.0, y1 - rawH * pad)
    let px2 = min(baseLogicalW, x2 + rawW * pad)
    let py2 = min(baseLogicalH, y2 + rawH * pad)
    guard px2 > px1, py2 > py1 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_ZOOM: zoom rect lies completely outside image bounds (0..\(Int(baseLogicalW)) x 0..\(Int(baseLogicalH)))."
        ])
    }

    let imgScaleX = Double(cg.width) / baseLogicalW
    let imgScaleY = Double(cg.height) / baseLogicalH
    let rx0 = (px1 * imgScaleX).rounded(.down)
    let ry0 = (py1 * imgScaleY).rounded(.down)
    let rx1 = (px2 * imgScaleX).rounded(.up)
    let ry1 = (py2 * imgScaleY).rounded(.up)
    let pxRect = CGRect(
        x: rx0,
        y: ry0,
        width: max(1.0, rx1 - rx0),
        height: max(1.0, ry1 - ry0)
    ).intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))

    guard !pxRect.isEmpty, let cropped = cg.cropping(to: pxRect) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_ZOOM: resulting pixel crop is empty."
        ])
    }

    let capMaxW = max(64, min(1600, maxWidthPx))
    let finalImg: CGImage
    if cropped.width > capMaxW {
        let ratio = Double(capMaxW) / Double(cropped.width)
        let targetH = max(1, Int((Double(cropped.height) * ratio).rounded()))
        finalImg = resizeCGImage(cropped, width: capMaxW, height: targetH)
    } else {
        finalImg = cropped
    }

    let exactLocalX = Double(pxRect.origin.x) / imgScaleX
    let exactLocalY = Double(pxRect.origin.y) / imgScaleY
    let exactLogicalW = Double(pxRect.width) / imgScaleX
    let exactLogicalH = Double(pxRect.height) / imgScaleY
    return ZoomedImageResult(
        cgImage: finalImg,
        originX: baseOriginX + exactLocalX,
        originY: baseOriginY + exactLocalY,
        cropLogicalW: exactLogicalW,
        cropLogicalH: exactLogicalH,
        outputPixelW: finalImg.width,
        outputPixelH: finalImg.height,
        scaleToLogicalX: exactLogicalW / Double(max(1, finalImg.width)),
        scaleToLogicalY: exactLogicalH / Double(max(1, finalImg.height)),
        paddedLocalRect: CGRect(x: exactLocalX, y: exactLocalY, width: exactLogicalW, height: exactLogicalH)
    )
}

func overlayCoordinateGrid(
    on src: CGImage,
    logicalW: Double,
    logicalH: Double,
    labelOffsetX: Double = 0,
    labelOffsetY: Double = 0,
    requestedStep: Int? = nil
) -> (image: CGImage, stepPoints: Int) {
    let w = src.width
    let h = src.height
    let maxDim = max(logicalW, logicalH)
    let autoStep: Int = maxDim <= 400 ? 50 : (maxDim <= 900 ? 100 : 200)
    let step = max(25, min(400, requestedStep ?? autoStep))

    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: w,
        pixelsHigh: h,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ), let nsCtx = NSGraphicsContext(bitmapImageRep: rep) else {
        return (src, step)
    }

    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx
    let cgCtx = nsCtx.cgContext
    cgCtx.draw(src, in: CGRect(x: 0, y: 0, width: w, height: h))

    let pxPerPtX = Double(w) / max(1.0, logicalW)
    let pxPerPtY = Double(h) / max(1.0, logicalH)

    cgCtx.setStrokeColor(NSColor(calibratedRed: 1.0, green: 0.25, blue: 0.2, alpha: 0.38).cgColor)
    cgCtx.setLineWidth(1.0)

    let font = NSFont.monospacedSystemFont(ofSize: max(9, min(11, Double(w) / 60.0)), weight: .semibold)
    let textAttrs: [NSAttributedString.Key: Any] = [
        .font: font,
        .foregroundColor: NSColor.white,
    ]
    let badgeBg = NSColor(calibratedRed: 0.85, green: 0.15, blue: 0.12, alpha: 0.72)

    var gx = step
    while Double(gx) < logicalW {
        let px = CGFloat(Double(gx) * pxPerPtX)
        cgCtx.move(to: CGPoint(x: px, y: 0))
        cgCtx.addLine(to: CGPoint(x: px, y: CGFloat(h)))
        cgCtx.strokePath()
        let lbl = "\(Int((labelOffsetX + Double(gx)).rounded()))" as NSString
        let sz = lbl.size(withAttributes: textAttrs)
        let bx = min(CGFloat(w) - sz.width - 2, max(1, px - sz.width / 2))
        let by = CGFloat(h) - sz.height - 2
        badgeBg.setFill()
        NSBezierPath(rect: NSRect(x: bx - 1, y: by, width: sz.width + 2, height: sz.height)).fill()
        lbl.draw(at: NSPoint(x: bx, y: by), withAttributes: textAttrs)
        gx += step
    }

    var gy = step
    while Double(gy) < logicalH {
        // Flip top-left logical Y into NSGraphicsContext bottom-left Y
        let py = CGFloat(Double(h) - Double(gy) * pxPerPtY)
        cgCtx.move(to: CGPoint(x: 0, y: py))
        cgCtx.addLine(to: CGPoint(x: CGFloat(w), y: py))
        cgCtx.strokePath()
        let lbl = "\(Int((labelOffsetY + Double(gy)).rounded()))" as NSString
        let sz = lbl.size(withAttributes: textAttrs)
        let by = max(1, min(CGFloat(h) - sz.height - 2, py - sz.height / 2))
        badgeBg.setFill()
        NSBezierPath(rect: NSRect(x: 1, y: by, width: sz.width + 2, height: sz.height)).fill()
        lbl.draw(at: NSPoint(x: 2, y: by), withAttributes: textAttrs)
        gy += step
    }

    NSGraphicsContext.restoreGraphicsState()
    return (rep.cgImage ?? src, step)
}

// MARK: - Zero-Dependency 64x64 Grayscale Visual Diff (v1.9.0)

struct VisualDiffResult {
    let changed: Bool
    let changedPct: Double
    let meanAbsDelta: Double
    let thresholdPct: Double
}

private func downsampleGrayscale64(imagePath: String) -> [UInt8]? {
    let url = URL(fileURLWithPath: imagePath)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        return nil
    }
    let dim = 64
    var pixels = [UInt8](repeating: 0, count: dim * dim)
    let cs = CGColorSpaceCreateDeviceGray()
    let ok: Bool = pixels.withUnsafeMutableBytes { rawBuf in
        guard let base = rawBuf.baseAddress,
              let ctx = CGContext(
                  data: base,
                  width: dim,
                  height: dim,
                  bitsPerComponent: 8,
                  bytesPerRow: dim,
                  space: cs,
                  bitmapInfo: CGImageAlphaInfo.none.rawValue
              ) else {
            return false
        }
        ctx.interpolationQuality = .low
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: dim, height: dim))
        return true
    }
    return ok ? pixels : nil
}

func computeVisualDiff(
    beforePath: String,
    afterPath: String,
    thresholdPct: Double = 0.05,
    pixelDeltaThreshold: Int = 8
) -> VisualDiffResult? {
    guard let a = downsampleGrayscale64(imagePath: beforePath),
          let b = downsampleGrayscale64(imagePath: afterPath),
          a.count == b.count, !a.isEmpty else {
        return nil
    }
    var changedCount = 0
    var sumAbs = 0
    for i in 0..<a.count {
        let d = abs(Int(a[i]) - Int(b[i]))
        sumAbs += d
        if d >= pixelDeltaThreshold {
            changedCount += 1
        }
    }
    let pct = ((Double(changedCount) / Double(a.count)) * 10000.0).rounded() / 100.0
    let meanDelta = ((Double(sumAbs) / Double(a.count)) * 100.0).rounded() / 100.0
    return VisualDiffResult(
        changed: pct >= thresholdPct,
        changedPct: pct,
        meanAbsDelta: meanDelta,
        thresholdPct: thresholdPct
    )
}

func visualDiffDict(_ v: VisualDiffResult) -> [String: Any] {
    return [
        "changed": v.changed,
        "changedPct": v.changedPct,
        "meanAbsDelta": v.meanAbsDelta,
        "thresholdPct": v.thresholdPct,
        "sampleSize": "64x64",
    ]
}

// MARK: - Zero-Dependency Native macOS ImageIO Animated GIF Export (v1.9.5)

struct AnimatedGifResult {
    let filePath: String
    let byteLength: Int
    let frameCount: Int
    let width: Int
    let height: Int
    let delayMs: Int
}

func canonicalExistingDirPath(_ path: String) -> String? {
    var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
    guard Darwin.realpath(path, &resolved) != nil else { return nil }
    return String(cString: resolved)
}

func isPathStrictlyInsideDir(_ candidate: String, allowedDir: String) -> Bool {
    let prefix = allowedDir.hasSuffix("/") ? allowedDir : (allowedDir + "/")
    return candidate.hasPrefix(prefix) && candidate.count > prefix.count
}

func exportAnimatedGIF(
    framePaths: [String],
    outputPath: String?,
    delayMs: Int = 500,
    maxWidth: Int = 800
) throws -> AnimatedGifResult {
    guard framePaths.count >= 2 && framePaths.count <= 30 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: exportGifFrames requires 2..30 local image paths (got \(framePaths.count))."
        ])
    }
    let clampedDelayMs = max(100, min(5000, delayMs))
    let clampedMaxW = max(160, min(1440, maxWidth))
    let delaySec = Double(clampedDelayMs) / 1000.0
    let maxInputFileBytes: Int64 = 32 * 1024 * 1024 // 32 MiB per frame cap
    let maxTotalPixels: Int64 = 48_000_000          // cumulative pixel budget across all frames

    // Validate & canonicalize all input frames first (no symlinks, regular files, size cap)
    var canonicalInputs: [String] = []
    canonicalInputs.reserveCapacity(framePaths.count)
    for (idx, raw) in framePaths.enumerated() {
        guard !raw.isEmpty, !raw.contains("\0") else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: exportGifFrames[\(idx)] must be a non-empty file path."
            ])
        }
        let expanded = (raw as NSString).expandingTildeInPath
        guard expanded.hasPrefix("/") else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: exportGifFrames[\(idx)] must be an absolute file path."
            ])
        }
        var st = stat()
        guard Darwin.lstat(expanded, &st) == 0 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "FILE_NOT_FOUND: exportGifFrames[\(idx)] does not exist."
            ])
        }
        if (st.st_mode & S_IFMT) == S_IFLNK {
            throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                NSLocalizedDescriptionKey: "SYMLINK_REJECTED: exportGifFrames[\(idx)] must not be a symbolic link."
            ])
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_FILE: exportGifFrames[\(idx)] must be a regular file."
            ])
        }
        guard Int64(st.st_size) <= maxInputFileBytes else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "FRAME_TOO_LARGE: exportGifFrames[\(idx)] exceeds 32 MiB size budget."
            ])
        }
        let parentPath = (expanded as NSString).deletingLastPathComponent
        let baseName = (expanded as NSString).lastPathComponent
        guard let parentCanon = canonicalExistingDirPath(parentPath) else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_FILE: parent directory for exportGifFrames[\(idx)] could not be resolved."
            ])
        }
        canonicalInputs.append((parentCanon as NSString).appendingPathComponent(baseName))
    }

    // Enforce strict output directory boundary: only managed screenshotDir or NSTemporaryDirectory(),
    // .gif extension only, no symlinks, no overwrite of existing files, no same-as-input collision.
    try FileManager.default.createDirectory(at: screenshotDir, withIntermediateDirectories: true)
    var allowedOutRoots: [String] = []
    if let sc = canonicalExistingDirPath(screenshotDir.path) { allowedOutRoots.append(sc) }
    if let tc = canonicalExistingDirPath(NSTemporaryDirectory()) { allowedOutRoots.append(tc) }
    if let tmpC = canonicalExistingDirPath("/tmp") { allowedOutRoots.append(tmpC) }

    let finalOutPath: String
    let outParentCanon: String
    if let custom = outputPath, !custom.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        guard !custom.contains("\0") else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: outputPath contains NUL byte."
            ])
        }
        let expOut = (custom as NSString).expandingTildeInPath
        guard expOut.hasPrefix("/") else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: outputPath for GIF export must be an absolute path."
            ])
        }
        guard expOut.lowercased().hasSuffix(".gif") else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: GIF outputPath must end with .gif."
            ])
        }
        let rawParent = (expOut as NSString).deletingLastPathComponent
        let fileName = (expOut as NSString).lastPathComponent
        guard !fileName.isEmpty, fileName != ".", fileName != ".." else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: invalid GIF output file name."
            ])
        }
        guard let pCanon = canonicalExistingDirPath(rawParent) else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "OUTPUT_DIR_DENIED: outputPath parent directory does not exist (must be inside managed screenshot directory or temp directory)."
            ])
        }
        let candidate = (pCanon as NSString).appendingPathComponent(fileName)
        guard allowedOutRoots.contains(where: { isPathStrictlyInsideDir(candidate, allowedDir: $0) }) else {
            throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                NSLocalizedDescriptionKey: "OUTPUT_DIR_DENIED: GIF outputPath must reside inside the managed screenshots directory (\(screenshotDir.path)) or system temp directory."
            ])
        }
        var outSt = stat()
        if Darwin.lstat(candidate, &outSt) == 0 {
            if (outSt.st_mode & S_IFMT) == S_IFLNK {
                throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                    NSLocalizedDescriptionKey: "SYMLINK_REJECTED: GIF outputPath must not be a symbolic link."
                ])
            }
            throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                NSLocalizedDescriptionKey: "FILE_EXISTS: GIF outputPath already exists; refusing to overwrite existing file."
            ])
        }
        guard !canonicalInputs.contains(candidate) else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: GIF outputPath cannot equal any input frame path."
            ])
        }
        outParentCanon = pCanon
        finalOutPath = candidate
    } else {
        guard let sc = canonicalExistingDirPath(screenshotDir.path) else {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                NSLocalizedDescriptionKey: "GIF_EXPORT_FAILED: managed screenshot directory unavailable."
            ])
        }
        outParentCanon = sc
        let fname = "replay-\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(6)).gif"
        finalOutPath = (sc as NSString).appendingPathComponent(fname)
    }

    // Create a private 0700 staging subdirectory inside outParentCanon so no concurrent caller can swap
    // the temporary GIF path before non-overwriting atomic link commit.
    let stageDirPath = (outParentCanon as NSString).appendingPathComponent(".agy-gif-stage-\(UUID().uuidString.prefix(10))")
    guard Darwin.mkdir(stageDirPath, S_IRWXU) == 0 else {
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "GIF_EXPORT_FAILED: could not create private 0700 staging directory."
        ])
    }
    let tmpPath = (stageDirPath as NSString).appendingPathComponent("out.gif")
    defer {
        try? FileManager.default.removeItem(atPath: stageDirPath)
    }

    let tmpURL = URL(fileURLWithPath: tmpPath)
    guard let dest = CGImageDestinationCreateWithURL(
        tmpURL as CFURL,
        "com.compuserve.gif" as CFString,
        canonicalInputs.count,
        nil
    ) else {
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "GIF_EXPORT_FAILED: cannot create GIF image destination."
        ])
    }
    let gifFileProps: [CFString: Any] = [
        kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]
    ]
    CGImageDestinationSetProperties(dest, gifFileProps as CFDictionary)
    let frameProps: [CFString: Any] = [
        kCGImagePropertyGIFDictionary: [
            kCGImagePropertyGIFDelayTime: delaySec,
            kCGImagePropertyGIFUnclampedDelayTime: delaySec,
        ]
    ]

    let maxSourceFramePixels: Int64 = 100_000_000 // Pre-decode cap (100M px per source image)
    var totalPixels: Int64 = 0
    var firstW = 0
    var firstH = 0
    let thumbOpts: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceThumbnailMaxPixelSize: clampedMaxW,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: false,
    ]
    for (idx, inPath) in canonicalInputs.enumerated() {
        try autoreleasepool {
            let url = URL(fileURLWithPath: inPath)
            guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_IMAGE: failed to open exportGifFrames[\(idx)]."
                ])
            }
            // Enforce pre-decode source & projected output pixel budgets BEFORE allocating bitmap buffers
            guard let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
                  let srcW = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
                  let srcH = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
                  srcW > 0, srcH > 0 else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_IMAGE: unreadable pixel dimensions for exportGifFrames[\(idx)]."
                ])
            }
            let srcPixels = Int64(srcW) * Int64(srcH)
            guard srcPixels <= maxSourceFramePixels else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "GIF_PIXEL_BUDGET_EXCEEDED: exportGifFrames[\(idx)] source dimensions (\(srcW)x\(srcH)) exceed 100M pixel single-frame cap."
                ])
            }
            let maxDim = max(srcW, srcH)
            let projScale = maxDim > clampedMaxW ? (Double(clampedMaxW) / Double(maxDim)) : 1.0
            let projW = max(1, safeRoundedInt(Double(srcW) * projScale))
            let projH = max(1, safeRoundedInt(Double(srcH) * projScale))
            let projectedTotal = totalPixels + Int64(projW) * Int64(projH)
            guard projectedTotal <= maxTotalPixels else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "GIF_PIXEL_BUDGET_EXCEEDED: cumulative frames exceed 48M pixel safety cap; reduce frame count or gifMaxWidth."
                ])
            }
            // Strict thumbnail decode only (never fall back to unbounded full-resolution decode)
            guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, thumbOpts as CFDictionary) else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_IMAGE: failed to thumbnail-decode exportGifFrames[\(idx)]."
                ])
            }
            let frameImg: CGImage
            if cg.width > clampedMaxW {
                let ratio = Double(clampedMaxW) / Double(cg.width)
                let th = max(1, safeRoundedInt(Double(cg.height) * ratio))
                frameImg = resizeCGImage(cg, width: clampedMaxW, height: th)
            } else {
                frameImg = cg
            }
            totalPixels += Int64(frameImg.width) * Int64(frameImg.height)
            guard totalPixels <= maxTotalPixels else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "GIF_PIXEL_BUDGET_EXCEEDED: cumulative decoded frames exceed 48M pixel safety cap."
                ])
            }
            if idx == 0 {
                firstW = frameImg.width
                firstH = frameImg.height
            }
            CGImageDestinationAddImage(dest, frameImg, frameProps as CFDictionary)
        }
    }

    guard CGImageDestinationFinalize(dest) else {
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "GIF_EXPORT_FAILED: CGImageDestinationFinalize returned false."
        ])
    }
    _ = Darwin.chmod(tmpPath, S_IRUSR | S_IWUSR)
    // Strictly non-overwriting atomic commit via link(2) only (never fall back to overwriting rename(2))
    guard Darwin.link(tmpPath, finalOutPath) == 0 else {
        if errno == EEXIST {
            throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                NSLocalizedDescriptionKey: "FILE_EXISTS: GIF outputPath appeared concurrently; refusing to overwrite."
            ])
        }
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "GIF_EXPORT_FAILED: non-overwriting atomic commit failed (errno=\(errno))."
        ])
    }

    let attrs = try FileManager.default.attributesOfItem(atPath: finalOutPath)
    let byteLen = (attrs[.size] as? NSNumber)?.intValue ?? 0
    return AnimatedGifResult(
        filePath: finalOutPath,
        byteLength: byteLen,
        frameCount: canonicalInputs.count,
        width: firstW,
        height: firstH,
        delayMs: clampedDelayMs
    )
}
