import ApplicationServices
import Foundation

// MARK: - Compact AX Tree Formatting & Fail-Closed Incremental Diff (v1.7.0)

let maxAXBaselineEntryBytes = 512 * 1024
let maxAXTotalBaselineBytes = 4 * 1024 * 1024

struct AXDiffNodeRecord {
    let localId: String
    let element: AXUIElement
    let depth: Int
    let windowId: UInt32?
    let role: String
    let subrole: String
    let title: String
    let description: String
    let value: String
    let childCount: Int?
    let pruned: Bool
    let centerX: Int?
    let centerY: Int?
    let boundsTuple: String // "x,y,w,h" or ""
    let entry: [String: Any]

    var signature: String {
        let widStr = windowId.map(String.init) ?? ""
        return "\(widStr)|\(depth)|\(role)|\(subrole)|\(title)|\(description)"
    }
}

struct AXDiffBaseline {
    let snapshotId: String
    let scopeSignature: String
    let records: [AXDiffNodeRecord]
    let approxBytes: Int
}

private func quoteCompact(_ raw: String, maxLen: Int = 96) -> String {
    let collapsed = raw
        .replacingOccurrences(of: "\r", with: " ")
        .replacingOccurrences(of: "\n", with: " ")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let clipped = collapsed.count > maxLen ? String(collapsed.prefix(maxLen)) + "…" : collapsed
    let escaped = clipped
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
    return "\"\(escaped)\""
}

func formatCompactAXNodeLine(_ entry: [String: Any]) -> String {
    let depth = (entry["depth"] as? Int) ?? 0
    let indent = depth > 0 ? String(repeating: "  ", count: min(depth, 16)) : ""
    let ref = (entry["ref"] as? String) ?? ""
    let role = (entry["role"] as? String) ?? "AXUnknown"
    let subrole = (entry["subrole"] as? String) ?? ""
    let roleTag = subrole.isEmpty ? role : "\(role):\(subrole)"
    var parts: [String] = ["\(indent)\(ref) \(roleTag)"]
    if let title = entry["title"] as? String, !title.isEmpty {
        parts.append(quoteCompact(title))
    }
    if let desc = entry["description"] as? String, !desc.isEmpty, desc != (entry["title"] as? String) {
        parts.append("desc=\(quoteCompact(desc))")
    }
    if let val = entry["value"] as? String, !val.isEmpty {
        parts.append("val=\(quoteCompact(val, maxLen: 80))")
    }
    if let cc = entry["childCount"] as? Int {
        let pruned = (entry["pruned"] as? Bool) == true
        parts.append(pruned ? "children=\(cc)[pruned]" : "children=\(cc)")
    }
    if let cx = entry["centerX"] as? Int, let cy = entry["centerY"] as? Int {
        parts.append("(\(cx),\(cy))")
    } else if let b = entry["bounds"] as? [String: Any],
              let bx = b["x"] as? Int, let by = b["y"] as? Int,
              let bw = b["width"] as? Int, let bh = b["height"] as? Int {
        parts.append("[\(bx),\(by) \(bw)x\(bh)]")
    }
    return parts.joined(separator: " ")
}

func formatCompactAXTree(_ nodes: [[String: Any]]) -> String {
    return nodes.map(formatCompactAXNodeLine).joined(separator: "\n")
}

func serializedJSONByteLength(_ obj: Any) -> Int? {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) else {
        return nil
    }
    return data.count
}

func buildAXDiffRecords(
    rawItems: [(entry: [String: Any], elem: AXUIElement, wid: UInt32?, role: String, title: String, desc: String)],
    nodes: [[String: Any]]
) -> [AXDiffNodeRecord] {
    var out: [AXDiffNodeRecord] = []
    out.reserveCapacity(rawItems.count)
    for (idx, item) in rawItems.enumerated() {
        let node = idx < nodes.count ? nodes[idx] : item.entry
        let boundsTuple: String
        if let b = node["bounds"] as? [String: Any],
           let bx = b["x"] as? Int, let by = b["y"] as? Int,
           let bw = b["width"] as? Int, let bh = b["height"] as? Int {
            boundsTuple = "\(bx),\(by),\(bw),\(bh)"
        } else {
            boundsTuple = ""
        }
        out.append(AXDiffNodeRecord(
            localId: "e\(idx + 1)",
            element: item.elem,
            depth: (node["depth"] as? Int) ?? 0,
            windowId: item.wid,
            role: item.role,
            subrole: (node["subrole"] as? String) ?? "",
            title: (node["title"] as? String) ?? "",
            description: (node["description"] as? String) ?? "",
            value: (node["value"] as? String) ?? "",
            childCount: node["childCount"] as? Int,
            pruned: (node["pruned"] as? Bool) == true,
            centerX: node["centerX"] as? Int,
            centerY: node["centerY"] as? Int,
            boundsTuple: boundsTuple,
            entry: node
        ))
    }
    return out
}

func makeAXScopeSignature(
    pid: Int32,
    windowId: UInt32?,
    rootRef: String?,
    skeleton: Bool,
    interactiveOnly: Bool,
    query: String?,
    titlesFilter: [String]? = nil,
    maxDepth: Int,
    maxNodes: Int,
    maxVisited: Int,
    format: String
) -> String {
    let q = (query ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let ts = (titlesFilter ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }.filter { !$0.isEmpty }.joined(separator: ",")
    let r = (rootRef ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return "pid=\(pid)|wid=\(windowId.map(String.init) ?? "all")|root=\(r)|skel=\(skeleton ? 1 : 0)|inter=\(interactiveOnly ? 1 : 0)|q=\(q)|ts=\(ts)|d=\(maxDepth)|n=\(maxNodes)|v=\(maxVisited)|fmt=\(format)"
}

/// Fail-closed incremental AX diff. Returns an incremental payload dictionary ONLY when
/// identity matching is unambiguous and serialized JSON byte length is strictly smaller than fullPayload.
func applyAXSnapshotDiff(
    sinceParam: String,
    scopeSignature: String,
    newSnapshotId: String,
    newRecords: [AXDiffNodeRecord],
    baseBaseline: AXDiffBaseline?,
    baseLookupReason: String?,
    format: String,
    fullPayload: [String: Any]
) -> [String: Any] {
    func fallback(_ reason: String) -> [String: Any] {
        var out = fullPayload
        out["diffMode"] = "full_fallback"
        out["diffFallbackReason"] = reason
        if let base = baseBaseline {
            out["baseSnapshotId"] = base.snapshotId
        }
        return out
    }

    guard let base = baseBaseline else {
        return fallback(baseLookupReason ?? (sinceParam == "latest" ? "no_baseline" : "baseline_not_found"))
    }
    guard base.scopeSignature == scopeSignature else {
        return fallback("scope_mismatch")
    }

    let oldRecs = base.records
    var matchedOldForNew = [Int?](repeating: nil, count: newRecords.count)
    var usedOld = [Bool](repeating: false, count: oldRecs.count)

    // Pass 1: exact in-process CFEqual match on AXUIElement (zero Mach IPC)
    var oldByHash: [Int: [Int]] = [:]
    oldByHash.reserveCapacity(oldRecs.count)
    for (oi, rec) in oldRecs.enumerated() {
        let h = Int(bitPattern: CFHash(rec.element))
        oldByHash[h, default: []].append(oi)
    }

    var cfCandidateCounts = [Int](repeating: 0, count: oldRecs.count)
    var cfTentative = [Int?](repeating: nil, count: newRecords.count)
    var cfAmbiguous = false
    for (ni, nRec) in newRecords.enumerated() {
        let h = Int(bitPattern: CFHash(nRec.element))
        guard let bucket = oldByHash[h] else { continue }
        var hits: [Int] = []
        for oi in bucket where CFEqual(oldRecs[oi].element, nRec.element) {
            hits.append(oi)
        }
        if hits.count > 1 {
            cfAmbiguous = true
            break
        }
        if hits.count == 1 {
            let oi = hits[0]
            cfCandidateCounts[oi] += 1
            if cfCandidateCounts[oi] > 1 {
                cfAmbiguous = true
                break
            }
            cfTentative[ni] = oi
        }
    }
    var identityMode = "cf_equal"
    if !cfAmbiguous {
        for ni in 0..<newRecords.count {
            if let oi = cfTentative[ni] {
                matchedOldForNew[ni] = oi
                usedOld[oi] = true
            }
        }
    } else {
        identityMode = "unique_signature"
    }

    // Pass 2: match remaining unmatched records strictly by unique structural signature
    var unmatchedOldSig: [String: [Int]] = [:]
    for (oi, oRec) in oldRecs.enumerated() where !usedOld[oi] {
        unmatchedOldSig[oRec.signature, default: []].append(oi)
    }
    var unmatchedNewSig: [String: [Int]] = [:]
    for (ni, nRec) in newRecords.enumerated() where matchedOldForNew[ni] == nil {
        unmatchedNewSig[nRec.signature, default: []].append(ni)
    }
    for (sig, nIdxs) in unmatchedNewSig {
        guard let oIdxs = unmatchedOldSig[sig] else { continue }
        if nIdxs.count > 1 || oIdxs.count > 1 {
            return fallback("ambiguous_node_identity")
        }
        let ni = nIdxs[0]
        let oi = oIdxs[0]
        matchedOldForNew[ni] = oi
        usedOld[oi] = true
        if identityMode == "cf_equal" {
            identityMode = "cf_equal+unique_signature"
        }
    }

    var added: [Any] = []
    var changed: [[String: Any]] = []
    var refShifts: [[String]] = []
    var unchangedCount = 0

    for (ni, nRec) in newRecords.enumerated() {
        guard let oi = matchedOldForNew[ni] else {
            added.append(format == "compact" ? formatCompactAXNodeLine(nRec.entry) : nRec.entry)
            continue
        }
        let oRec = oldRecs[oi]
        if oRec.localId != nRec.localId {
            refShifts.append([oRec.localId, nRec.localId])
        }
        var delta: [String: Any] = [:]
        if oRec.depth != nRec.depth { delta["depth"] = nRec.depth }
        if oRec.role != nRec.role { delta["role"] = nRec.role }
        if oRec.subrole != nRec.subrole { delta["subrole"] = nRec.subrole }
        if oRec.title != nRec.title { delta["title"] = nRec.title }
        if oRec.description != nRec.description { delta["description"] = nRec.description }
        if oRec.value != nRec.value { delta["value"] = nRec.value }
        if oRec.childCount != nRec.childCount { delta["childCount"] = nRec.childCount ?? NSNull() }
        if oRec.pruned != nRec.pruned { delta["pruned"] = nRec.pruned }
        if oRec.boundsTuple != nRec.boundsTuple { delta["bounds"] = nRec.entry["bounds"] ?? NSNull() }
        if oRec.centerX != nRec.centerX { delta["centerX"] = nRec.centerX ?? NSNull() }
        if oRec.centerY != nRec.centerY { delta["centerY"] = nRec.centerY ?? NSNull() }

        if delta.isEmpty {
            unchangedCount += 1
        } else {
            changed.append([
                "ref": "@\(newSnapshotId):\(nRec.localId)",
                "prevRef": "@\(base.snapshotId):\(oRec.localId)",
                "changes": delta,
            ])
        }
    }

    var removed: [String] = []
    for (oi, oRec) in oldRecs.enumerated() where !usedOld[oi] {
        removed.append("@\(base.snapshotId):\(oRec.localId)")
    }

    let isUnchanged = added.isEmpty && removed.isEmpty && changed.isEmpty && refShifts.isEmpty

    // Build incremental payload preserving authoritative contentSecurity & top-level metadata from fullPayload
    var diffPayload = fullPayload
    diffPayload.removeValue(forKey: "nodes")
    diffPayload.removeValue(forKey: "tree")
    diffPayload["diffMode"] = "incremental"
    diffPayload["baseSnapshotId"] = base.snapshotId
    diffPayload["identityMode"] = identityMode
    diffPayload["unchanged"] = isUnchanged
    diffPayload["unchangedCount"] = unchangedCount
    diffPayload["refShiftCount"] = refShifts.count
    diffPayload["added"] = added
    diffPayload["changed"] = changed
    diffPayload["removed"] = removed
    if !refShifts.isEmpty {
        diffPayload["refShifts"] = refShifts
    } else if unchangedCount > 0 {
        diffPayload["refMapping"] = "identical_indices"
    }

    guard let fullBytes = serializedJSONByteLength(fullPayload),
          let diffBytes = serializedJSONByteLength(diffPayload),
          diffBytes < fullBytes else {
        return fallback("diff_not_smaller")
    }
    diffPayload["fullBytes"] = fullBytes
    diffPayload["diffBytes"] = diffBytes
    // Re-check strict byte gate AFTER attaching fullBytes/diffBytes metadata
    guard let finalDiffBytes = serializedJSONByteLength(diffPayload),
          finalDiffBytes < fullBytes else {
        return fallback("diff_not_smaller")
    }
    return diffPayload
}
