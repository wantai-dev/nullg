import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Native Menu Invocation, Window Frame Control, App Lifecycle & Rich Clipboard (v1.7.0)

private func verifyRegularNonSymlinkFile(_ rawPath: String, paramName: String) throws -> URL {
    guard !rawPath.isEmpty, !rawPath.contains("\0") else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: \(paramName) must be a non-empty file path without NUL bytes."
        ])
    }
    let expanded = (rawPath as NSString).expandingTildeInPath
    guard expanded.hasPrefix("/") else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: \(paramName) must be an absolute file path."
        ])
    }
    let nsExpanded = expanded as NSString
    let parentDir = nsExpanded.deletingLastPathComponent
    let fileName = nsExpanded.lastPathComponent
    guard !fileName.isEmpty, fileName != ".", fileName != ".." else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_FILE: \(paramName) must refer to a regular file."
        ])
    }
    var rawSt = stat()
    guard Darwin.lstat(expanded, &rawSt) == 0 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "FILE_NOT_FOUND: \(paramName) does not exist."
        ])
    }
    if (rawSt.st_mode & S_IFMT) == S_IFLNK {
        throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
            NSLocalizedDescriptionKey: "SYMLINK_REJECTED: \(paramName) must not be a symbolic link."
        ])
    }
    guard let realParentPtr = Darwin.realpath(parentDir, nil) else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "FILE_NOT_FOUND: parent directory for \(paramName) is inaccessible."
        ])
    }
    defer { Darwin.free(realParentPtr) }
    let realParent = String(cString: realParentPtr)
    let canonicalPath = (realParent as NSString).appendingPathComponent(fileName)
    var st = stat()
    guard Darwin.lstat(canonicalPath, &st) == 0 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "FILE_NOT_FOUND: \(paramName) does not exist."
        ])
    }
    if (st.st_mode & S_IFMT) == S_IFLNK {
        throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
            NSLocalizedDescriptionKey: "SYMLINK_REJECTED: \(paramName) must not be a symbolic link."
        ])
    }
    guard (st.st_mode & S_IFMT) == S_IFREG else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_FILE: \(paramName) must be a regular file."
        ])
    }
    return URL(fileURLWithPath: canonicalPath)
}

private func findUniqueMenuChild(in container: AXUIElement, segment: String, expectedRole: String?) throws -> (element: AXUIElement, title: String) {
    applyAXMessagingTimeout(container)
    let children: [AXUIElement] = axAttr(container, kAXChildrenAttribute as String) ?? []
    let segTrim = segment.trimmingCharacters(in: .whitespacesAndNewlines)
    let segLower = segTrim.lowercased()

    var exactHits: [(AXUIElement, String)] = []
    var ciHits: [(AXUIElement, String)] = []
    var available: [String] = []

    for child in children {
        applyAXMessagingTimeout(child)
        let fp = axFingerprintAttrs(child)
        if let wantRole = expectedRole, fp.role != wantRole { continue }
        let t = fp.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = !t.isEmpty ? t : fp.desc.trimmingCharacters(in: .whitespacesAndNewlines)
        if label.isEmpty { continue }
        if available.count < 24 { available.append(label) }
        if label == segTrim {
            exactHits.append((child, label))
        } else if label.lowercased() == segLower {
            ciHits.append((child, label))
        }
    }

    if exactHits.count == 1 { return exactHits[0] }
    if exactHits.count > 1 {
        throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
            NSLocalizedDescriptionKey: "AMBIGUOUS_MENU_ITEM: \(exactHits.count) menu entries exactly match '\(segTrim)'."
        ])
    }
    if ciHits.count == 1 { return ciHits[0] }
    if ciHits.count > 1 {
        throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
            NSLocalizedDescriptionKey: "AMBIGUOUS_MENU_ITEM: \(ciHits.count) menu entries case-insensitively match '\(segTrim)'."
        ])
    }
    throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
        NSLocalizedDescriptionKey: "MENU_ITEM_NOT_FOUND: segment '\(segTrim)' not found (available: \(available))."
    ])
}

func invokeAXMenu(
    app: NSRunningApplication,
    path segments: [String],
    confirmSensitive: Bool = false,
    reqKey: String? = nil
) throws -> [String: Any] {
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
    let clean = segments.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    guard !clean.isEmpty, clean.count <= 8 else {
        throw NSError(domain: "agy.computer-use", code: 49, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: menu path must contain 1..8 non-empty segments (e.g. [\"File\", \"New Window\"])."
        ])
    }
    let joinedPath = clean.joined(separator: " > ")
    try enforceWritePolicy(
        bundleId: app.bundleIdentifier,
        appName: app.localizedName,
        targetLabel: joinedPath,
        confirmSensitive: confirmSensitive,
        kind: .click
    )

    let appElem = makeTimedAppElement(pid: app.processIdentifier)
    guard let menuBar: AXUIElement = axAttr(appElem, kAXMenuBarAttribute as String) else {
        throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
            NSLocalizedDescriptionKey: "MENU_BAR_UNAVAILABLE: app '\(app.localizedName ?? "unknown")' has no accessible AXMenuBar."
        ])
    }

    var current = menuBar
    var resolvedTitles: [String] = []
    for (idx, seg) in clean.enumerated() {
        try throwIfCancelled(reqKey)
        let expectedRole = (idx == 0) ? "AXMenuBarItem" : "AXMenuItem"
        let hit = try findUniqueMenuChild(in: current, segment: seg, expectedRole: expectedRole)
        let enabledVal: NSNumber? = axAttr(hit.element, kAXEnabledAttribute as String)
        if let en = enabledVal, !en.boolValue {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                NSLocalizedDescriptionKey: "MENU_ITEM_DISABLED: '\(hit.title)' in path '\(joinedPath)' is disabled."
            ])
        }
        resolvedTitles.append(hit.title)
        if idx == clean.count - 1 {
            try enforceWritePolicy(
                bundleId: app.bundleIdentifier,
                appName: app.localizedName,
                targetLabel: resolvedTitles.joined(separator: " > "),
                confirmSensitive: confirmSensitive,
                kind: .click
            )
            applyAXMessagingTimeout(hit.element)
            let err = AXUIElementPerformAction(hit.element, kAXPressAction as CFString)
            guard err == .success else {
                throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                    NSLocalizedDescriptionKey: "MENU_PRESS_FAILED: AXPress on '\(resolvedTitles.joined(separator: " > "))' returned AXError \(err.rawValue)."
                ])
            }
            return [
                "ok": true,
                "pid": app.processIdentifier,
                "appName": app.localizedName ?? "",
                "path": resolvedTitles,
            ]
        }
        // Descend into the item's child AXMenu (without forcing cursor movement)
        let subChildren: [AXUIElement] = axAttr(hit.element, kAXChildrenAttribute as String) ?? []
        let subMenus = subChildren.filter { (axAttr($0, kAXRoleAttribute as String) ?? "") == "AXMenu" }
        guard subMenus.count == 1 else {
            throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
                NSLocalizedDescriptionKey: "MENU_SUBMENU_UNAVAILABLE: '\(hit.title)' exposed \(subMenus.count) AXMenu children (expected 1)."
            ])
        }
        current = subMenus[0]
    }
    throw NSError(domain: "agy.computer-use", code: 47, userInfo: [
        NSLocalizedDescriptionKey: "MENU_ITEM_NOT_FOUND: empty menu traversal."
    ])
}

func handleWindowControl(args: [String: Any], reqKey: String?) throws -> [String: Any] {
    try throwIfCancelled(reqKey)
    guard let rawAction = args["action"] as? String else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "action is required."])
    }
    let action = rawAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)
    let wid = try parseOptionalWindowId(args)
    let pidVal = try parseOptionalPid(args)
    let appName = try parseOptionalAppName(args)
    let targetApp = try resolveRunningAppStrict(
        appName: appName,
        pid: pidVal,
        windowId: wid,
        allowFrontmostFallback: false,
        requireKnownBundleIdForWindow: wid != nil
    )
    try enforceWritePolicy(
        bundleId: targetApp.bundleIdentifier,
        appName: targetApp.localizedName,
        targetLabel: "window_\(action)",
        confirmSensitive: confirmSensitive,
        kind: .click
    )
    let locked = isScreenLocked()
    if locked {
        throw NSError(domain: "agy.computer-use", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "macOS screen is currently locked (CGSSessionScreenIsLocked=1)."
        ])
    }
    guard AXIsProcessTrusted() else {
        throw NSError(domain: "agy.computer-use", code: 30, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission not granted."
        ])
    }

    let appElem = makeTimedAppElement(pid: targetApp.processIdentifier)
    func resolveSingleWindow() throws -> (element: AXUIElement, windowId: UInt32?) {
        let wins = try resolveTargetAXWindows(appElem: appElem, windowId: wid)
        if let wantTitle = (args["windowTitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !wantTitle.isEmpty {
            let lower = wantTitle.lowercased()
            let hits = wins.filter { ((axAttr($0.element, kAXTitleAttribute as String) ?? "") as String).lowercased().contains(lower) }
            if hits.count == 1 { return hits[0] }
            if hits.count > 1 {
                throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                    NSLocalizedDescriptionKey: "AMBIGUOUS_WINDOW: \(hits.count) windows matched title '\(wantTitle)'. Pass windowId."
                ])
            }
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: no window matched title '\(wantTitle)'."
            ])
        }
        guard wins.count == 1 else {
            let ids = wins.compactMap { $0.windowId }
            throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                NSLocalizedDescriptionKey: "AMBIGUOUS_WINDOW: \(targetApp.localizedName ?? "app") has \(wins.count) windows (ids: \(ids)). Pass windowId."
            ])
        }
        return wins[0]
    }

    switch action {
    case "set_frame":
        guard let x = jsonFiniteDouble(args["x"]),
              let y = jsonFiniteDouble(args["y"]),
              let w = jsonFiniteDouble(args["width"]),
              let h = jsonFiniteDouble(args["height"]),
              abs(x) <= 1_000_000, abs(y) <= 1_000_000,
              w >= 40, h >= 40, w <= 100_000, h <= 100_000 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_FRAME: set_frame requires finite in-range x, y, width >= 40, height >= 40."
            ])
        }
        let target = try resolveSingleWindow()
        applyAXMessagingTimeout(target.element)
        var pt = CGPoint(x: x, y: y)
        var sz = CGSize(width: w, height: h)
        guard let posVal = AXValueCreate(.cgPoint, &pt),
              let sizeVal = AXValueCreate(.cgSize, &sz) else {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: "Failed to create AXValue for frame."])
        }
        let pErr = AXUIElementSetAttributeValue(target.element, kAXPositionAttribute as CFString, posVal)
        let sErr = AXUIElementSetAttributeValue(target.element, kAXSizeAttribute as CFString, sizeVal)
        // Re-apply position once if size clamping pushed origin off-screen
        if pErr == .success && sErr == .success {
            _ = AXUIElementSetAttributeValue(target.element, kAXPositionAttribute as CFString, posVal)
        }
        guard pErr == .success || sErr == .success else {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                NSLocalizedDescriptionKey: "SET_FRAME_FAILED: posErr=\(pErr.rawValue), sizeErr=\(sErr.rawValue)."
            ])
        }
        let actual = axFrame(target.element) ?? target.windowId.flatMap { findWindowBounds(windowId: $0) }
        var verified = false
        var actualDict: [String: Any] = [:]
        if let a = actual {
            actualDict = [
                "x": safeRoundedInt(a.origin.x),
                "y": safeRoundedInt(a.origin.y),
                "width": safeRoundedInt(a.width),
                "height": safeRoundedInt(a.height),
            ]
            verified = abs(a.origin.x - x) <= 4 && abs(a.origin.y - y) <= 4
                && abs(a.width - w) <= 4 && abs(a.height - h) <= 4
        }
        var out: [String: Any] = [
            "ok": true,
            "action": "set_frame",
            "pid": targetApp.processIdentifier,
            "appName": targetApp.localizedName ?? "",
            "requestedBounds": ["x": safeRoundedInt(x), "y": safeRoundedInt(y), "width": safeRoundedInt(w), "height": safeRoundedInt(h)],
            "actualBounds": actualDict,
            "verified": verified,
        ]
        if let tw = target.windowId ?? wid { out["windowId"] = tw }
        return out

    case "raise":
        let target = try resolveSingleWindow()
        applyAXMessagingTimeout(target.element)
        let err = AXUIElementPerformAction(target.element, kAXRaiseAction as CFString)
        guard err == .success else {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: "AXRaise failed with AXError \(err.rawValue)."])
        }
        var out: [String: Any] = ["ok": true, "action": "raise", "pid": targetApp.processIdentifier]
        if let tw = target.windowId ?? wid { out["windowId"] = tw }
        return out

    case "minimize", "restore":
        let wantMin = (action == "minimize")
        let target = try resolveSingleWindow()
        applyAXMessagingTimeout(target.element)
        let err = AXUIElementSetAttributeValue(target.element, kAXMinimizedAttribute as CFString, (wantMin ? kCFBooleanTrue : kCFBooleanFalse)!)
        guard err == .success else {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [NSLocalizedDescriptionKey: "AXMinimized=\(wantMin) failed with AXError \(err.rawValue)."])
        }
        let readBack = (axAttr(target.element, kAXMinimizedAttribute as String) as NSNumber?)?.boolValue
        var out: [String: Any] = [
            "ok": true,
            "action": action,
            "pid": targetApp.processIdentifier,
            "minimized": readBack ?? wantMin,
            "verified": readBack == wantMin,
        ]
        if let tw = target.windowId ?? wid { out["windowId"] = tw }
        return out

    case "focus":
        let hasWindowTarget = (wid != nil) || !((args["windowTitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "").isEmpty
        var singleTarget: (element: AXUIElement, windowId: UInt32?)? = nil
        if hasWindowTarget {
            // Fail closed before activating if the requested window does not exist or is ambiguous.
            singleTarget = try resolveSingleWindow()
        }
        let expectedWid = singleTarget?.windowId ?? wid
        let deadline = CFAbsoluteTimeGetCurrent() + 0.65

        func checkFocusState() -> (appFrontmost: Bool, windowFocused: Bool, frontPid: Int32, frontApp: String, focusedWid: UInt32?) {
            let front = NSWorkspace.shared.frontmostApplication
            let fPid = front?.processIdentifier ?? -1
            let fName = front?.localizedName ?? ""
            let appOk = (fPid == targetApp.processIdentifier) && !targetApp.isTerminated
            if !hasWindowTarget {
                return (appOk, true, fPid, fName, nil)
            }
            var focusedWid: UInt32? = nil
            var winOk = false
            if appOk, let rawFocused: AXUIElement = axAttr(appElem, kAXFocusedWindowAttribute as String) {
                focusedWid = axWindowId(of: rawFocused)
                if let expEl = singleTarget?.element, CFEqual(rawFocused, expEl) {
                    winOk = true
                } else if let ew = expectedWid, let fw = focusedWid, ew == fw {
                    winOk = true
                }
            }
            return (appOk, winOk, fPid, fName, focusedWid)
        }

        if let target = singleTarget {
            applyAXMessagingTimeout(target.element)
            _ = AXUIElementPerformAction(target.element, kAXRaiseAction as CFString)
        }
        _ = targetApp.activate(options: [.activateAllWindows])

        var state = checkFocusState()
        let firstPhaseLimit = min(deadline, CFAbsoluteTimeGetCurrent() + 0.16)
        while !(state.appFrontmost && state.windowFocused) && CFAbsoluteTimeGetCurrent() < firstPhaseLimit {
            try throwIfCancelled(reqKey)
            usleep(25_000)
            state = checkFocusState()
        }

        var fallbackUsed = false
        if !(state.appFrontmost && state.windowFocused),
           !targetApp.isTerminated,
           let bundleURL = targetApp.bundleURL,
           CFAbsoluteTimeGetCurrent() < deadline {
            fallbackUsed = true
            final class FocusOpenGate: @unchecked Sendable {
                private let lock = NSLock()
                private var expired = false
                private var launchedPid: Int32? = nil
                func expire() { lock.lock(); expired = true; lock.unlock() }
                func complete(pid: Int32?) -> Bool {
                    lock.lock(); defer { lock.unlock() }
                    if expired { return false }
                    launchedPid = pid
                    return true
                }
                func resultPid() -> Int32? { lock.lock(); defer { lock.unlock() }; return launchedPid }
            }
            let gate = FocusOpenGate()
            let sem = DispatchSemaphore(value: 0)
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            cfg.createsNewApplicationInstance = false
            cfg.hides = false
            NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { app, _ in
                _ = gate.complete(pid: app?.processIdentifier)
                sem.signal()
            }
            let remSec = max(0.05, min(0.35, deadline - CFAbsoluteTimeGetCurrent()))
            let waitRes = sem.wait(timeout: .now() + remSec)
            if waitRes == .timedOut || requestTracker.isCancelled(reqKey) {
                gate.expire()
                try throwIfCancelled(reqKey)
            } else if let lp = gate.resultPid(), lp == targetApp.processIdentifier, !targetApp.isTerminated {
                if let target = singleTarget {
                    applyAXMessagingTimeout(target.element)
                    _ = AXUIElementPerformAction(target.element, kAXRaiseAction as CFString)
                }
            }
            state = checkFocusState()
            while !(state.appFrontmost && state.windowFocused) && CFAbsoluteTimeGetCurrent() < deadline {
                try throwIfCancelled(reqKey)
                usleep(25_000)
                state = checkFocusState()
            }
        }

        let fullyVerified = state.appFrontmost && state.windowFocused
        var reason: String? = nil
        if targetApp.isTerminated {
            reason = "TARGET_APP_TERMINATED"
        } else if !state.appFrontmost {
            reason = "APP_NOT_FRONTMOST"
        } else if hasWindowTarget && !state.windowFocused {
            reason = "FOCUSED_WINDOW_MISMATCH"
        }
        var out: [String: Any] = [
            "ok": true,
            "action": "focus",
            "activated": state.appFrontmost,
            "appVerified": state.appFrontmost,
            "verified": fullyVerified,
            "fallbackUsed": fallbackUsed,
            "pid": targetApp.processIdentifier,
            "appName": targetApp.localizedName ?? "",
            "actualFrontmostPid": state.frontPid,
            "actualFrontmostApp": state.frontApp,
        ]
        if hasWindowTarget {
            out["windowVerified"] = state.windowFocused
        }
        if let ew = expectedWid {
            out["windowId"] = ew
            out["requestedWindowId"] = ew
        }
        if let fw = state.focusedWid {
            out["actualFocusedWindowId"] = fw
        }
        if let r = reason {
            out["reason"] = r
        }
        return out

    default:
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "Unknown window_control action '\(action)'. Allowed: set_frame, raise, minimize, restore, focus."
        ])
    }
}

private func discoverInstalledApps(limit: Int = 300) -> [(name: String, bundleId: String, path: String)] {
    let fm = FileManager.default
    let roots = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        homeDir.appendingPathComponent("Applications").path,
    ]
    var out: [(String, String, String)] = []
    var seenBids = Set<String>()
    for root in roots {
        guard let entries = try? fm.contentsOfDirectory(atPath: root) else { continue }
        for entry in entries.sorted() where entry.hasSuffix(".app") {
            let full = (root as NSString).appendingPathComponent(entry)
            let plistPath = (full as NSString).appendingPathComponent("Contents/Info.plist")
            guard let dict = NSDictionary(contentsOfFile: plistPath) else { continue }
            let bid = (dict["CFBundleIdentifier"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if bid.isEmpty || seenBids.contains(bid.lowercased()) { continue }
            seenBids.insert(bid.lowercased())
            let display = (dict["CFBundleDisplayName"] as? String)
                ?? (dict["CFBundleName"] as? String)
                ?? String(entry.dropLast(4))
            out.append((display, bid, full))
            if out.count >= limit { return out }
        }
    }
    return out
}

func handleDesktopApp(args: [String: Any], reqKey: String?) throws -> [String: Any] {
    try throwIfCancelled(reqKey)
    guard let rawAction = args["action"] as? String else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [NSLocalizedDescriptionKey: "action is required."])
    }
    let action = rawAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let confirmSensitive = try parseOptionalBool(args, key: "confirmSensitive", defaultValue: false)

    switch action {
    case "list":
        let includeInstalled = try parseOptionalBool(args, key: "includeInstalled", defaultValue: false)
        let queryLower = ((args["query"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var rows: [[String: Any]] = []
        var runningBids = Set<String>()
        for app in NSWorkspace.shared.runningApplications {
            if app.activationPolicy != .regular { continue }
            let name = app.localizedName ?? ""
            let bid = app.bundleIdentifier ?? ""
            if !bid.isEmpty { runningBids.insert(bid.lowercased()) }
            if !queryLower.isEmpty && !name.lowercased().contains(queryLower) && !bid.lowercased().contains(queryLower) {
                continue
            }
            rows.append([
                "appName": name,
                "bundleId": bid,
                "pid": app.processIdentifier,
                "running": true,
                "active": app.isActive,
                "hidden": app.isHidden,
            ])
        }
        if includeInstalled {
            for item in discoverInstalledApps() {
                if runningBids.contains(item.bundleId.lowercased()) { continue }
                if !queryLower.isEmpty && !item.name.lowercased().contains(queryLower) && !item.bundleId.lowercased().contains(queryLower) {
                    continue
                }
                rows.append([
                    "appName": item.name,
                    "bundleId": item.bundleId,
                    "running": false,
                    "path": item.path,
                ])
            }
        }
        return [
            "ok": true,
            "count": rows.count,
            "includeInstalled": includeInstalled,
            "apps": rows,
            "contentSecurity": buildContentSecurity(sourceKind: "desktop_app", sourceOrigin: "workspace", payload: rows),
        ]

    case "launch":
        let bid = (args["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let appName = (args["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let activate = try parseOptionalBool(args, key: "activate", defaultValue: false)

        var appURL: URL? = nil
        var resolvedBid = bid
        if let b = bid, !b.isEmpty {
            appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b)
        } else if let name = appName, !name.isEmpty {
            let lower = name.lowercased()
            let installed = discoverInstalledApps()
            if let exact = installed.first(where: { $0.name.lowercased() == lower || $0.bundleId.lowercased() == lower }) {
                appURL = URL(fileURLWithPath: exact.path)
                resolvedBid = exact.bundleId
            } else {
                let matches = installed.filter { $0.name.lowercased().contains(lower) }
                if matches.count == 1 {
                    appURL = URL(fileURLWithPath: matches[0].path)
                    resolvedBid = matches[0].bundleId
                } else if matches.count > 1 {
                    throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                        NSLocalizedDescriptionKey: "AMBIGUOUS_APP: '\(name)' matched \(matches.map { $0.bundleId }). Pass bundleId."
                    ])
                }
            }
        } else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "launch requires 'bundleId' or 'app'."
            ])
        }
        guard let targetURL = appURL else {
            throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "APP_NOT_FOUND: application '\(bid ?? appName ?? "")' is not installed."
            ])
        }
        try enforceWritePolicy(bundleId: resolvedBid, appName: appName, targetLabel: "launch_app", confirmSensitive: confirmSensitive, kind: .click)

        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = activate
        cfg.hides = false
        final class LaunchBox: @unchecked Sendable {
            private let lock = NSLock()
            var app: NSRunningApplication?
            var error: Error?
            func set(_ a: NSRunningApplication?, _ e: Error?) {
                lock.lock(); app = a; error = e; lock.unlock()
            }
            func get() -> (NSRunningApplication?, Error?) {
                lock.lock(); defer { lock.unlock() }; return (app, error)
            }
        }
        let sem = DispatchSemaphore(value: 0)
        let box = LaunchBox()
        NSWorkspace.shared.openApplication(at: targetURL, configuration: cfg) { launched, err in
            box.set(launched, err)
            sem.signal()
        }
        if sem.wait(timeout: .now() + .seconds(10)) == .timedOut {
            throw NSError(domain: "agy.computer-use", code: 58, userInfo: [
                NSLocalizedDescriptionKey: "LAUNCH_TIMEOUT: timed out launching \(targetURL.lastPathComponent)."
            ])
        }
        let (launched, launchErr) = box.get()
        if let err = launchErr {
            throw NSError(domain: "agy.computer-use", code: 48, userInfo: [
                NSLocalizedDescriptionKey: "LAUNCH_FAILED: \(err.localizedDescription)"
            ])
        }
        let launchedPid = launched?.processIdentifier ?? 0
        var actuallyFrontmost = false
        if activate && launchedPid > 0 {
            let verifyDeadline = CFAbsoluteTimeGetCurrent() + 0.30
            while CFAbsoluteTimeGetCurrent() < verifyDeadline {
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == launchedPid {
                    actuallyFrontmost = true
                    break
                }
                usleep(25_000)
            }
        }
        return [
            "ok": true,
            "action": "launch",
            "activated": activate ? actuallyFrontmost : false,
            "verified": !activate || actuallyFrontmost,
            "pid": launchedPid,
            "bundleId": launched?.bundleIdentifier ?? (resolvedBid ?? ""),
            "appName": launched?.localizedName ?? targetURL.deletingPathExtension().lastPathComponent,
        ]

    case "quit", "kill":
        let pidVal = try parseOptionalPid(args)
        let bundleId = (args["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let appName = (args["app"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if pidVal == nil && bundleId.isEmpty && appName.isEmpty {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: desktop_app \(action) requires an explicit 'bundleId', 'app', or 'pid'."
            ])
        }
        let target: NSRunningApplication?
        if let p = pidVal {
            target = resolveRunningApp(appName: nil, pid: p)
        } else if !bundleId.isEmpty {
            target = try resolveRunningAppExactBundleId(bundleId)
        } else {
            target = resolveRunningApp(appName: appName, pid: nil)
        }
        guard let target = target else {
            let desc = !bundleId.isEmpty ? bundleId : (!appName.isEmpty ? appName : String(pidVal ?? 0))
            throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "Running application not found for '\(desc)'."
            ])
        }
        if action == "kill" && !confirmSensitive {
            throw NSError(domain: "agy.computer-use", code: 62, userInfo: [
                NSLocalizedDescriptionKey: "APPROVAL_REQUIRED: force-killing '\(target.localizedName ?? "app")' (pid=\(target.processIdentifier)) may cause unsaved data loss. Pass confirmSensitive: true after user approval, or use action='quit'."
            ])
        }
        try enforceWritePolicy(bundleId: target.bundleIdentifier, appName: target.localizedName, targetLabel: "app_\(action)", confirmSensitive: confirmSensitive, kind: .write)
        let ok = (action == "kill") ? target.forceTerminate() : target.terminate()
        return [
            "ok": ok,
            "action": action,
            "pid": target.processIdentifier,
            "bundleId": target.bundleIdentifier ?? "",
            "appName": target.localizedName ?? "",
        ]

    default:
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "Unknown desktop_app action '\(action)'. Allowed: list, launch, quit, kill."
        ])
    }
}

func handleRichClipboard(args: [String: Any]) throws -> [String: Any] {
    guard let action = args["action"] as? String else {
        throw NSError(domain: "agy.computer-use", code: 45, userInfo: [NSLocalizedDescriptionKey: "action is required."])
    }
    let pb = NSPasteboard.general
    let typeNames = (pb.types ?? []).map { $0.rawValue }
    if action == "read" {
        let includeText = try parseOptionalBool(args, key: "includeText", defaultValue: true)
        if !includeText {
            return [
                "types": typeNames,
                "includeText": false,
                "contentSecurity": buildContentSecurity(sourceKind: "desktop_clipboard", sourceOrigin: "system_pasteboard", payload: typeNames),
            ]
        }
        let str = pb.string(forType: .string) ?? ""
        return [
            "types": typeNames,
            "text": str,
            "length": str.count,
            "contentSecurity": buildContentSecurity(sourceKind: "desktop_clipboard", sourceOrigin: "system_pasteboard", payload: str),
        ]
    }
    if action == "write" {
        let hasText = args["text"] != nil && !(args["text"] is NSNull)
        let hasImg = args["imagePath"] != nil && !(args["imagePath"] is NSNull)
        let hasFile = args["filePath"] != nil && !(args["filePath"] is NSNull)
        let providedCount = (hasText ? 1 : 0) + (hasImg ? 1 : 0) + (hasFile ? 1 : 0)
        if providedCount != 1 {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: pass exactly one of 'text', 'imagePath', or 'filePath' to desktop_clipboard write."
            ])
        }
        if hasImg {
            guard let imgPath = args["imagePath"] as? String else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_PARAM: 'imagePath' must be a string."
                ])
            }
            let url = try verifyRegularNonSymlinkFile(imgPath, paramName: "imagePath")
            let fd = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
            guard fd >= 0 else {
                throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                    NSLocalizedDescriptionKey: "SYMLINK_REJECTED: cannot safely open imagePath without following symlinks."
                ])
            }
            defer { Darwin.close(fd) }
            var fst = stat()
            guard Darwin.fstat(fd, &fst) == 0, (fst.st_mode & S_IFMT) == S_IFREG, fst.st_size <= 64 * 1024 * 1024 else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_IMAGE: imagePath must be a regular file <= 64 MiB."
                ])
            }
            let fh = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
            let data = fh.readDataToEndOfFile()
            guard let img = NSImage(data: data) else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_IMAGE: failed to load image for pasteboard."
                ])
            }
            pb.clearContents()
            let ok = pb.writeObjects([img])
            return [
                "ok": ok,
                "kind": "image",
                "types": (pb.types ?? []).map { $0.rawValue },
            ]
        }
        if hasFile {
            guard let fPath = args["filePath"] as? String else {
                throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                    NSLocalizedDescriptionKey: "INVALID_PARAM: 'filePath' must be a string."
                ])
            }
            let url = try verifyRegularNonSymlinkFile(fPath, paramName: "filePath")
            pb.clearContents()
            let ok = pb.writeObjects([url as NSURL])
            return [
                "ok": ok,
                "kind": "file_url",
                "types": (pb.types ?? []).map { $0.rawValue },
            ]
        }
        guard let str = args["text"] as? String else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: 'text' must be a string."
            ])
        }
        pb.clearContents()
        let ok = pb.setString(str, forType: .string)
        return [
            "ok": ok,
            "kind": "text",
            "length": str.count,
            "types": (pb.types ?? []).map { $0.rawValue },
        ]
    }
    throw NSError(domain: "agy.computer-use", code: 46, userInfo: [NSLocalizedDescriptionKey: "Unknown clipboard action: \(action)"])
}
