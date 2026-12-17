import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO

func matchRank(title: String, desc: String, qRaw: String, qLower: String, exactOnly: Bool) -> (rank: Int, label: String)? {
    let tTrim = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let dTrim = desc.trimmingCharacters(in: .whitespacesAndNewlines)
    if tTrim == qRaw || dTrim == qRaw {
        return (0, "exact")
    }
    let tLower = tTrim.lowercased()
    let dLower = dTrim.lowercased()
    if tLower == qLower || dLower == qLower {
        return (1, "exact_ci")
    }
    if exactOnly {
        return nil
    }
    if tLower.hasPrefix(qLower) || dLower.hasPrefix(qLower) {
        return (2, "prefix")
    }
    if tLower.contains(qLower) || dLower.contains(qLower) {
        return (3, "contains")
    }
    return nil
}

func pressAXRef(
    rawRef: String,
    expectedPid: Int32?,
    expectedWindowId: UInt32?,
    confirmSensitive: Bool = false,
    skipFingerprintCheck: Bool = false,
    reqKey: String? = nil
) throws -> [String: Any] {
    try throwIfCancelled(reqKey)
    if isScreenLocked() {
        throw NSError(domain: "agy.computer-use", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "macOS screen is currently locked (CGSSessionScreenIsLocked=1). Ask the user to unlock the Mac screen before invoking UI actions."
        ])
    }
    guard AXIsProcessTrusted() else {
        throw NSError(domain: "agy.computer-use", code: 30, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission not granted. Enable Antigravity in macOS System Settings -> Privacy & Security -> Accessibility."
        ])
    }
    let resolved = try axSnapshotStore.resolve(
        ref: rawRef,
        expectedPid: expectedPid,
        expectedWindowId: expectedWindowId,
        verifyFingerprint: !skipFingerprintCheck
    )
    // Combine cached snapshot label with live AX attributes so async-filled labels or skipFingerprintCheck cannot bypass confirmKeywords.
    let fp = axFingerprintAttrs(resolved.entry.element)
    let liveFpVal = (fp.title.isEmpty && fp.desc.isEmpty)
        ? readAXValueString(resolved.entry.element, maxLen: 120)
        : ""
    let labelForPolicy = [resolved.entry.title, resolved.entry.description, fp.title, fp.desc, liveFpVal]
        .filter { !$0.isEmpty }
        .joined(separator: " ")
    guard let liveProc = NSRunningApplication(processIdentifier: resolved.snapshot.pid), !liveProc.isTerminated else {
        throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
            NSLocalizedDescriptionKey: "STALE_REF: owning process pid=\(resolved.snapshot.pid) for ref '\(resolved.normalizedRef)' is no longer running."
        ])
    }
    let currentProcBid = (liveProc.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !resolved.snapshot.bundleId.isEmpty && !currentProcBid.isEmpty && currentProcBid.lowercased() != resolved.snapshot.bundleId.lowercased() {
        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
            NSLocalizedDescriptionKey: "TARGET_MISMATCH: pid=\(resolved.snapshot.pid) now belongs to '\(currentProcBid)', not snapshot bundleId '\(resolved.snapshot.bundleId)'."
        ])
    }
    if let expWid = expectedWindowId {
        guard let info = findWindowBoundsAndPid(windowId: expWid), info.pid > 0 else {
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: windowId=\(expWid) not found on screen. Call desktop_list_windows first."
            ])
        }
        if info.pid != resolved.snapshot.pid {
            throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                NSLocalizedDescriptionKey: "TARGET_MISMATCH: windowId=\(expWid) belongs to pid=\(info.pid), not ref snapshot pid=\(resolved.snapshot.pid)."
            ])
        }
    }
    let liveBid = currentProcBid.isEmpty ? resolved.snapshot.bundleId : currentProcBid
    try enforceWritePolicy(bundleId: liveBid, appName: liveProc.localizedName ?? resolved.snapshot.appName, targetLabel: labelForPolicy, confirmSensitive: confirmSensitive, kind: .click)

    let err = AXUIElementPerformAction(resolved.entry.element, kAXPressAction as CFString)
    guard err == .success else {
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "AXPress failed for ref '\(resolved.normalizedRef)' with AXError code \(err.rawValue). The UI element may be stale; call desktop_ax_tree again."
        ])
    }
    var info: [String: Any] = [
        "ok": true,
        "ref": resolved.normalizedRef,
        "snapshotId": resolved.snapshot.snapshotId,
        "pid": resolved.snapshot.pid,
        "appName": resolved.snapshot.appName,
        "role": resolved.entry.role,
        "title": resolved.entry.title,
        "description": resolved.entry.description,
        "matchType": "ref",
    ]
    if let wid = resolved.entry.windowId ?? resolved.snapshot.windowId {
        info["windowId"] = wid
    }
    return info
}

func parseTitleMatchers(
    title: String?,
    titles: [String]?,
    titleRegex: String?
) throws -> (queries: [String], regex: NSRegularExpression?, displayLabel: String) {
    var queries: [String] = []
    if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
        queries.append(t)
    }
    if let list = titles {
        if list.count > 16 {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: 'titles' exceeds hard cap of 16 aliases."
            ])
        }
        for item in list {
            let trimmed = item.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && !queries.contains(trimmed) {
                queries.append(trimmed)
            }
        }
    }
    var compiledRegex: NSRegularExpression? = nil
    if let rawRx = titleRegex?.trimmingCharacters(in: .whitespacesAndNewlines), !rawRx.isEmpty {
        if rawRx.count > 128 {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: 'titleRegex' exceeds 128 characters."
            ])
        }
        do {
            compiledRegex = try NSRegularExpression(pattern: rawRx, options: [.caseInsensitive])
        } catch {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: malformed 'titleRegex' (\(error.localizedDescription))."
            ])
        }
    }
    let display = !queries.isEmpty
        ? queries.joined(separator: " | ")
        : (titleRegex?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
    return (queries, compiledRegex, display)
}

func matchRankMulti(
    title: String,
    desc: String,
    queries: [String],
    regex: NSRegularExpression?,
    exactOnly: Bool
) -> (rank: Int, label: String)? {
    var best: (rank: Int, label: String)? = nil
    for (idx, qRaw) in queries.enumerated() {
        let qLower = qRaw.lowercased()
        if let hit = matchRank(title: title, desc: desc, qRaw: qRaw, qLower: qLower, exactOnly: exactOnly) {
            let combined = hit.rank * 100 + idx
            if best == nil || combined < best!.rank {
                best = (combined, hit.label)
            }
        }
    }
    if best == nil, let rx = regex {
        let tTrim = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let dTrim = desc.trimmingCharacters(in: .whitespacesAndNewlines)
        let tMatch = !tTrim.isEmpty && rx.firstMatch(in: tTrim, range: NSRange(tTrim.startIndex..<tTrim.endIndex, in: tTrim)) != nil
        let dMatch = !dTrim.isEmpty && rx.firstMatch(in: dTrim, range: NSRange(dTrim.startIndex..<dTrim.endIndex, in: dTrim)) != nil
        if tMatch || dMatch {
            best = (400, "regex")
        }
    }
    return best
}

func findAXElementByTitle(
    app: NSRunningApplication,
    windowId: UInt32?,
    roleFilter: String?,
    titleQuery: String = "",
    titleQueries: [String]? = nil,
    titleRegex: NSRegularExpression? = nil,
    exactOnly: Bool,
    requirePressAction: Bool,
    maxDepth: Int = 24,
    maxVisited: Int = 3500,
    timeoutMs: Int = 1500,
    reqKey: String? = nil
) throws -> (element: AXUIElement, windowId: UInt32?, role: String, title: String, description: String, matchType: String)? {
    let appElem = makeTimedAppElement(pid: app.processIdentifier)
    let targetWindows = try resolveTargetAXWindows(appElem: appElem, windowId: windowId)
    var queries: [String] = []
    if let list = titleQueries, !list.isEmpty {
        queries = list.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    } else {
        let qRaw = titleQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !qRaw.isEmpty { queries = [qRaw] }
    }
    if queries.isEmpty && titleRegex == nil { return nil }
    let rLower = roleFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

    var best: (element: AXUIElement, windowId: UInt32?, role: String, title: String, description: String, matchType: String)? = nil
    var bestRank = Int.max
    var visited = 0
    let maxRawDepth = max(48, maxDepth * 2)
    let deadline = CFAbsoluteTimeGetCurrent() + Double(max(100, timeoutMs)) / 1000.0

    func search(_ elem: AXUIElement, depth: Int, rawDepth: Int, inWebArea: Bool, ownerWid: UInt32?) throws {
        if bestRank == 0 || depth > maxDepth || rawDepth > maxRawDepth || visited >= maxVisited { return }
        visited += 1
        if (visited & 7) == 0 {
            try throwIfCancelled(reqKey)
            if CFAbsoluteTimeGetCurrent() >= deadline { return }
        }
        applyAXMessagingTimeout(elem)
        let wantChildren = rawDepth < maxRawDepth
        let info = axSearchAttrs(elem, includeChildren: wantChildren)
        let role = info.role
        let nowInWebArea = inWebArea || role == "AXWebArea"
        let roleOk = rLower.isEmpty || role.lowercased() == rLower

        if roleOk {
            let title = info.title
            let desc = info.desc
            if let hit = matchRankMulti(title: title, desc: desc, queries: queries, regex: titleRegex, exactOnly: exactOnly),
               hit.rank < bestRank {
                var actionOk = true
                if requirePressAction {
                    var actionsRef: CFArray?
                    if AXUIElementCopyActionNames(elem, &actionsRef) == .success,
                       let actions = actionsRef as? [String],
                       actions.contains(kAXPressAction as String) {
                        actionOk = true
                    } else {
                        actionOk = false
                    }
                }
                if actionOk {
                    best = (elem, ownerWid, role, title, desc, hit.label)
                    bestRank = hit.rank
                    if bestRank == 0 { return }
                }
            }
        }
        if let children = info.children, !children.isEmpty, rawDepth < maxRawDepth {
            let isWrapperRole = (role == "AXGroup" || role == "AXGenericElement")
            let isTransparentWrapper = (depth >= 1 && isWrapperRole) && (children.count == 1 || (nowInWebArea && info.title.isEmpty && info.desc.isEmpty))
            let nextDepth = isTransparentWrapper ? depth : (depth + 1)
            if nextDepth <= maxDepth {
                for child in children {
                    try search(child, depth: nextDepth, rawDepth: rawDepth + 1, inWebArea: nowInWebArea, ownerWid: ownerWid)
                    if bestRank == 0 || visited >= maxVisited { return }
                }
            }
        }
    }

    for tw in targetWindows {
        try search(tw.element, depth: 0, rawDepth: 0, inWebArea: false, ownerWid: tw.windowId)
        if bestRank == 0 || visited >= maxVisited { break }
    }
    return best
}

func pressAXElement(
    app: NSRunningApplication,
    windowId: UInt32?,
    roleFilter: String?,
    titleQuery: String = "",
    titleQueries: [String]? = nil,
    titleRegex: NSRegularExpression? = nil,
    exactOnly: Bool = false,
    confirmSensitive: Bool = false,
    maxDepth: Int = 24,
    reqKey: String? = nil
) throws -> [String: Any] {
    try throwIfCancelled(reqKey)
    if isScreenLocked() {
        throw NSError(domain: "agy.computer-use", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "macOS screen is currently locked (CGSSessionScreenIsLocked=1). Ask the user to unlock the Mac screen before invoking UI actions."
        ])
    }
    guard AXIsProcessTrusted() else {
        throw NSError(domain: "agy.computer-use", code: 30, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission not granted. Enable Antigravity in macOS System Settings -> Privacy & Security -> Accessibility."
        ])
    }
    let labelCheck = (titleQueries?.isEmpty == false) ? titleQueries!.joined(separator: " ") : titleQuery
    try enforceWritePolicy(bundleId: app.bundleIdentifier, appName: app.localizedName, targetLabel: labelCheck, confirmSensitive: confirmSensitive, kind: .click)

    guard let hit = try findAXElementByTitle(
        app: app,
        windowId: windowId,
        roleFilter: roleFilter,
        titleQuery: titleQuery,
        titleQueries: titleQueries,
        titleRegex: titleRegex,
        exactOnly: exactOnly,
        requirePressAction: true,
        maxDepth: maxDepth,
        reqKey: reqKey
    ) else {
        let modeNote = exactOnly ? " (exact match required)" : ""
        let winNote = windowId.map { " windowId=\($0)" } ?? ""
        throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
            NSLocalizedDescriptionKey: "Pressable AX element matching '\(labelCheck)'\(modeNote) not found in \(app.localizedName ?? "app")\(winNote). Call desktop_ax_tree first."
        ])
    }

    let resolvedLabel = [hit.title, hit.description].filter { !$0.isEmpty }.joined(separator: " ")
    try enforceWritePolicy(bundleId: app.bundleIdentifier, appName: app.localizedName, targetLabel: resolvedLabel, confirmSensitive: confirmSensitive, kind: .click)

    applyAXMessagingTimeout(hit.element)
    let err = AXUIElementPerformAction(hit.element, kAXPressAction as CFString)
    guard err == .success else {
        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
            NSLocalizedDescriptionKey: "AXPress failed with AXError code \(err.rawValue)."
        ])
    }
    var matchedInfo: [String: Any] = [
        "ok": true,
        "pid": app.processIdentifier,
        "appName": app.localizedName ?? "",
        "role": hit.role,
        "title": hit.title,
        "description": hit.description,
        "matchType": hit.matchType,
    ]
    if let wid = hit.windowId {
        matchedInfo["windowId"] = wid
    }
    return matchedInfo
}

func runAXBatch(args: [String: Any], reqKey: String?) throws -> Any {
    let result = try runAXBatchInternal(args: args, reqKey: reqKey)
    if let imgData = result.imageData, let mime = result.imageMimeType {
        return ToolCallOutput(payload: result.payload, imageData: imgData, imageMimeType: mime)
    }
    return result.payload
}

private func runAXBatchInternal(args: [String: Any], reqKey: String?) throws -> (payload: [String: Any], imageData: Data?, imageMimeType: String?) {
    try throwIfCancelled(reqKey)
    if isScreenLocked() {
        throw NSError(domain: "agy.computer-use", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "macOS screen is currently locked (CGSSessionScreenIsLocked=1)."
        ])
    }
    guard AXIsProcessTrusted() else {
        throw NSError(domain: "agy.computer-use", code: 30, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission not granted."
        ])
    }
    guard let steps = args["steps"] as? [[String: Any]], !steps.isEmpty else {
        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "steps must be a non-empty array (1..32)."])
    }
    if steps.count > 32 {
        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "steps exceeds hard limit of 32."])
    }

    let appName = try parseOptionalAppName(args)
    let pidVal = try parseOptionalPid(args)
    let windowId = try parseOptionalWindowId(args)
    let stopOnError = try parseOptionalBool(args, key: "stopOnError", defaultValue: true)
    let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
    let restoreFocus = try parseOptionalBool(args, key: "restoreFocus", defaultValue: true)
    for step in steps {
        _ = try parseOptionalBool(step, key: "exact", defaultValue: false)
        _ = try parseOptionalBool(step, key: "skipFingerprintCheck", defaultValue: false)
        _ = try parseOptionalBool(step, key: "confirmSensitive", defaultValue: false)
        _ = try parseOptionalBool(step, key: "requireVerify", defaultValue: false)
        _ = try parseOptionalBool(step, key: "ifExists", defaultValue: false)
        _ = try parseOptionalBool(step, key: "verifyVisualChange", defaultValue: false)
    }
    if let obs = args["observe"] as? [String: Any] {
        _ = try parseOptionalBool(obs, key: "interactiveOnly", defaultValue: false)
        _ = try parseOptionalBool(obs, key: "skeleton", defaultValue: false)
        _ = try parseOptionalBool(obs, key: "includeTree", defaultValue: true)
        _ = try parseOptionalBool(obs, key: "includeScreenshot", defaultValue: false)
        _ = try parseOptionalBool(obs, key: "grid", defaultValue: false)
        _ = try parseOptionalBoundedInt(obs, key: "waitMs", min: 0, max: 2000, defaultValue: 0)
    }

    let targetApp = try resolveRunningAppStrict(
        appName: appName,
        pid: pidVal,
        windowId: windowId,
        allowFrontmostFallback: true,
        requireKnownBundleIdForWindow: windowId != nil
    )
    // Check batch-level read/block/view_only/confirm policy (click_only is enforced per-step so click-only batches succeed!)
    let batchHasOnlyReads = steps.allSatisfy { s in
        let a = (s["action"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return a == "wait_for" || a == "verify" || a == "extract" || a == "sleep"
    }
    try enforceWritePolicy(
        bundleId: targetApp.bundleIdentifier,
        appName: targetApp.localizedName,
        targetLabel: nil,
        confirmSensitive: confirmSensitive,
        kind: batchHasOnlyReads ? .read : .click
    )

    let obsDict = args["observe"] as? [String: Any]
    let obsWantsTree = (obsDict != nil) ? (try parseOptionalBool(obsDict!, key: "includeTree", defaultValue: true)) : false
    let nonAxActions: Set<String> = ["click", "scroll", "drag", "type_text", "key_combo", "sleep", "ocr_click"]
    let allNonAxSteps = steps.allSatisfy { s in
        let a = (s["action"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return nonAxActions.contains(a)
    }
    let appElem = makeTimedAppElement(pid: targetApp.processIdentifier)
    var effectiveWid = windowId
    if effectiveWid == nil {
        let allWins: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) ?? []
        if allWins.count == 1, let singleWid = axWindowId(of: allWins[0]) {
            effectiveWid = singleWid
        } else {
            let allRefOrMenu = steps.allSatisfy { s in
                let a = (s["action"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if a == "invoke_menu" { return true }
                let r = (s["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                return !r.isEmpty
            }
            if !allRefOrMenu {
                if allWins.count > 1 {
                    let ids = allWins.compactMap { axWindowId(of: $0) }
                    throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                        NSLocalizedDescriptionKey: "AMBIGUOUS_WINDOW: \(targetApp.localizedName ?? "app") has \(allWins.count) windows (ids: \(ids)). Pass windowId to scope desktop_ax_batch to a single window."
                    ])
                }
                throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                    NSLocalizedDescriptionKey: "WINDOW_UNKNOWN: cannot verify a unique windowId for \(targetApp.localizedName ?? "app") (AXWindows count=\(allWins.count)). Pass windowId explicitly."
                ])
            }
            if let firstRefStep = steps.first(where: { !(($0["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "").isEmpty }) {
                let firstRef = (firstRefStep["ref"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let firstResolved = try axSnapshotStore.resolve(
                    ref: firstRef,
                    expectedPid: targetApp.processIdentifier,
                    expectedWindowId: nil,
                    verifyFingerprint: false
                )
                guard let lockedWid = firstResolved.entry.windowId ?? firstResolved.snapshot.windowId else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_UNKNOWN: ref '\(firstRef)' lacks verified windowId ownership. Pass windowId explicitly."
                    ])
                }
                effectiveWid = lockedWid
            }
        }
    } else if !allNonAxSteps || obsWantsTree {
        _ = try resolveTargetAXWindows(appElem: appElem, windowId: effectiveWid)
    } else if let ew = effectiveWid {
        guard let info = findWindowBoundsAndPid(windowId: ew), info.pid == targetApp.processIdentifier else {
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: windowId=\(ew) not found or does not belong to pid=\(targetApp.processIdentifier)."
            ])
        }
    }

    let tBatch0 = CFAbsoluteTimeGetCurrent()
    var stepResults: [[String: Any]] = []
    var batchVars: [String: String] = [:]
    var completedSteps = 0
    var failedStepIndex: Int? = nil

    func stepsRequireHid(_ list: [[String: Any]]) -> Bool {
        for s in list {
            let dm = (s["deliveryMode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if dm == "hid" { return true }
            if let nested = s["steps"] as? [[String: Any]], stepsRequireHid(nested) { return true }
        }
        return false
    }
    let batchNeedsHid = stepsRequireHid(steps)
    var batchFlashMeta: FlashHidResult? = nil

    func executeAllBatchSteps() throws {
    func interpolateBatchVars(_ raw: String) throws -> String {
        guard raw.contains("{{") else { return raw }
        var out = raw
        for (k, v) in batchVars {
            out = out.replacingOccurrences(of: "{{\(k)}}", with: v)
        }
        // Fail closed if any {{varName}} placeholder was not defined by a prior extract step
        if let re = try? NSRegularExpression(pattern: "\\{\\{([A-Za-z0-9_]+)\\}\\}"),
           let m = re.firstMatch(in: out, range: NSRange(out.startIndex..<out.endIndex, in: out)),
           let r = Range(m.range(at: 1), in: out) {
            let missing = String(out[r])
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "UNDEFINED_VARIABLE: batch variable '{{\(missing)}}' is not defined. Check prior extract step."
            ])
        }
        return out
    }

    for (idx, step) in steps.enumerated() {
        if requestTracker.isCancelled(reqKey) {
            failedStepIndex = idx
            stepResults.append(["index": idx, "ok": false, "error": "CANCELLED: batch aborted by client cancellation."])
            break
        }
        let ts0 = CFAbsoluteTimeGetCurrent()
        let action = (step["action"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let stepRef = (step["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawStepTitle = step["title"] as? String
        let stepTitle: String? = try rawStepTitle.map { try interpolateBatchVars($0) }
        let rawStepTitles = step["titles"] as? [String]
        let stepTitlesInterp: [String]? = try rawStepTitles.map { list in try list.map { try interpolateBatchVars($0) } }
        let rawStepRegex = step["titleRegex"] as? String
        let stepMatcher = try parseTitleMatchers(title: stepTitle, titles: stepTitlesInterp, titleRegex: rawStepRegex)
        let hasStepTitleMatcher = !stepMatcher.queries.isEmpty || stepMatcher.regex != nil
        let stepRole = step["role"] as? String
        let stepExact = try parseOptionalBool(step, key: "exact", defaultValue: false)
        let skipFp = try parseOptionalBool(step, key: "skipFingerprintCheck", defaultValue: false)
        let stepConfirmFlag = try parseOptionalBool(step, key: "confirmSensitive", defaultValue: false)
        let stepConfirm = confirmSensitive || stepConfirmFlag
        let ifExists = try parseOptionalBool(step, key: "ifExists", defaultValue: false)
        let retryObj = step["retry"] as? [String: Any]
        let maxAttempts = max(1, min(5, (retryObj?["attempts"] as? NSNumber)?.intValue ?? 1))
        let retryDelayMs = max(50, min(2000, (retryObj?["delayMs"] as? NSNumber)?.intValue ?? 150))

        func resolveStepTarget(requirePress: Bool, actionLabel: String) throws -> (elem: AXUIElement, role: String, label: String, ref: String?)? {
            if let rf = stepRef, !rf.isEmpty {
                let resolved = try axSnapshotStore.resolve(
                    ref: rf,
                    expectedPid: targetApp.processIdentifier,
                    expectedWindowId: effectiveWid,
                    verifyFingerprint: !skipFp
                )
                let lbl = [resolved.entry.title, resolved.entry.description].filter { !$0.isEmpty }.joined(separator: " ")
                return (resolved.entry.element, resolved.entry.role, lbl, resolved.normalizedRef)
            }
            if hasStepTitleMatcher {
                guard let hit = try findAXElementByTitle(
                    app: targetApp,
                    windowId: effectiveWid,
                    roleFilter: stepRole,
                    titleQueries: stepMatcher.queries,
                    titleRegex: stepMatcher.regex,
                    exactOnly: stepExact,
                    requirePressAction: requirePress,
                    reqKey: reqKey
                ) else {
                    if ifExists { return nil }
                    throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
                        NSLocalizedDescriptionKey: "AX element matching '\(stepMatcher.displayLabel)' not found for \(actionLabel)."
                    ])
                }
                let lbl = [hit.title, hit.description].filter { !$0.isEmpty }.joined(separator: " ")
                return (hit.element, hit.role, lbl, nil)
            }
            throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
                NSLocalizedDescriptionKey: "Step \(idx) \(actionLabel) requires 'ref', 'title', 'titles', or 'titleRegex'."
            ])
        }

        func isNonRetryableError(_ err: Error) -> Bool {
            let ns = err as NSError
            if ns.domain == "agy.computer-use" {
                // ScreenLocked(29), NoAX(30), InvalidParam/Ref(41,49,51), Stale/Missing/Mismatch/Ambiguous/TargetChanged(52,53,54,55,56), Cancel(60), Policy(61), Approval(62)
                if [29, 30, 41, 49, 51, 52, 53, 54, 55, 56, 60, 61, 62].contains(ns.code) { return true }
            }
            return false
        }

        func executeSingleAttempt() throws -> [String: Any] {
            switch action {
            case "press":
                let res: [String: Any]
                if let rf = stepRef, !rf.isEmpty {
                    res = try pressAXRef(
                        rawRef: rf,
                        expectedPid: targetApp.processIdentifier,
                        expectedWindowId: effectiveWid,
                        confirmSensitive: stepConfirm,
                        skipFingerprintCheck: skipFp,
                        reqKey: reqKey
                    )
                } else if hasStepTitleMatcher {
                    do {
                        res = try pressAXElement(
                            app: targetApp,
                            windowId: effectiveWid,
                            roleFilter: stepRole,
                            titleQueries: stepMatcher.queries,
                            titleRegex: stepMatcher.regex,
                            exactOnly: stepExact,
                            confirmSensitive: stepConfirm,
                            reqKey: reqKey
                        )
                    } catch let err as NSError where ifExists && err.domain == "agy.computer-use" && err.code == 47 {
                        return ["index": idx, "action": "press", "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                    }
                } else {
                    throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) press requires 'ref' or 'title'."])
                }
                var entry: [String: Any] = [
                    "index": idx,
                    "action": "press",
                    "ok": true,
                    "matchType": res["matchType"] ?? "",
                ]
                if let r = res["ref"] { entry["ref"] = r }
                if let d = res["description"] as? String, !d.isEmpty { entry["label"] = d }
                else if let t = res["title"] as? String, !t.isEmpty { entry["label"] = t }
                return entry

            case "open", "show_menu":
                guard let target = try resolveStepTarget(requirePress: false, actionLabel: action) else {
                    return ["index": idx, "action": action, "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                }
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: target.label, confirmSensitive: stepConfirm, kind: .click)
                applyAXMessagingTimeout(target.elem)
                let axActionName: String = (action == "open") ? "AXOpen" : (kAXShowMenuAction as String)
                let err = AXUIElementPerformAction(target.elem, axActionName as CFString)
                guard err == .success else {
                    throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                        NSLocalizedDescriptionKey: "\(axActionName) failed with AXError code \(err.rawValue)."
                    ])
                }
                var entry: [String: Any] = ["index": idx, "action": action, "ok": true, "axAction": axActionName]
                if let r = target.ref { entry["ref"] = r }
                if !target.label.isEmpty { entry["label"] = target.label }
                return entry

            case "select":
                guard let target = try resolveStepTarget(requirePress: false, actionLabel: "select") else {
                    return ["index": idx, "action": "select", "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                }
                let wantOption = (step["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let policyLabel = [target.label, wantOption].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " -> ")
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: policyLabel, confirmSensitive: stepConfirm, kind: .click)
                applyAXMessagingTimeout(target.elem)
                if let opt = wantOption, !opt.isEmpty, (target.role == "AXPopUpButton" || target.role == "AXMenuButton") {
                    _ = AXUIElementPerformAction(target.elem, kAXPressAction as CFString)
                    usleep(45_000)
                    let subChildren: [AXUIElement] = axAttr(target.elem, kAXChildrenAttribute as String) ?? []
                    guard let menu = subChildren.first(where: { (axAttr($0, kAXRoleAttribute as String) ?? "") == "AXMenu" }) else {
                        throw NSError(domain: "agy.computer-use", code: 47, userInfo: [NSLocalizedDescriptionKey: "SELECT_MENU_MISSING: popup button exposed no AXMenu."])
                    }
                    let items: [AXUIElement] = axAttr(menu, kAXChildrenAttribute as String) ?? []
                    let optLower = opt.lowercased()
                    guard let matchItem = items.first(where: {
                        let fp = axFingerprintAttrs($0)
                        let lbl = !fp.title.isEmpty ? fp.title : fp.desc
                        return lbl.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == optLower
                    }) else {
                        _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString)
                        throw NSError(domain: "agy.computer-use", code: 47, userInfo: [NSLocalizedDescriptionKey: "SELECT_OPTION_NOT_FOUND: option '\(opt)' not found in popup menu."])
                    }
                    let pErr = AXUIElementPerformAction(matchItem, kAXPressAction as CFString)
                    guard pErr == .success else {
                        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: "SELECT_PRESS_FAILED: AXError \(pErr.rawValue)."])
                    }
                    return ["index": idx, "action": "select", "ok": true, "selected": opt]
                }
                let selErr = AXUIElementSetAttributeValue(target.elem, kAXSelectedAttribute as CFString, kCFBooleanTrue)
                if selErr != .success {
                    let pErr = AXUIElementPerformAction(target.elem, kAXPressAction as CFString)
                    guard pErr == .success else {
                        throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                            NSLocalizedDescriptionKey: "SELECT_FAILED: AXSelected err=\(selErr.rawValue), AXPress err=\(pErr.rawValue)."
                        ])
                    }
                }
                var entry: [String: Any] = ["index": idx, "action": "select", "ok": true]
                if let r = target.ref { entry["ref"] = r }
                return entry

            case "set_value", "set_selected_text":
                guard let rawWantVal = step["value"] as? String else {
                    throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) \(action) requires string 'value'."])
                }
                let wantVal = try interpolateBatchVars(rawWantVal)
                let requireVerify = try parseOptionalBool(step, key: "requireVerify", defaultValue: false)
                guard let target = try resolveStepTarget(requirePress: false, actionLabel: action) else {
                    return ["index": idx, "action": action, "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                }
                let combinedLbl = [target.label, wantVal].filter { !$0.isEmpty }.joined(separator: " | ")
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: combinedLbl, confirmSensitive: stepConfirm, kind: .keyboard)
                applyAXMessagingTimeout(target.elem)
                let attrKey = (action == "set_selected_text") ? (kAXSelectedTextAttribute as CFString) : (kAXValueAttribute as CFString)
                let setErr = AXUIElementSetAttributeValue(target.elem, attrKey, wantVal as CFTypeRef)
                guard setErr == .success else {
                    throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: "\(action) failed with AXError code \(setErr.rawValue)."])
                }
                let readLimit = (action == "set_selected_text")
                    ? 65_536
                    : max(240, min(65_536, wantVal.count + 64))
                let readBack = readAXValueString(target.elem, maxLen: readLimit)
                let verified = (action == "set_selected_text")
                    ? readBack.contains(wantVal)
                    : (wantVal.count <= 65_536 ? (readBack == wantVal) : readBack.hasPrefix(String(wantVal.prefix(65_536))))
                if requireVerify && !verified {
                    throw NSError(domain: "agy.computer-use", code: 57, userInfo: [
                        NSLocalizedDescriptionKey: "SET_VALUE_UNVERIFIED: wrote \(wantVal.count) chars but read back '\(readBack.prefix(80))'."
                    ])
                }
                return [
                    "index": idx,
                    "action": action,
                    "ok": true,
                    "verified": verified,
                    "readBackLength": readBack.count,
                ]

            case "invoke_menu":
                guard let menuPath = step["menuPath"] as? [String], !menuPath.isEmpty else {
                    throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) invoke_menu requires non-empty string array 'menuPath'."])
                }
                let mRes = try invokeAXMenu(app: targetApp, path: menuPath, confirmSensitive: stepConfirm, reqKey: reqKey)
                return ["index": idx, "action": "invoke_menu", "ok": true, "path": mRes["path"] ?? menuPath]

            case "verify":
                let pred = ((step["predicate"] as? String) ?? "exists").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let expected = try interpolateBatchVars((step["value"] as? String) ?? (step["valueContains"] as? String) ?? "")
                let waitTimeout = min(10_000, max(0, (step["timeoutMs"] as? NSNumber)?.intValue ?? 500))
                let deadline = CFAbsoluteTimeGetCurrent() + Double(waitTimeout) / 1000.0
                var lastObserved = ""
                var satisfied = false
                while true {
                    try throwIfCancelled(reqKey)
                    var hitElem: AXUIElement? = nil
                    var hitTitle = ""
                    if let rf = stepRef, !rf.isEmpty {
                        let resolved = try axSnapshotStore.resolve(
                            ref: rf,
                            expectedPid: targetApp.processIdentifier,
                            expectedWindowId: effectiveWid,
                            verifyFingerprint: false
                        )
                        let fp = axFingerprintAttrs(resolved.entry.element)
                        if !fp.role.isEmpty {
                            hitElem = resolved.entry.element
                            hitTitle = !fp.title.isEmpty ? fp.title : fp.desc
                        }
                    } else if hasStepTitleMatcher {
                        if let hit = try findAXElementByTitle(
                            app: targetApp,
                            windowId: effectiveWid,
                            roleFilter: stepRole,
                            titleQueries: stepMatcher.queries,
                            titleRegex: stepMatcher.regex,
                            exactOnly: stepExact,
                            requirePressAction: false,
                            reqKey: reqKey
                        ) {
                            hitElem = hit.element
                            hitTitle = !hit.title.isEmpty ? hit.title : hit.description
                        }
                    } else {
                        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) verify requires 'ref', 'title', 'titles', or 'titleRegex'."])
                    }

                    switch pred {
                    case "exists":
                        satisfied = (hitElem != nil)
                        lastObserved = satisfied ? "exists" : "missing"
                    case "gone":
                        satisfied = (hitElem == nil)
                        lastObserved = satisfied ? "gone" : "exists"
                    case "value_equals":
                        if let e = hitElem {
                            let v = readAXValueString(e, maxLen: 240)
                            lastObserved = v
                            satisfied = (v == expected)
                        } else {
                            lastObserved = "<missing>"
                        }
                    case "value_contains":
                        if let e = hitElem {
                            let v = readAXValueString(e, maxLen: 240)
                            lastObserved = v
                            satisfied = v.lowercased().contains(expected.lowercased())
                        } else {
                            lastObserved = "<missing>"
                        }
                    case "title_contains":
                        lastObserved = hitElem == nil ? "<missing>" : hitTitle
                        satisfied = hitElem != nil && hitTitle.lowercased().contains(expected.lowercased())
                    case "focused":
                        if let e = hitElem {
                            let foc = (axAttr(e, kAXFocusedAttribute as String) as NSNumber?)?.boolValue ?? false
                            lastObserved = foc ? "true" : "false"
                            satisfied = foc
                        } else {
                            lastObserved = "<missing>"
                        }
                    default:
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: unknown verify predicate '\(pred)'. Allowed: exists, gone, value_equals, value_contains, title_contains, focused."
                        ])
                    }
                    if satisfied || CFAbsoluteTimeGetCurrent() >= deadline { break }
                    usleep(40_000)
                }
                if !satisfied {
                    throw NSError(domain: "agy.computer-use", code: 57, userInfo: [
                        NSLocalizedDescriptionKey: "VERIFY_FAILED: predicate '\(pred)' expected '\(expected.prefix(60))', observed '\(lastObserved.prefix(80))'."
                    ])
                }
                return ["index": idx, "action": "verify", "ok": true, "predicate": pred, "observed": String(lastObserved.prefix(120))]

            case "wait_for":
                let waitTimeout = min(10_000, max(50, (step["timeoutMs"] as? NSNumber)?.intValue ?? 2000))
                let wantHidden = ((step["state"] as? String) ?? "present").lowercased() == "hidden"
                let valContains = try interpolateBatchVars((step["valueContains"] as? String) ?? "").lowercased()
                let deadline = CFAbsoluteTimeGetCurrent() + Double(waitTimeout) / 1000.0
                var satisfied = false
                while true {
                    try throwIfCancelled(reqKey)
                    let found: Bool
                    if let rf = stepRef, !rf.isEmpty {
                        let resolved = try axSnapshotStore.resolve(
                            ref: rf,
                            expectedPid: targetApp.processIdentifier,
                            expectedWindowId: effectiveWid,
                            verifyFingerprint: false
                        )
                        let liveRole: String = axAttr(resolved.entry.element, kAXRoleAttribute as String) ?? ""
                        let curVal = readAXValueString(resolved.entry.element, maxLen: 240).lowercased()
                        found = !liveRole.isEmpty && (valContains.isEmpty || curVal.contains(valContains))
                    } else if hasStepTitleMatcher {
                        if let hit = try findAXElementByTitle(
                            app: targetApp,
                            windowId: effectiveWid,
                            roleFilter: stepRole,
                            titleQueries: stepMatcher.queries,
                            titleRegex: stepMatcher.regex,
                            exactOnly: stepExact,
                            requirePressAction: false,
                            reqKey: reqKey
                        ) {
                            let curVal = readAXValueString(hit.element, maxLen: 240).lowercased()
                            found = valContains.isEmpty || curVal.contains(valContains)
                        } else {
                            found = false
                        }
                    } else {
                        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) wait_for requires 'ref', 'title', 'titles', or 'titleRegex'."])
                    }
                    if wantHidden ? !found : found {
                        satisfied = true
                        break
                    }
                    if CFAbsoluteTimeGetCurrent() >= deadline { break }
                    usleep(40_000)
                }
                if !satisfied {
                    throw NSError(domain: "agy.computer-use", code: 58, userInfo: [
                        NSLocalizedDescriptionKey: "WAIT_TIMEOUT: condition not met within \(waitTimeout)ms (state=\(wantHidden ? "hidden" : "present"))."
                    ])
                }
                return ["index": idx, "action": "wait_for", "ok": true]

            case "ocr_click":
                let qRawUninterp = ((step["query"] as? String) ?? (step["title"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let qRaw = try interpolateBatchVars(qRawUninterp).trimmingCharacters(in: .whitespacesAndNewlines)
                guard !qRaw.isEmpty else {
                    throw NSError(domain: "agy.computer-use", code: 49, userInfo: [NSLocalizedDescriptionKey: "Step \(idx) ocr_click requires non-empty 'query' (or 'title')."])
                }
                guard let widForOcr = effectiveWid else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [NSLocalizedDescriptionKey: "WINDOW_UNKNOWN: ocr_click requires a resolved windowId."])
                }
                let minConf = max(0.0, min(1.0, jsonFiniteDouble(step["minConfidence"]) ?? 0.5))
                let dMode = ((step["deliveryMode"] as? String) ?? "background").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard dMode == "background" || dMode == "hid" else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "INVALID_PARAM: ocr_click deliveryMode must be 'background' or 'hid'."])
                }
                let verifyVisual = try parseOptionalBool(step, key: "verifyVisualChange", defaultValue: false)
                var occIdx: Int? = nil
                if let rawOcc = step["occurrence"], !(rawOcc is NSNull) {
                    guard let od = jsonFiniteDouble(rawOcc), od >= 0, od <= 1000, od.rounded(.towardZero) == od else {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "INVALID_PARAM: ocr_click occurrence must be a non-negative integer."])
                    }
                    occIdx = Int(od)
                }
                try enforceReadPolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName)
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: qRaw, confirmSensitive: stepConfirm, kind: .click)
                let tmpOcrShot = NSTemporaryDirectory() + "agy-ocr-click-\(UUID().uuidString.prefix(8)).png"
                var tmpAfterShot: String? = nil
                defer {
                    try? FileManager.default.removeItem(atPath: tmpOcrShot)
                    if let ap = tmpAfterShot { try? FileManager.default.removeItem(atPath: ap) }
                }
                let cap = try captureScreenOrWindow(
                    windowId: widForOcr,
                    region: nil,
                    outputPath: tmpOcrShot,
                    format: "png",
                    resampleToLogical: false,
                    includeEncodedData: false,
                    reqKey: reqKey
                )
                let ocrRes = try performOCR(
                    imagePath: cap.savedPath,
                    originX: cap.originX,
                    originY: cap.originY,
                    logicalW: cap.logicalWidthExact,
                    logicalH: cap.logicalHeightExact,
                    query: qRaw,
                    forceRev3: false,
                    level: "accurate",
                    languages: nil,
                    reqKey: reqKey
                )
                let qLower = qRaw.lowercased()
                let matches = ocrRes.items.filter { item in
                    let t = ((item["text"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    let conf = (item["confidence"] as? NSNumber)?.doubleValue ?? 0.0
                    guard conf >= minConf else { return false }
                    return stepExact ? (t == qLower) : t.contains(qLower)
                }
                if matches.isEmpty {
                    if ifExists {
                        return ["index": idx, "action": "ocr_click", "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                    }
                    throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
                        NSLocalizedDescriptionKey: "OCR_TEXT_NOT_FOUND: no text matching '\(qRaw)' (minConfidence=\(minConf)) in windowId=\(widForOcr)."
                    ])
                }
                let chosen: [String: Any]
                if let oi = occIdx {
                    guard oi < matches.count else {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: occurrence=\(oi) out of range (matched \(matches.count) OCR items)."
                        ])
                    }
                    chosen = matches[oi]
                } else if matches.count > 1 {
                    let cands = matches.prefix(5).map { "\($0["text"] ?? "")@(\($0["centerX"] ?? 0),\($0["centerY"] ?? 0))" }.joined(separator: ", ")
                    throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                        NSLocalizedDescriptionKey: "AMBIGUOUS_OCR_MATCH: \(matches.count) items matched '\(qRaw)' [\(cands)]. Pass exact:true or occurrence:0..\(matches.count - 1)."
                    ])
                } else {
                    chosen = matches[0]
                }
                guard let rawCx = (chosen["centerX"] as? NSNumber)?.doubleValue,
                      let rawCy = (chosen["centerY"] as? NSNumber)?.doubleValue,
                      rawCx.isFinite, rawCy.isFinite, rawCx > 0, rawCy > 0 else {
                    throw NSError(domain: "agy.computer-use", code: 56, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_OCR_COORDS: OCR hit for '\(qRaw)' lacked valid positive centerX/centerY coordinates."
                    ])
                }
                let cx = rawCx
                let cy = rawCy
                let matchedText = (chosen["text"] as? String) ?? qRaw
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: matchedText, confirmSensitive: stepConfirm, kind: .click)
                if requestTracker.isCancelled(reqKey) {
                    throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
                        NSLocalizedDescriptionKey: "CANCELLED: ocr_click aborted before click dispatch."
                    ])
                }
                // Re-verify target window ownership and bounds strictly (fail closed if metadata missing/unreadable)
                guard let winList = CGWindowListCopyWindowInfo([.optionIncludingWindow], widForOcr) as? [[String: Any]],
                      let winInfo = winList.first else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_MOVED_OR_CLOSED: windowId=\(widForOcr) disappeared before ocr_click dispatch."
                    ])
                }
                guard let ownerPid = (winInfo[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_METADATA_UNAVAILABLE: windowId=\(widForOcr) owner PID unreadable before ocr_click."
                    ])
                }
                guard ownerPid == targetApp.processIdentifier else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_OWNER_MISMATCH: windowId=\(widForOcr) owner pid changed before ocr_click."
                    ])
                }
                guard let bDict = winInfo[kCGWindowBounds as String] as? [String: Any],
                      let wx = (bDict["X"] as? NSNumber)?.doubleValue,
                      let wy = (bDict["Y"] as? NSNumber)?.doubleValue,
                      let ww = (bDict["Width"] as? NSNumber)?.doubleValue,
                      let wh = (bDict["Height"] as? NSNumber)?.doubleValue,
                      wx.isFinite, wy.isFinite, ww.isFinite, wh.isFinite, ww > 0, wh > 0 else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_METADATA_UNAVAILABLE: windowId=\(widForOcr) bounds unreadable before ocr_click."
                    ])
                }
                let tol = 2.0
                if cx < wx - tol || cy < wy - tol || cx > wx + ww + tol || cy > wy + wh + tol {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_MOVED_OR_CLOSED: ocr_click target (\(safeRoundedInt(cx)),\(safeRoundedInt(cy))) is outside current windowId=\(widForOcr) bounds (\(safeRoundedInt(wx)),\(safeRoundedInt(wy)),\(safeRoundedInt(ww))x\(safeRoundedInt(wh)))."
                    ])
                }
                if dMode == "hid" {
                    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
                    if frontPid != targetApp.processIdentifier {
                        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                            NSLocalizedDescriptionKey: "FOREGROUND_MISMATCH: ocr_click deliveryMode='hid' requires target app (pid=\(targetApp.processIdentifier)) to be frontmost (current frontmost pid=\(frontPid)). Use deliveryMode='background' or focus the window first."
                        ])
                    }
                }
                _ = try performMouseAction(
                    action: "left_click",
                    x: cx,
                    y: cy,
                    toX: nil,
                    toY: nil,
                    deltaX: 0,
                    deltaY: 0,
                    modifiers: nil,
                    deliveryMode: dMode,
                    targetPid: dMode == "background" ? targetApp.processIdentifier : nil
                )
                var entry: [String: Any] = [
                    "index": idx,
                    "action": "ocr_click",
                    "ok": true,
                    "matchedText": matchedText,
                    "confidence": chosen["confidence"] ?? 0,
                    "x": safeRoundedInt(cx),
                    "y": safeRoundedInt(cy),
                    "deliveryMode": dMode,
                    "ocrBackend": ocrRes.backend,
                    "ocrMs": ocrRes.ocrMs,
                ]
                if verifyVisual {
                    usleep(160_000)
                    let afterPath = NSTemporaryDirectory() + "agy-ocr-click-after-\(UUID().uuidString.prefix(8)).png"
                    if let capAfter = try? captureScreenOrWindow(windowId: widForOcr, region: nil, outputPath: afterPath, format: "png", resampleToLogical: false, includeEncodedData: false, reqKey: reqKey) {
                        tmpAfterShot = capAfter.savedPath
                        if let diff = computeVisualDiff(beforePath: cap.savedPath, afterPath: capAfter.savedPath) {
                            entry["visualDiff"] = visualDiffDict(diff)
                            if dMode == "background" && !diff.changed {
                                entry["backgroundIgnoredSuspected"] = true
                            }
                        }
                    }
                }
                return entry

            case "extract":
                let saveAs = ((step["saveAs"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let validName = !saveAs.isEmpty && saveAs.count <= 40 && saveAs.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
                guard validName else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: extract requires saveAs matching [A-Za-z0-9_]{1,40}."
                    ])
                }
                let field = ((step["field"] as? String) ?? "value").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard field == "value" || field == "title" || field == "description" else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: extract field must be 'value', 'title', or 'description'."
                    ])
                }
                guard let target = try resolveStepTarget(requirePress: false, actionLabel: "extract") else {
                    return ["index": idx, "action": "extract", "ok": true, "skipped": true, "reason": "not_found_if_exists"]
                }
                applyAXMessagingTimeout(target.elem)
                if isSensitiveAXElement(target.elem) {
                    throw NSError(domain: "agy.computer-use", code: 63, userInfo: [
                        NSLocalizedDescriptionKey: "SENSITIVE_FIELD_BLOCKED: extract refuses to read AXSecureTextField or password/OTP/payment credential inputs."
                    ])
                }
                let extracted: String
                if field == "title" {
                    extracted = axFingerprintAttrs(target.elem).title
                } else if field == "description" {
                    extracted = axFingerprintAttrs(target.elem).desc
                } else {
                    extracted = readAXValueString(target.elem, maxLen: 1024)
                }
                batchVars[saveAs] = extracted
                return ["index": idx, "action": "extract", "ok": true, "saveAs": saveAs, "value": extracted]

            case "loop_until":
                guard let untilObj = step["until"] as? [String: Any] else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: loop_until requires an 'until' condition object."
                    ])
                }
                guard let bodySteps = step["steps"] as? [[String: Any]], !bodySteps.isEmpty, bodySteps.count <= 6 else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: loop_until requires 1..6 body steps."
                    ])
                }
                for bs in bodySteps {
                    let ba = ((bs["action"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if ba == "loop_until" {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: nested loop_until is not permitted."
                        ])
                    }
                }
                let maxIter = max(1, min(20, (step["maxIterations"] as? NSNumber)?.intValue ?? 5))
                let delayMs = max(50, min(3000, (step["delayMs"] as? NSNumber)?.intValue ?? 250))
                let reqSat = try parseOptionalBool(step, key: "requireSatisfied", defaultValue: true)
                let uPred = ((untilObj["predicate"] as? String) ?? "exists").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let uRef = (untilObj["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let uTitle = untilObj["title"] as? String
                let uTitles = untilObj["titles"] as? [String]
                let uRegex = untilObj["titleRegex"] as? String
                let uMatcher = try parseTitleMatchers(title: uTitle, titles: uTitles, titleRegex: uRegex)
                let uRole = untilObj["role"] as? String
                let uExpected = try interpolateBatchVars((untilObj["value"] as? String) ?? (untilObj["valueContains"] as? String) ?? "")

                func checkUntilSatisfied() throws -> Bool {
                    var hitEl: AXUIElement? = nil
                    if let rf = uRef, !rf.isEmpty {
                        let resolved = try axSnapshotStore.resolve(
                            ref: rf,
                            expectedPid: targetApp.processIdentifier,
                            expectedWindowId: effectiveWid,
                            verifyFingerprint: false
                        )
                        if !axFingerprintAttrs(resolved.entry.element).role.isEmpty {
                            hitEl = resolved.entry.element
                        }
                    } else if !uMatcher.queries.isEmpty || uMatcher.regex != nil {
                        if let hit = try findAXElementByTitle(
                            app: targetApp,
                            windowId: effectiveWid,
                            roleFilter: uRole,
                            titleQueries: uMatcher.queries,
                            titleRegex: uMatcher.regex,
                            exactOnly: false,
                            requirePressAction: false,
                            reqKey: reqKey
                        ) {
                            hitEl = hit.element
                        }
                    } else {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: loop_until.until requires 'ref', 'title', 'titles', or 'titleRegex'."
                        ])
                    }
                    switch uPred {
                    case "exists": return hitEl != nil
                    case "gone": return hitEl == nil
                    case "value_equals":
                        guard let e = hitEl else { return false }
                        return readAXValueString(e, maxLen: 240) == uExpected
                    case "value_contains":
                        guard let e = hitEl else { return false }
                        return readAXValueString(e, maxLen: 240).lowercased().contains(uExpected.lowercased())
                    default:
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: unknown loop_until predicate '\(uPred)'."
                        ])
                    }
                }

                var iterations = 0
                for _ in 0..<maxIter {
                    try throwIfCancelled(reqKey)
                    if try checkUntilSatisfied() {
                        return ["index": idx, "action": "loop_until", "ok": true, "satisfied": true, "iterations": iterations]
                    }
                    iterations += 1
                    for bStep in bodySteps {
                        try throwIfCancelled(reqKey)
                        var subArgs: [String: Any] = [
                            "pid": Int(targetApp.processIdentifier),
                            "steps": [bStep],
                            "stopOnError": true,
                            "confirmSensitive": stepConfirm,
                        ]
                        if let ew = effectiveWid { subArgs["windowId"] = Int(ew) }
                        let subOut = try runAXBatchInternal(args: subArgs, reqKey: reqKey)
                        let subRes = subOut.payload
                        if (subRes["ok"] as? Bool) != true {
                            let errTxt = ((subRes["results"] as? [[String: Any]])?.first?["error"] as? String) ?? "loop_until body step failed"
                            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: errTxt])
                        }
                    }
                    if try checkUntilSatisfied() {
                        return ["index": idx, "action": "loop_until", "ok": true, "satisfied": true, "iterations": iterations]
                    }
                    usleep(UInt32(delayMs * 1000))
                }
                if try checkUntilSatisfied() {
                    return ["index": idx, "action": "loop_until", "ok": true, "satisfied": true, "iterations": iterations]
                }
                if reqSat {
                    throw NSError(domain: "agy.computer-use", code: 58, userInfo: [
                        NSLocalizedDescriptionKey: "LOOP_LIMIT_REACHED: loop_until condition not satisfied after \(iterations) iterations."
                    ])
                }
                return ["index": idx, "action": "loop_until", "ok": true, "satisfied": false, "iterations": iterations]

            case "click", "scroll", "drag":
                guard let x = jsonFiniteDouble(step["x"]),
                      let y = jsonFiniteDouble(step["y"]),
                      abs(x) <= 1_000_000, abs(y) <= 1_000_000 else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) \(action) requires finite numeric 'x' and 'y'."
                    ])
                }
                var toXVal: Double? = nil
                var toYVal: Double? = nil
                if action == "drag" {
                    guard let tx = jsonFiniteDouble(step["toX"]),
                          let ty = jsonFiniteDouble(step["toY"]),
                          abs(tx) <= 1_000_000, abs(ty) <= 1_000_000 else {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) drag requires finite numeric 'toX' and 'toY'."
                        ])
                    }
                    toXVal = tx
                    toYVal = ty
                }
                guard let widForInput = effectiveWid else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_UNKNOWN: Step \(idx) \(action) requires a resolved windowId."
                    ])
                }
                let dMode = ((step["deliveryMode"] as? String) ?? "background").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard dMode == "background" || dMode == "hid" else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) \(action) deliveryMode must be 'background' or 'hid'."
                    ])
                }
                let deltaY = Int32(try parseOptionalBoundedInt(step, key: "deltaY", min: -100_000, max: 100_000, defaultValue: -300))
                let deltaX = Int32(try parseOptionalBoundedInt(step, key: "deltaX", min: -100_000, max: 100_000, defaultValue: 0))
                let repeatCount = try parseOptionalBoundedInt(step, key: "repeatCount", min: 1, max: 30, defaultValue: 1)
                let intervalMs = try parseOptionalBoundedInt(step, key: "intervalMs", min: 10, max: 200, defaultValue: 25)
                let dragSteps = try parseOptionalBoundedInt(step, key: "dragSteps", min: 1, max: 60, defaultValue: 12)
                let stepDelayMs = try parseOptionalBoundedInt(step, key: "stepDelayMs", min: 5, max: 100, defaultValue: 12)
                let holdStartMs = try parseOptionalBoundedInt(step, key: "holdStartMs", min: 0, max: 500, defaultValue: 0)
                let holdEndMs = try parseOptionalBoundedInt(step, key: "holdEndMs", min: 0, max: 500, defaultValue: 0)
                if action == "scroll" && (repeatCount - 1) * intervalMs > 5000 {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) scroll gesture duration exceeds 5000ms cap."
                    ])
                }
                if action == "drag" && (holdStartMs + dragSteps * stepDelayMs + holdEndMs) > 5000 {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) drag gesture duration exceeds 5000ms cap."
                    ])
                }
                guard let winList = CGWindowListCopyWindowInfo([.optionIncludingWindow], widForInput) as? [[String: Any]],
                      let winInfo = winList.first,
                      let ownerPid = (winInfo[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                      ownerPid == targetApp.processIdentifier,
                      let bDict = winInfo[kCGWindowBounds as String] as? [String: Any],
                      let wx = (bDict["X"] as? NSNumber)?.doubleValue,
                      let wy = (bDict["Y"] as? NSNumber)?.doubleValue,
                      let ww = (bDict["Width"] as? NSNumber)?.doubleValue,
                      let wh = (bDict["Height"] as? NSNumber)?.doubleValue,
                      wx.isFinite, wy.isFinite, ww.isFinite, wh.isFinite, ww > 0, wh > 0 else {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "WINDOW_MOVED_OR_CLOSED: cannot verify windowId=\(widForInput) ownership/bounds before \(action)."
                    ])
                }
                let tol = 2.0
                if x < wx - tol || y < wy - tol || x > wx + ww + tol || y > wy + wh + tol {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "OUT_OF_WINDOW_BOUNDS: Step \(idx) \(action) target (\(safeRoundedInt(x)),\(safeRoundedInt(y))) is outside windowId=\(widForInput) bounds (\(safeRoundedInt(wx)),\(safeRoundedInt(wy)),\(safeRoundedInt(ww))x\(safeRoundedInt(wh)))."
                    ])
                }
                if let tx = toXVal, let ty = toYVal {
                    if tx < wx - tol || ty < wy - tol || tx > wx + ww + tol || ty > wy + wh + tol {
                        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                            NSLocalizedDescriptionKey: "OUT_OF_WINDOW_BOUNDS: Step \(idx) drag destination (\(safeRoundedInt(tx)),\(safeRoundedInt(ty))) is outside windowId=\(widForInput) bounds."
                        ])
                    }
                }
                if dMode == "hid" {
                    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
                    if frontPid != targetApp.processIdentifier {
                        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                            NSLocalizedDescriptionKey: "FOREGROUND_MISMATCH: Step \(idx) \(action) deliveryMode='hid' requires target app (pid=\(targetApp.processIdentifier)) to be frontmost (current frontmost pid=\(frontPid)). Use deliveryMode='background' or focus the window first."
                        ])
                    }
                }
                var hitLabel: String? = nil
                if action == "click" && AXIsProcessTrusted() {
                    var hitEl: AXUIElement?
                    if AXUIElementCopyElementAtPosition(appElem, Float(x), Float(y), &hitEl) == .success, let el = hitEl {
                        let fp = axFingerprintAttrs(el)
                        let joined = [fp.title, fp.desc].filter { !$0.isEmpty }.joined(separator: " ")
                        if !joined.isEmpty { hitLabel = joined }
                    }
                }
                try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: hitLabel, confirmSensitive: stepConfirm, kind: .click)
                let verifyVisual = try parseOptionalBool(step, key: "verifyVisualChange", defaultValue: false)
                var beforeTmp: String? = nil
                var afterTmp: String? = nil
                defer {
                    if let p = beforeTmp { try? FileManager.default.removeItem(atPath: p) }
                    if let p = afterTmp { try? FileManager.default.removeItem(atPath: p) }
                }
                if verifyVisual {
                    try enforceReadPolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName)
                    let tmpPath = NSTemporaryDirectory() + "agy-batch-vdiff-before-\(UUID().uuidString.prefix(8)).jpg"
                    if let cap = try? captureScreenOrWindow(windowId: widForInput, region: nil, outputPath: tmpPath, format: "jpeg", resampleToLogical: true, includeEncodedData: false, reqKey: reqKey) {
                        beforeTmp = cap.savedPath
                    }
                }
                let mouseAct: String
                if action == "scroll" || action == "drag" {
                    mouseAct = action
                } else {
                    let rawCa = ((step["clickAction"] as? String) ?? "left_click").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    guard rawCa == "left_click" || rawCa == "double_click" || rawCa == "right_click" else {
                        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                            NSLocalizedDescriptionKey: "INVALID_PARAM: clickAction must be 'left_click', 'double_click', or 'right_click'."
                        ])
                    }
                    mouseAct = rawCa
                }
                let mods = step["modifiers"] as? [String]
                _ = try performMouseAction(
                    action: mouseAct,
                    x: x,
                    y: y,
                    toX: toXVal,
                    toY: toYVal,
                    deltaX: deltaX,
                    deltaY: deltaY,
                    modifiers: mods,
                    deliveryMode: dMode,
                    targetPid: targetApp.processIdentifier,
                    repeatCount: repeatCount,
                    intervalMs: intervalMs,
                    steps: dragSteps,
                    stepDelayMs: stepDelayMs,
                    holdStartMs: holdStartMs,
                    holdEndMs: holdEndMs,
                    reqKey: reqKey
                )
                var entry: [String: Any] = [
                    "index": idx,
                    "action": action,
                    "ok": true,
                    "x": safeRoundedInt(x),
                    "y": safeRoundedInt(y),
                    "deliveryMode": dMode,
                ]
                if action == "click" { entry["clickAction"] = mouseAct }
                if action == "scroll" {
                    entry["deltaY"] = deltaY
                    entry["deltaX"] = deltaX
                    if repeatCount > 1 { entry["repeatCount"] = repeatCount; entry["intervalMs"] = intervalMs }
                }
                if action == "drag", let tx = toXVal, let ty = toYVal {
                    entry["toX"] = safeRoundedInt(tx)
                    entry["toY"] = safeRoundedInt(ty)
                    entry["dragSteps"] = dragSteps
                }
                if verifyVisual, let bPath = beforeTmp {
                    usleep(160_000)
                    let tmpAfter = NSTemporaryDirectory() + "agy-batch-vdiff-after-\(UUID().uuidString.prefix(8)).jpg"
                    if let capAfter = try? captureScreenOrWindow(windowId: widForInput, region: nil, outputPath: tmpAfter, format: "jpeg", resampleToLogical: true, includeEncodedData: false, reqKey: reqKey) {
                        afterTmp = capAfter.savedPath
                        if let diff = computeVisualDiff(beforePath: bPath, afterPath: capAfter.savedPath) {
                            entry["visualDiff"] = visualDiffDict(diff)
                            if dMode == "background" && !diff.changed {
                                entry["backgroundIgnoredSuspected"] = true
                            }
                        }
                    }
                }
                return entry

            case "type_text", "key_combo":
                let dMode = ((step["deliveryMode"] as? String) ?? "background").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard dMode == "background" || dMode == "hid" else {
                    throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                        NSLocalizedDescriptionKey: "INVALID_PARAM: Step \(idx) \(action) deliveryMode must be 'background' or 'hid'."
                    ])
                }
                if dMode == "hid" {
                    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
                    if frontPid != targetApp.processIdentifier {
                        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                            NSLocalizedDescriptionKey: "FOREGROUND_MISMATCH: Step \(idx) \(action) deliveryMode='hid' requires target app (pid=\(targetApp.processIdentifier)) to be frontmost (current frontmost pid=\(frontPid)). Use deliveryMode='background' or focus the window first."
                        ])
                    }
                }
                let focusedLabel = inspectFocusedKeyboardLabel(app: targetApp)
                if action == "type_text" {
                    guard let rawText = (step["text"] as? String) ?? (step["value"] as? String), !rawText.isEmpty else {
                        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
                            NSLocalizedDescriptionKey: "Step \(idx) type_text requires non-empty 'text' (or 'value')."
                        ])
                    }
                    let txt = try interpolateBatchVars(rawText)
                    let combinedLbl = [focusedLabel, txt].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " | ")
                    try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: combinedLbl.isEmpty ? nil : combinedLbl, confirmSensitive: stepConfirm, kind: .keyboard)
                    try typeUnicodeText(txt, deliveryMode: dMode, targetPid: dMode == "background" ? targetApp.processIdentifier : nil)
                    return ["index": idx, "action": "type_text", "ok": true, "chars": txt.count, "deliveryMode": dMode]
                } else {
                    guard let combo = ((step["keyCombo"] as? String) ?? (step["value"] as? String))?.trimmingCharacters(in: .whitespacesAndNewlines), !combo.isEmpty else {
                        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
                            NSLocalizedDescriptionKey: "Step \(idx) key_combo requires non-empty 'keyCombo' (or 'value')."
                        ])
                    }
                    let combinedLbl = [focusedLabel, combo].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " | ")
                    try enforceWritePolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName, targetLabel: combinedLbl.isEmpty ? nil : combinedLbl, confirmSensitive: stepConfirm, kind: .keyboard)
                    try sendKeyCombo(combo, deliveryMode: dMode, targetPid: dMode == "background" ? targetApp.processIdentifier : nil)
                    return ["index": idx, "action": "key_combo", "ok": true, "keyCombo": combo, "deliveryMode": dMode]
                }

            case "sleep":
                let rawMs = (step["delayMs"] as? NSNumber)?.intValue ?? (step["timeoutMs"] as? NSNumber)?.intValue ?? 200
                let sleepMs = max(10, min(5000, rawMs))
                var remaining = sleepMs
                while remaining > 0 {
                    try throwIfCancelled(reqKey)
                    let chunk = min(50, remaining)
                    usleep(UInt32(chunk * 1000))
                    remaining -= chunk
                }
                return ["index": idx, "action": "sleep", "ok": true, "delayMs": sleepMs]

            default:
                throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
                    NSLocalizedDescriptionKey: "Unknown batch action '\(action)'. Allowed: press, open, show_menu, select, set_value, set_selected_text, invoke_menu, ocr_click, click, scroll, drag, type_text, key_combo, sleep, extract, loop_until, wait_for, verify."
                ])
            }
        }

        do {
            var lastErr: Error? = nil
            var finalEntry: [String: Any]? = nil
            var used = 0
            for attempt in 1...maxAttempts {
                used = attempt
                do {
                    finalEntry = try executeSingleAttempt()
                    break
                } catch {
                    lastErr = error
                    if attempt >= maxAttempts || isNonRetryableError(error) || requestTracker.isCancelled(reqKey) {
                        throw error
                    }
                    usleep(UInt32(retryDelayMs * 1000))
                }
            }
            guard var entry = finalEntry else { throw lastErr! }
            entry["elapsedMs"] = roundMs((CFAbsoluteTimeGetCurrent() - ts0) * 1000.0)
            if used > 1 { entry["attemptsUsed"] = used }
            completedSteps += 1
            stepResults.append(entry)
        } catch {
            if failedStepIndex == nil { failedStepIndex = idx }
            stepResults.append([
                "index": idx,
                "action": action,
                "ok": false,
                "error": error.localizedDescription,
                "elapsedMs": roundMs((CFAbsoluteTimeGetCurrent() - ts0) * 1000.0),
            ])
            if stopOnError { break }
        }
    }
    } // end executeAllBatchSteps

    if batchNeedsHid {
        let wrapped = try withFlashHidFocus(
            targetApp: targetApp,
            windowId: effectiveWid,
            restoreFocus: restoreFocus,
            reqKey: reqKey,
            body: executeAllBatchSteps
        )
        batchFlashMeta = wrapped.meta
    } else {
        try executeAllBatchSteps()
    }

    var out: [String: Any] = [
        "ok": failedStepIndex == nil,
        "pid": targetApp.processIdentifier,
        "appName": targetApp.localizedName ?? "",
        "totalSteps": steps.count,
        "completedSteps": completedSteps,
        "elapsedMs": roundMs((CFAbsoluteTimeGetCurrent() - tBatch0) * 1000.0),
        "results": stepResults,
    ]
    if let fm = batchFlashMeta {
        if fm.flashFocused {
            out["flashFocused"] = true
            out["focusRestored"] = fm.focusRestored
            out["cursorRestored"] = fm.cursorRestored
            if fm.yieldedForUserInputMs > 0 { out["yieldedForUserInputMs"] = fm.yieldedForUserInputMs }
        } else if fm.focusRestored {
            out["focusRestored"] = true
        }
    }
    if !batchVars.isEmpty { out["vars"] = batchVars }
    if let wid = effectiveWid { out["windowId"] = wid }
    if let fi = failedStepIndex { out["failedStepIndex"] = fi }

    var scanTargets: [Any] = [stepResults]
    if !batchVars.isEmpty { scanTargets.append(batchVars) }
    var obsImageData: Data? = nil
    var obsImageMime: String? = nil
    if let obs = args["observe"] as? [String: Any], !requestTracker.isCancelled(reqKey) {
        let obsWaitMs = try parseOptionalBoundedInt(obs, key: "waitMs", min: 0, max: 2000, defaultValue: 0)
        if obsWaitMs > 0 {
            try cancellableSleepMs(obsWaitMs, reqKey: reqKey)
        }
        let obsIncludeTree = try parseOptionalBool(obs, key: "includeTree", defaultValue: true)
        let obsIncludeShot = try parseOptionalBool(obs, key: "includeScreenshot", defaultValue: false)
        let obsGrid = try parseOptionalBool(obs, key: "grid", defaultValue: false)
        let obsGridStep = (obs["gridStep"] as? NSNumber)?.intValue
        var obsOut: [String: Any] = [:]

        if obsIncludeTree {
            let obsQuery = obs["query"] as? String
            let obsInter = try parseOptionalBool(obs, key: "interactiveOnly", defaultValue: false)
            let obsNodes = (obs["maxNodes"] as? NSNumber)?.intValue ?? 60
            let obsDepth = (obs["maxDepth"] as? NSNumber)?.intValue ?? 14
            let obsSkel = try parseOptionalBool(obs, key: "skeleton", defaultValue: false)
            let dump = try dumpAXTree(
                app: targetApp,
                windowId: effectiveWid,
                rootRef: nil,
                skeleton: obsSkel,
                maxDepth: obsDepth,
                maxNodes: obsNodes,
                maxVisited: 2000,
                timeoutMs: 1200,
                interactiveOnly: obsInter,
                query: obsQuery,
                forceSubView: true,
                reqKey: reqKey
            )
            let obsFormat = ((obs["format"] as? String) ?? "json").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            obsOut["snapshotId"] = dump.snapshotId
            obsOut["isSubView"] = dump.isSubView
            obsOut["format"] = obsFormat == "compact" ? "compact" : "json"
            obsOut["nodeCount"] = dump.nodes.count
            obsOut["truncated"] = dump.truncated
            obsOut["elapsedMs"] = dump.elapsedMs
            if obsFormat == "compact" {
                obsOut["tree"] = formatCompactAXTree(dump.nodes)
            } else {
                obsOut["nodes"] = dump.nodes
            }
            scanTargets.append(dump.nodes)
        }

        if obsIncludeShot, let shotWid = effectiveWid {
            try enforceReadPolicy(bundleId: targetApp.bundleIdentifier, appName: targetApp.localizedName)
            if let cap = try? captureScreenOrWindow(
                windowId: shotWid,
                region: nil,
                outputPath: nil,
                format: "jpeg",
                resampleToLogical: true,
                includeEncodedData: !obsGrid,
                reqKey: reqKey
            ) {
                var finalPath = cap.savedPath
                var finalData = cap.encodedData
                var finalBytes = cap.byteLength
                var gridMeta: [String: Any]? = nil
                if obsGrid,
                   let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: cap.savedPath) as CFURL, nil),
                   let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
                    let gr = overlayCoordinateGrid(
                        on: cg,
                        logicalW: cap.logicalWidthExact,
                        logicalH: cap.logicalHeightExact,
                        labelOffsetX: 0,
                        labelOffsetY: 0,
                        requestedStep: obsGridStep
                    )
                    if let encoded = try? encodeCGImageData(gr.image, format: "jpeg") {
                        let destURL = screenshotDir.appendingPathComponent("desktop-batch-grid-\(UUID().uuidString.prefix(8)).jpg")
                        if (try? encoded.write(to: destURL, options: [.atomic])) != nil {
                            if cap.savedPath != destURL.path {
                                try? FileManager.default.removeItem(atPath: cap.savedPath)
                            }
                            finalPath = destURL.path
                            finalData = encoded
                            finalBytes = encoded.count
                            gridMeta = ["enabled": true, "stepPoints": gr.stepPoints]
                        }
                    }
                }
                var shotMeta: [String: Any] = [
                    "filePath": finalPath,
                    "byteLength": finalBytes,
                    "captureBackend": cap.captureBackend,
                    "imageSizePoints": ["width": cap.logicalWidth, "height": cap.logicalHeight],
                    "screenOriginOffset": ["x": safeRoundedInt(cap.originX), "y": safeRoundedInt(cap.originY)],
                    "totalMs": cap.totalMs,
                ]
                if let gm = gridMeta { shotMeta["grid"] = gm }
                obsOut["screenshot"] = shotMeta
                obsImageData = finalData
                obsImageMime = cap.mimeType
            }
        }
        if !obsOut.isEmpty {
            out["observation"] = obsOut
        }
    }
    out["contentSecurity"] = buildContentSecurity(
        sourceKind: "desktop_ax_batch",
        sourceOrigin: targetApp.bundleIdentifier ?? targetApp.localizedName ?? "unknown",
        payload: scanTargets
    )
    return (out, obsImageData, obsImageMime)
}
