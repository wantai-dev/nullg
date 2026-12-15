import CoreML
import Foundation
import ImageIO
import Vision

// Usage: /usr/bin/swift ocr_helper.swift <imagePath> <originX> <originY> <logicalW> <logicalH> [query] [revision] [level] [languagesCsv]
let args = CommandLine.arguments
guard args.count >= 6 else {
    fputs("Usage: ocr_helper.swift <imagePath> <originX> <originY> <logicalW> <logicalH> [query] [revision] [level] [languagesCsv]\n", stderr)
    exit(2)
}

let imgURL = URL(fileURLWithPath: args[1])
let originX = Double(args[2]) ?? 0.0
let originY = Double(args[3]) ?? 0.0
let logicalW = Double(args[4]) ?? 1.0
let logicalH = Double(args[5]) ?? 1.0
let qLower = (args.count >= 7 ? args[6] : "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
let requestedRevArg: String? = args.count >= 8 ? args[7].trimmingCharacters(in: .whitespacesAndNewlines) : nil
let requestedLevelArg = (args.count >= 9 ? args[8] : "accurate").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
let requestedLangsArg = (args.count >= 10 ? args[9] : "").trimmingCharacters(in: .whitespacesAndNewlines)
var requestedRev: Int? = nil
if let rawRev = requestedRevArg, !rawRev.isEmpty {
    guard let parsedRev = Int(rawRev),
          VNRecognizeTextRequest.supportedRevisions.contains(parsedRev) else {
        let supported = Array(VNRecognizeTextRequest.supportedRevisions).sorted().map(String.init).joined(separator: ",")
        fputs("Unsupported OCR revision '\(rawRev)' (supported: [\(supported)])\n", stderr)
        exit(4)
    }
    requestedRev = parsedRev
}
guard requestedLevelArg == "accurate" || requestedLevelArg == "fast" else {
    fputs("Unsupported OCR level '\(requestedLevelArg)' (expected 'accurate' or 'fast')\n", stderr)
    exit(5)
}

guard let src = CGImageSourceCreateWithURL(imgURL as CFURL, nil),
      let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fputs("Cannot decode image at \(args[1])\n", stderr)
    exit(3)
}

let req = VNRecognizeTextRequest()
if let rev = requestedRev {
    req.revision = rev
}
// Vision Revision 2 `.fast` drops CJK and SIGTRAPs in EspressoModelWrapper under CPU-only
// compute staging on macOS 27.2 (Build 26B123). Use `.accurate` with language correction disabled instead.
let useNativeFast = (requestedLevelArg == "fast" && req.revision >= 3)
req.recognitionLevel = useNativeFast ? .fast : .accurate
req.usesLanguageCorrection = (requestedLevelArg == "accurate")
let parsedLangs = requestedLangsArg
    .split(separator: ",")
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    .filter { !$0.isEmpty }
let preferredLangs = parsedLangs.isEmpty ? ["zh-Hans", "zh-Hant", "en-US", "ja-JP"] : parsedLangs
if let supportedLangs = try? req.supportedRecognitionLanguages() {
    let filtered = preferredLangs.filter { supportedLangs.contains($0) }
    req.recognitionLanguages = filtered.isEmpty ? ["en-US"] : filtered
} else {
    req.recognitionLanguages = preferredLangs
}

for dev in MLComputeDevice.allComputeDevices {
    if case .cpu = dev, let stages = try? req.supportedComputeStageDevices.keys {
        for stage in stages {
            req.setComputeDevice(dev, for: stage)
        }
    }
}

let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try handler.perform([req])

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

let out = try JSONSerialization.data(withJSONObject: items, options: [])
FileHandle.standardOutput.write(out)
