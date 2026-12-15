import CoreGraphics
import Foundation

// MARK: - Display & Window Helpers (Quartz Top-Left Logical Point Space)

struct DisplayInfo: Codable {
    let displayId: UInt32
    let isMain: Bool
    let originX: Double
    let originY: Double
    let widthPoints: Double
    let heightPoints: Double
    let pixelWidth: Int
    let pixelHeight: Int
    let scaleFactor: Double
}

func getDisplays() -> [DisplayInfo] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    guard count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    let mainId = CGMainDisplayID()

    return ids.prefix(Int(count)).map { id in
        let bounds = CGDisplayBounds(id)
        let mode = CGDisplayCopyDisplayMode(id)
        let pxW = mode?.pixelWidth ?? Int(bounds.width)
        let pxH = mode?.pixelHeight ?? Int(bounds.height)
        let scale = bounds.width > 0 ? Double(pxW) / Double(bounds.width) : 1.0
        return DisplayInfo(
            displayId: id,
            isMain: id == mainId,
            originX: Double(bounds.origin.x),
            originY: Double(bounds.origin.y),
            widthPoints: Double(bounds.width),
            heightPoints: Double(bounds.height),
            pixelWidth: pxW,
            pixelHeight: pxH,
            scaleFactor: (scale * 100).rounded() / 100
        )
    }
}

func listOnScreenWindows(appFilter: String?, includeOffscreen: Bool = false) -> [[String: Any]] {
    let listOpts: CGWindowListOption = includeOffscreen
        ? [.excludeDesktopElements]
        : [.optionOnScreenOnly, .excludeDesktopElements]
    guard let infoList = CGWindowListCopyWindowInfo(listOpts, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var onScreenIds: Set<UInt32> = []
    if includeOffscreen,
       let visList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        onScreenIds.reserveCapacity(visList.count)
        for v in visList {
            if let wid = v[kCGWindowNumber as String] as? UInt32 {
                onScreenIds.insert(wid)
            }
        }
    }
    let filterLower = appFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    var results: [[String: Any]] = []

    for item in infoList {
        let layer = item[kCGWindowLayer as String] as? Int ?? 0
        if includeOffscreen {
            // Normal windows (layer 0) and visible modal panels / sheets / alerts (layer 8)
            if layer != 0 && layer != 8 { continue }
        } else {
            if layer != 0 { continue } // Normal application windows live on layer 0
        }
        let ownerName = item[kCGWindowOwnerName as String] as? String ?? ""
        let title = item[kCGWindowName as String] as? String ?? ""
        if !filterLower.isEmpty {
            if !ownerName.lowercased().contains(filterLower) && !title.lowercased().contains(filterLower) {
                continue
            }
        }
        let pid = item[kCGWindowOwnerPID as String] as? Int32 ?? 0
        let winId = item[kCGWindowNumber as String] as? UInt32 ?? 0
        var rect = CGRect.zero
        if let boundsDict = item[kCGWindowBounds as String] as? NSDictionary {
            CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)
        }
        if layer == 8 {
            if rect.width < 80 || rect.height < 40 { continue }
        } else if rect.width < 20 || rect.height < 20 {
            continue
        }

        var row: [String: Any] = [
            "windowId": winId,
            "pid": pid,
            "appName": ownerName,
            "title": title,
            "bounds": [
                "x": safeRoundedInt(rect.origin.x),
                "y": safeRoundedInt(rect.origin.y),
                "width": safeRoundedInt(rect.width),
                "height": safeRoundedInt(rect.height),
            ],
        ]
        if includeOffscreen {
            row["onScreen"] = onScreenIds.contains(winId)
            row["layer"] = layer
        }
        results.append(row)
    }
    return results
}

func findWindowBoundsAndPid(windowId: UInt32) -> (rect: CGRect, pid: Int32)? {
    guard let infoList = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId)) as? [[String: Any]],
          let first = infoList.first,
          let boundsDict = first[kCGWindowBounds as String] as? NSDictionary else {
        return nil
    }
    var rect = CGRect.zero
    guard CGRectMakeWithDictionaryRepresentation(boundsDict, &rect) else {
        return nil
    }
    let pid = (first[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
    return (rect, pid)
}

func findWindowBounds(windowId: UInt32) -> CGRect? {
    return findWindowBoundsAndPid(windowId: windowId)?.rect
}
