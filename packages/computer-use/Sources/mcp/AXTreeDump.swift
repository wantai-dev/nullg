import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct AXTreeDumpResult {
    let snapshotId: String
    let parentSnapshotId: String?
    let isSubView: Bool
    let effectiveWindowId: UInt32?
    let nodes: [[String: Any]]
    let diffRecords: [AXDiffNodeRecord]
    let visitedNodes: Int
    let truncated: Bool
    let truncationReason: String?
    let elapsedMs: Double
}

func dumpAXTree(
    app: NSRunningApplication,
    windowId: UInt32?,
    rootRef: String?,
    skeleton: Bool,
    maxDepth: Int,
    maxNodes: Int,
    maxVisited: Int,
    timeoutMs: Int,
    interactiveOnly: Bool,
    query: String?,
    titlesFilter: [String]? = nil,
    forceSubView: Bool = false,
    reqKey: String? = nil
) throws -> AXTreeDumpResult {
    try throwIfCancelled(reqKey)
    guard AXIsProcessTrusted() else {
        throw NSError(domain: "agy.computer-use", code: 30, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission not granted. Enable Antigravity in macOS System Settings -> Privacy & Security -> Accessibility."
        ])
    }

    let t0 = CFAbsoluteTimeGetCurrent()
    let deadline = t0 + Double(max(100, timeoutMs)) / 1000.0
    let appElem = makeTimedAppElement(pid: app.processIdentifier)

    var parentSnapshotId: String? = nil
    var effectiveWindowId = windowId
    let startRoots: [(element: AXUIElement, windowId: UInt32?)]
    if let rref = rootRef?.trimmingCharacters(in: .whitespacesAndNewlines), !rref.isEmpty {
        let resolved = try axSnapshotStore.resolve(
            ref: rref,
            expectedPid: app.processIdentifier,
            expectedWindowId: windowId,
            verifyFingerprint: false
        )
        parentSnapshotId = resolved.snapshot.snapshotId
        let ownedWid = resolved.entry.windowId ?? resolved.snapshot.windowId
        effectiveWindowId = effectiveWindowId ?? ownedWid
        startRoots = [(resolved.entry.element, ownedWid)]
    } else {
        startRoots = try resolveTargetAXWindows(appElem: appElem, windowId: windowId)
    }

    var rawItems: [(entry: [String: Any], elem: AXUIElement, wid: UInt32?, role: String, title: String, desc: String)] = []
    let qLower = query?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let titleNeedles = (titlesFilter ?? [])
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
        .filter { !$0.isEmpty }
    let isSubView = forceSubView || !qLower.isEmpty || !titleNeedles.isEmpty || parentSnapshotId != nil || skeleton
    var visited = 0
    var truncated = false
    var truncationReason: String? = nil

    func checkBudget() throws -> Bool {
        if (visited & 7) == 0 {
            try throwIfCancelled(reqKey)
        }
        if rawItems.count >= maxNodes {
            truncated = true
            truncationReason = truncationReason ?? "maxNodes"
            return false
        }
        if visited >= maxVisited {
            truncated = true
            truncationReason = truncationReason ?? "maxVisited"
            return false
        }
        if (visited & 7) == 0 && CFAbsoluteTimeGetCurrent() >= deadline {
            truncated = true
            truncationReason = truncationReason ?? "timeoutMs"
            return false
        }
        return true
    }

    let maxRawDepth = max(48, maxDepth * 4)

    func walk(_ elem: AXUIElement, depth: Int, rawDepth: Int, inWebArea: Bool, ownerWid: UInt32?) throws {
        if depth > maxDepth || rawDepth > maxRawDepth { return }
        if !(try checkBudget()) { return }
        visited += 1
        applyAXMessagingTimeout(elem)

        if skeleton {
            let role: String = axAttr(elem, kAXRoleAttribute as String) ?? ""
            let isDrillRoot = (rawDepth == 0 && parentSnapshotId != nil)
            let isContainer = skeletonContainerAXRoles.contains(role) || rawDepth == 0
            let isOpaqueContainer = skeletonOpaqueContainerAXRoles.contains(role) && !isDrillRoot
            let isKnownLeaf = skeletonLeafAXRoles.contains(role) && !isDrillRoot
            let isWrapperRole = (role == "AXGroup" || role == "AXGenericElement")
            let shouldDescend = (depth < maxDepth || (depth >= 1 && isWrapperRole)) && rawDepth < maxRawDepth && !isOpaqueContainer && !isKnownLeaf && !(role == "AXSplitter" && !isDrillRoot)
            let childrenOpt: [AXUIElement]? = shouldDescend ? axAttr(elem, kAXChildrenAttribute as String) : nil
            let isPassThrough = (depth >= 1 && isWrapperRole && (childrenOpt?.count ?? 0) == 1)

            if isContainer {
                let attrs = axContainerAttrs(elem)
                let title = attrs.title
                let desc = attrs.desc
                let childCount = childrenOpt?.count ?? axChildCount(elem)
                let labelJoined = [title, desc].filter { !$0.isEmpty }.joined(separator: " | ")
                let roleLower = role.lowercased()
                let labelLower = labelJoined.lowercased()
                let matchesQuery = (qLower.isEmpty || roleLower.contains(qLower) || labelLower.contains(qLower))
                    && (titleNeedles.isEmpty || titleNeedles.contains { roleLower.contains($0) || labelLower.contains($0) })
                let skipNoiseWrapper = isPassThrough && labelJoined.isEmpty && qLower.isEmpty && titleNeedles.isEmpty
                if !skipNoiseWrapper && matchesQuery && (childCount > 0 || !labelJoined.isEmpty || rawDepth == 0) {
                    var entry: [String: Any] = [
                        "depth": depth,
                        "role": role,
                        "childCount": childCount,
                    ]
                    if isOpaqueContainer && childCount > 0 {
                        entry["pruned"] = true
                    }
                    if let wid = ownerWid { entry["windowId"] = wid }
                    if !title.isEmpty { entry["title"] = String(title.prefix(160)) }
                    if !desc.isEmpty { entry["description"] = String(desc.prefix(160)) }
                    if let rect = attrs.frame, rect.width > 1 && rect.height > 1 {
                        entry["bounds"] = [
                            "x": safeRoundedInt(rect.origin.x),
                            "y": safeRoundedInt(rect.origin.y),
                            "width": safeRoundedInt(rect.width),
                            "height": safeRoundedInt(rect.height),
                        ]
                    }
                    rawItems.append((entry, elem, ownerWid, role, title, desc))
                }
            }
            if shouldDescend, let children = childrenOpt, try checkBudget() {
                let nextDepth = isPassThrough ? depth : (depth + 1)
                if nextDepth <= maxDepth {
                    for child in children {
                        try walk(child, depth: nextDepth, rawDepth: rawDepth + 1, inWebArea: inWebArea || role == "AXWebArea", ownerWid: ownerWid)
                        if truncated { break }
                    }
                }
            }
            return
        }

        let wantChildren = rawDepth < maxRawDepth
        let role: String
        let childrenOpt: [AXUIElement]?
        let batchedFull: AXBatchedFullNode?
        if interactiveOnly {
            let light = axNodeLightAttrs(elem, includeChildren: wantChildren)
            role = light.role
            childrenOpt = light.children
            batchedFull = nil
        } else {
            let full = axNodeFullAttrs(elem, includeChildren: wantChildren, maxValueLen: 120)
            role = full.role
            childrenOpt = full.children
            batchedFull = full
        }

        let nowInWebArea = inWebArea || role == "AXWebArea"
        let isInteractive = interactiveAXRoles.contains(role)
        let shouldInspect = !interactiveOnly || isInteractive || role == "AXWindow"
        var hasInterestingContent = false

        if shouldInspect {
            let info = batchedFull ?? axNodeFullAttrs(elem, includeChildren: false, maxValueLen: 120)
            let title = info.title
            let desc = info.desc
            let valueStr = info.value

            let labelJoined = [title, desc, valueStr].filter { !$0.isEmpty }.joined(separator: " | ")
            hasInterestingContent = interactiveOnly
                ? isInteractive
                : (!labelJoined.isEmpty || isInteractive || role == "AXWindow")

            let roleLower = role.lowercased()
            let labelLower = labelJoined.lowercased()
            let matchesQuery = (qLower.isEmpty || roleLower.contains(qLower) || labelLower.contains(qLower))
                && (titleNeedles.isEmpty || titleNeedles.contains { roleLower.contains($0) || labelLower.contains($0) })

            if hasInterestingContent && matchesQuery {
                if let rect = info.frame, rect.width > 1 && rect.height > 1 {
                    let subrole = info.subrole
                    var entry: [String: Any] = [
                        "depth": depth,
                        "role": role,
                        "centerX": safeRoundedInt(rect.midX),
                        "centerY": safeRoundedInt(rect.midY),
                        "bounds": [
                            "x": safeRoundedInt(rect.origin.x),
                            "y": safeRoundedInt(rect.origin.y),
                            "width": safeRoundedInt(rect.width),
                            "height": safeRoundedInt(rect.height),
                        ],
                    ]
                    if let wid = ownerWid { entry["windowId"] = wid }
                    if !subrole.isEmpty { entry["subrole"] = subrole }
                    if !title.isEmpty { entry["title"] = String(title.prefix(160)) }
                    if !desc.isEmpty { entry["description"] = String(desc.prefix(160)) }
                    if !valueStr.isEmpty { entry["value"] = valueStr }
                    rawItems.append((entry, elem, ownerWid, role, title, desc))
                }
            }
        }

        if let children = childrenOpt, !children.isEmpty, rawDepth < maxRawDepth, try checkBudget() {
            let isWrapperRole = (role == "AXGroup" || role == "AXGenericElement")
            let isTransparentWrapper = (depth >= 1 && isWrapperRole) && (children.count == 1 || (nowInWebArea && !hasInterestingContent))
            let nextDepth = isTransparentWrapper ? depth : (depth + 1)
            if nextDepth <= maxDepth {
                for child in children {
                    try walk(child, depth: nextDepth, rawDepth: rawDepth + 1, inWebArea: nowInWebArea, ownerWid: ownerWid)
                    if truncated { break }
                }
            }
        }
    }

    for tw in startRoots {
        try walk(tw.element, depth: 0, rawDepth: 0, inWebArea: false, ownerWid: tw.windowId)
        if truncated { break }
    }

    var snapEntries: [String: AXSnapshotEntry] = [:]
    snapEntries.reserveCapacity(rawItems.count)
    for (idx, item) in rawItems.enumerated() {
        let localId = "e\(idx + 1)"
        snapEntries[localId] = AXSnapshotEntry(
            element: item.elem,
            windowId: item.wid,
            role: item.role,
            title: item.title,
            description: item.desc
        )
    }

    let snapshotId = axSnapshotStore.createSnapshot(
        pid: app.processIdentifier,
        bundleId: app.bundleIdentifier ?? "",
        appName: app.localizedName ?? "",
        windowId: effectiveWindowId,
        isSubView: isSubView,
        parentSnapshotId: parentSnapshotId,
        entries: snapEntries
    )

    var nodes: [[String: Any]] = []
    nodes.reserveCapacity(rawItems.count)
    for (idx, item) in rawItems.enumerated() {
        var entry = item.entry
        entry["ref"] = "@\(snapshotId):e\(idx + 1)"
        nodes.append(entry)
    }

    let diffRecords = buildAXDiffRecords(rawItems: rawItems, nodes: nodes)
    let elapsedMs = roundMs((CFAbsoluteTimeGetCurrent() - t0) * 1000.0)
    return AXTreeDumpResult(
        snapshotId: snapshotId,
        parentSnapshotId: parentSnapshotId,
        isSubView: isSubView,
        effectiveWindowId: effectiveWindowId,
        nodes: nodes,
        diffRecords: diffRecords,
        visitedNodes: visited,
        truncated: truncated,
        truncationReason: truncationReason,
        elapsedMs: elapsedMs
    )
}
