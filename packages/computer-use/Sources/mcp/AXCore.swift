import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Accessibility (AXUIElement)

func axAttr<T>(_ elem: AXUIElement, _ attr: String) -> T? {
    var val: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, attr as CFString, &val)
    guard err == .success, let unwrapped = val else { return nil }
    return unwrapped as? T
}

func axChildCount(_ elem: AXUIElement) -> Int {
    var count: CFIndex = 0
    let err = AXUIElementGetAttributeValueCount(elem, kAXChildrenAttribute as CFString, &count)
    if err == .success {
        return max(0, Int(count))
    }
    if err == .noValue || err == .attributeUnsupported {
        return 0
    }
    let children: [AXUIElement]? = axAttr(elem, kAXChildrenAttribute as String)
    return children?.count ?? 0
}

func axDecodeRect(posAny: Any, sizeAny: Any) -> CGRect? {
    let pv = posAny as AnyObject
    let sv = sizeAny as AnyObject
    guard CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID() else {
        return nil
    }
    let pAx = pv as! AXValue
    let sAx = sv as! AXValue
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetType(pAx) == .cgPoint,
          AXValueGetType(sAx) == .cgSize,
          AXValueGetValue(pAx, .cgPoint, &pt),
          AXValueGetValue(sAx, .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func axDecodeValueString(_ raw: Any, maxLen: Int = 240) -> String {
    let obj = raw as AnyObject
    if CFGetTypeID(obj) == AXValueGetTypeID() { return "" }
    if let s = raw as? String {
        return String(s.prefix(maxLen))
    }
    if let n = raw as? NSNumber {
        return n.stringValue
    }
    return ""
}

func axContainerAttrs(_ elem: AXUIElement) -> (title: String, desc: String, frame: CGRect?) {
    let attrs: CFArray = [
        kAXTitleAttribute as CFString,
        kAXDescriptionAttribute as CFString,
        kAXPositionAttribute as CFString,
        kAXSizeAttribute as CFString,
    ] as CFArray
    var valuesRef: CFArray?
    if AXUIElementCopyMultipleAttributeValues(elem, attrs, [], &valuesRef) == .success,
       let arr = valuesRef as? [Any], arr.count == 4 {
        let title = (arr[0] as? String) ?? ""
        let desc = (arr[1] as? String) ?? ""
        let frame = axDecodeRect(posAny: arr[2], sizeAny: arr[3])
        return (title, desc, frame)
    }
    let title: String = axAttr(elem, kAXTitleAttribute as String) ?? ""
    let desc: String = axAttr(elem, kAXDescriptionAttribute as String) ?? ""
    return (title, desc, axFrame(elem))
}

struct AXBatchedFullNode {
    let role: String
    let title: String
    let desc: String
    let value: String
    let subrole: String
    let frame: CGRect?
    let children: [AXUIElement]?
}

private let fullNodeAttrsWithChildren: CFArray = [
    kAXRoleAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
    kAXValueAttribute as CFString,
    kAXSubroleAttribute as CFString,
    kAXPositionAttribute as CFString,
    kAXSizeAttribute as CFString,
    kAXChildrenAttribute as CFString,
] as CFArray

private let fullNodeAttrsNoChildren: CFArray = [
    kAXRoleAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
    kAXValueAttribute as CFString,
    kAXSubroleAttribute as CFString,
    kAXPositionAttribute as CFString,
    kAXSizeAttribute as CFString,
] as CFArray

private let lightNodeAttrsWithChildren: CFArray = [
    kAXRoleAttribute as CFString,
    kAXChildrenAttribute as CFString,
] as CFArray

private let fingerprintAttrs: CFArray = [
    kAXRoleAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
] as CFArray

func axNodeLightAttrs(_ elem: AXUIElement, includeChildren: Bool) -> (role: String, children: [AXUIElement]?) {
    if !includeChildren {
        return (axAttr(elem, kAXRoleAttribute as String) ?? "", nil)
    }
    var valuesRef: CFArray?
    if AXUIElementCopyMultipleAttributeValues(elem, lightNodeAttrsWithChildren, [], &valuesRef) == .success,
       let arr = valuesRef as? [Any], arr.count == 2 {
        let role = (arr[0] as? String) ?? ""
        let children = arr[1] as? [AXUIElement]
        return (role, children)
    }
    return (axAttr(elem, kAXRoleAttribute as String) ?? "", axAttr(elem, kAXChildrenAttribute as String))
}

func axNodeFullAttrs(_ elem: AXUIElement, includeChildren: Bool, maxValueLen: Int = 120) -> AXBatchedFullNode {
    let attrs = includeChildren ? fullNodeAttrsWithChildren : fullNodeAttrsNoChildren
    let expectCount = includeChildren ? 8 : 7
    var valuesRef: CFArray?
    if AXUIElementCopyMultipleAttributeValues(elem, attrs, [], &valuesRef) == .success,
       let arr = valuesRef as? [Any], arr.count == expectCount {
        let role = (arr[0] as? String) ?? ""
        let title = (arr[1] as? String) ?? ""
        let desc = (arr[2] as? String) ?? ""
        let subrole = (arr[4] as? String) ?? ""
        let isSensitive: Bool
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
            isSensitive = true
        } else if role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox" {
            if isSensitiveAXTextHint("\(title) \(desc)") {
                isSensitive = true
            } else {
                let ident: String = axAttr(elem, "AXIdentifier") ?? ""
                let placeholder: String = axAttr(elem, "AXPlaceholderValue") ?? ""
                isSensitive = isSensitiveAXTextHint("\(ident) \(placeholder)")
            }
        } else {
            isSensitive = false
        }
        let value = isSensitive ? "" : axDecodeValueString(arr[3], maxLen: maxValueLen)
        let frame = axDecodeRect(posAny: arr[5], sizeAny: arr[6])
        let children: [AXUIElement]? = includeChildren ? (arr[7] as? [AXUIElement]) : nil
        return AXBatchedFullNode(role: role, title: title, desc: desc, value: value, subrole: subrole, frame: frame, children: children)
    }
    let role: String = axAttr(elem, kAXRoleAttribute as String) ?? ""
    let title: String = axAttr(elem, kAXTitleAttribute as String) ?? ""
    let desc: String = axAttr(elem, kAXDescriptionAttribute as String) ?? ""
    let value = readAXValueString(elem, maxLen: maxValueLen)
    let subrole: String = axAttr(elem, kAXSubroleAttribute as String) ?? ""
    let frame = axFrame(elem)
    let children: [AXUIElement]? = includeChildren ? axAttr(elem, kAXChildrenAttribute as String) : nil
    return AXBatchedFullNode(role: role, title: title, desc: desc, value: value, subrole: subrole, frame: frame, children: children)
}

private let searchNodeAttrsWithChildren: CFArray = [
    kAXRoleAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
    kAXChildrenAttribute as CFString,
] as CFArray

private let searchNodeAttrsNoChildren: CFArray = [
    kAXRoleAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
] as CFArray

private let safeValueLabelAXRoles: Set<String> = [
    "AXStaticText", "AXMenuItem", "AXButton", "AXLink", "AXTab", "AXRadioButton", "AXCheckBox",
]

func axSearchAttrs(_ elem: AXUIElement, includeChildren: Bool) -> (role: String, title: String, desc: String, children: [AXUIElement]?) {
    let attrs = includeChildren ? searchNodeAttrsWithChildren : searchNodeAttrsNoChildren
    let expectCount = includeChildren ? 4 : 3
    var valuesRef: CFArray?
    if AXUIElementCopyMultipleAttributeValues(elem, attrs, [], &valuesRef) == .success,
       let arr = valuesRef as? [Any], arr.count == expectCount {
        let role = (arr[0] as? String) ?? ""
        let title = (arr[1] as? String) ?? ""
        var desc = (arr[2] as? String) ?? ""
        if title.isEmpty && desc.isEmpty && safeValueLabelAXRoles.contains(role) {
            desc = readAXValueString(elem, maxLen: 160)
        }
        let children: [AXUIElement]? = includeChildren ? (arr[3] as? [AXUIElement]) : nil
        return (role, title, desc, children)
    }
    let role: String = axAttr(elem, kAXRoleAttribute as String) ?? ""
    let title: String = axAttr(elem, kAXTitleAttribute as String) ?? ""
    var desc: String = axAttr(elem, kAXDescriptionAttribute as String) ?? ""
    if title.isEmpty && desc.isEmpty && safeValueLabelAXRoles.contains(role) {
        desc = readAXValueString(elem, maxLen: 160)
    }
    let children: [AXUIElement]? = includeChildren ? axAttr(elem, kAXChildrenAttribute as String) : nil
    return (role, title, desc, children)
}

func axFingerprintAttrs(_ elem: AXUIElement) -> (role: String, title: String, desc: String) {
    var valuesRef: CFArray?
    if AXUIElementCopyMultipleAttributeValues(elem, fingerprintAttrs, [], &valuesRef) == .success,
       let arr = valuesRef as? [Any], arr.count == 3 {
        return (
            (arr[0] as? String) ?? "",
            (arr[1] as? String) ?? "",
            (arr[2] as? String) ?? ""
        )
    }
    return (
        axAttr(elem, kAXRoleAttribute as String) ?? "",
        axAttr(elem, kAXTitleAttribute as String) ?? "",
        axAttr(elem, kAXDescriptionAttribute as String) ?? ""
    )
}

func axFrame(_ elem: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let pv = posRef, let sv = sizeRef,
          CFGetTypeID(pv) == AXValueGetTypeID(),
          CFGetTypeID(sv) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    AXValueGetValue(pv as! AXValue, .cgPoint, &pt)
    AXValueGetValue(sv as! AXValue, .cgSize, &sz)
    return CGRect(origin: pt, size: sz)
}

// Verified Apple first-party system app cross-locale aliases (English/Chinese -> canonical bundleId).
// Third-party apps (e.g. WeChat/Lark variants) are intentionally excluded to avoid edition ambiguity.
private let systemAppBundleAliases: [String: String] = [
    "system settings": "com.apple.systempreferences",
    "system preferences": "com.apple.systempreferences",
    "系统设置": "com.apple.systempreferences",
    "系统偏好设置": "com.apple.systempreferences",
    "finder": "com.apple.finder",
    "访达": "com.apple.finder",
    "calculator": "com.apple.calculator",
    "计算器": "com.apple.calculator",
    "notes": "com.apple.Notes",
    "备忘录": "com.apple.Notes",
    "mail": "com.apple.mail",
    "邮件": "com.apple.mail",
    "calendar": "com.apple.iCal",
    "日历": "com.apple.iCal",
    "messages": "com.apple.MobileSMS",
    "信息": "com.apple.MobileSMS",
    "iphone mirroring": "com.apple.ScreenContinuity",
    "iphone镜像": "com.apple.ScreenContinuity",
    "iphone 镜像": "com.apple.ScreenContinuity",
    "activity monitor": "com.apple.ActivityMonitor",
    "活动监视器": "com.apple.ActivityMonitor",
    "preview": "com.apple.Preview",
    "预览": "com.apple.Preview",
    "terminal": "com.apple.Terminal",
    "终端": "com.apple.Terminal",
    "safari": "com.apple.Safari",
]

func resolveRunningAppByNameStrict(_ rawName: String) throws -> NSRunningApplication? {
    let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: 'app' must be a non-empty string."
        ])
    }
    let lower = trimmed.lowercased()
    let liveApps = NSWorkspace.shared.runningApplications.filter { !$0.isTerminated }

    // 1. Exact bundleIdentifier match (throws AMBIGUOUS_APP when >1 process shares the bundleId).
    if let exactBidApp = try resolveRunningAppExactBundleId(trimmed) {
        return exactBidApp
    }

    // 2. Registered system app alias -> canonical bundleId (strict: never fall through to fuzzy contains).
    if let aliasBid = systemAppBundleAliases[lower] {
        return try resolveRunningAppExactBundleId(aliasBid)
    }

    // 3. Exact localizedName match (require unique match).
    let exactNameHits = liveApps.filter { ($0.localizedName ?? "").lowercased() == lower }
    if exactNameHits.count == 1 { return exactNameHits[0] }
    if exactNameHits.count > 1 {
        let pids = exactNameHits.map { $0.processIdentifier }
        throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
            NSLocalizedDescriptionKey: "AMBIGUOUS_APP: \(exactNameHits.count) running processes matched app name '\(trimmed)' (pids: \(pids)). Pass explicit 'pid' or 'windowId'."
        ])
    }

    // 4. Compatibility substring contains match (require unique match; reject ambiguity).
    let fuzzyHits = liveApps.filter {
        ($0.localizedName ?? "").lowercased().contains(lower)
            || ($0.bundleIdentifier ?? "").lowercased().contains(lower)
    }
    if fuzzyHits.count == 1 { return fuzzyHits[0] }
    if fuzzyHits.count > 1 {
        let desc = fuzzyHits.prefix(6).map { "\($0.localizedName ?? "?")(pid=\($0.processIdentifier))" }.joined(separator: ", ")
        throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
            NSLocalizedDescriptionKey: "AMBIGUOUS_APP: \(fuzzyHits.count) running processes matched '\(trimmed)' (\(desc)). Pass explicit 'pid' or exact bundleId."
        ])
    }
    return nil
}

func resolveRunningAppStrict(
    appName: String?,
    pid: Int32?,
    windowId: UInt32?,
    allowFrontmostFallback: Bool = true,
    requireKnownBundleIdForWindow: Bool = false
) throws -> NSRunningApplication {
    var winOwnerPid: Int32? = nil
    if let wid = windowId {
        guard let info = findWindowBoundsAndPid(windowId: wid), info.pid > 0 else {
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: windowId=\(wid) not found on screen. Call desktop_list_windows first."
            ])
        }
        winOwnerPid = info.pid
    }

    var pidApp: NSRunningApplication? = nil
    if let p = pid {
        guard p > 0, let running = NSRunningApplication(processIdentifier: p), !running.isTerminated else {
            throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "Target application not found for pid=\(p)."
            ])
        }
        pidApp = running
    }

    var namedApp: NSRunningApplication? = nil
    if let name = appName {
        guard let resolved = try resolveRunningAppByNameStrict(name) else {
            throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "Target application not found for '\(name)'."
            ])
        }
        namedApp = resolved
    }

    // Cross-validate every explicitly provided identity dimension (fail-closed on any mismatch).
    if let wp = winOwnerPid, let pa = pidApp, pa.processIdentifier != wp {
        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
            NSLocalizedDescriptionKey: "TARGET_MISMATCH: windowId=\(windowId!) belongs to pid=\(wp), not requested pid=\(pa.processIdentifier)."
        ])
    }
    if let wp = winOwnerPid, let na = namedApp, na.processIdentifier != wp {
        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
            NSLocalizedDescriptionKey: "TARGET_MISMATCH: windowId=\(windowId!) belongs to pid=\(wp), not requested app '\(appName!)' (pid=\(na.processIdentifier))."
        ])
    }
    if let pa = pidApp, let na = namedApp, pa.processIdentifier != na.processIdentifier {
        throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
            NSLocalizedDescriptionKey: "TARGET_MISMATCH: requested pid=\(pa.processIdentifier) does not match app '\(appName!)' (pid=\(na.processIdentifier))."
        ])
    }

    let resolved: NSRunningApplication
    if let pa = pidApp {
        resolved = pa
    } else if let na = namedApp {
        resolved = na
    } else if let wp = winOwnerPid {
        guard let ownerApp = NSRunningApplication(processIdentifier: wp), !ownerApp.isTerminated else {
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: owning process pid=\(wp) for windowId=\(windowId!) is no longer running."
            ])
        }
        resolved = ownerApp
    } else if allowFrontmostFallback {
        guard let front = liveFrontmostApplication(), !front.isTerminated else {
            throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "Target application not found."
            ])
        }
        resolved = front
    } else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: explicit 'windowId', 'pid', or 'app' is required."
        ])
    }

    if windowId != nil && requireKnownBundleIdForWindow {
        let bid = (resolved.bundleIdentifier ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if bid.isEmpty {
            throw NSError(domain: "agy.computer-use", code: 54, userInfo: [
                NSLocalizedDescriptionKey: "TARGET_IDENTITY_UNKNOWN: cannot verify bundleIdentifier for windowId=\(windowId!) (pid=\(resolved.processIdentifier)); refusing unprotected window access."
            ])
        }
    }
    return resolved
}

func resolveRunningApp(appName: String?, pid: Int32?) -> NSRunningApplication? {
    if let p = pid {
        guard p > 0 else { return nil }
        let app = NSRunningApplication(processIdentifier: p)
        return (app?.isTerminated == true) ? nil : app
    }
    if let name = appName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
        return try? resolveRunningAppByNameStrict(name)
    }
    return liveFrontmostApplication()
}

/// Reads the live frontmost application directly via Accessibility IPC when trusted,
/// avoiding stale NSWorkspace.shared.frontmostApplication caches in non-RunLoop CLI processes.
func liveFrontmostApplication() -> NSRunningApplication? {
    if AXIsProcessTrusted() {
        let sysWide = AXUIElementCreateSystemWide()
        applyAXMessagingTimeout(sysWide)
        var appRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(sysWide, kAXFocusedApplicationAttribute as CFString, &appRef) == .success,
           let raw = appRef,
           CFGetTypeID(raw) == AXUIElementGetTypeID() {
            let elem = raw as! AXUIElement
            var pid: pid_t = 0
            if AXUIElementGetPid(elem, &pid) == .success, pid > 0,
               let running = NSRunningApplication(processIdentifier: pid),
               !running.isTerminated {
                return running
            }
        }
    }
    return NSWorkspace.shared.frontmostApplication
}

/// Activates a target application across macOS 14+/26 cooperative-activation boundaries:
/// raises optional target window, asserts AXFrontmost + NSRunningApplication.activate,
/// and guarantees an unstarved NSWorkspace.openApplication fallback when needed.
func activateApplicationWithFallback(
    _ app: NSRunningApplication,
    windowElement: AXUIElement? = nil,
    windowId: UInt32? = nil,
    deadlineSec: Double = 0.90,
    reqKey: String? = nil
) throws -> (activated: Bool, fallbackUsed: Bool) {
    guard !app.isTerminated else { return (false, false) }

    func raiseTargetWindowIfAny() {
        guard AXIsProcessTrusted() else { return }
        if let we = windowElement {
            applyAXMessagingTimeout(we)
            _ = AXUIElementPerformAction(we, kAXRaiseAction as CFString)
            return
        }
        if let wid = windowId {
            let appElem = makeTimedAppElement(pid: app.processIdentifier)
            if let wins: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) {
                for w in wins {
                    if axWindowId(of: w) == wid {
                        applyAXMessagingTimeout(w)
                        _ = AXUIElementPerformAction(w, kAXRaiseAction as CFString)
                        break
                    }
                }
            }
        }
    }

    func assertAXFrontmostAndActivate() {
        if app.isHidden {
            _ = app.unhide()
        }
        if AXIsProcessTrusted() {
            let appElem = makeTimedAppElement(pid: app.processIdentifier)
            _ = AXUIElementSetAttributeValue(appElem, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
        _ = app.activate(options: [.activateAllWindows])
    }

    raiseTargetWindowIfAny()
    assertAXFrontmostAndActivate()

    // Start deadline AFTER initial AX raise so slow AX messaging never starves openApplication fallback.
    let totalBudget = max(0.30, deadlineSec)
    let deadline = CFAbsoluteTimeGetCurrent() + totalBudget
    let phase1Limit = min(deadline, CFAbsoluteTimeGetCurrent() + min(0.20, totalBudget * 0.30))
    while (liveFrontmostApplication()?.processIdentifier ?? -1) != app.processIdentifier
            && CFAbsoluteTimeGetCurrent() < phase1Limit {
        try throwIfCancelled(reqKey)
        usleep(20_000)
    }
    if (liveFrontmostApplication()?.processIdentifier ?? -1) == app.processIdentifier {
        return (true, false)
    }

    var fallbackUsed = false
    if !app.isTerminated, let bundleURL = app.bundleURL {
        fallbackUsed = true
        final class OpenAppGate: @unchecked Sendable {
            private let lock = NSLock()
            private var expired = false
            private var pid: Int32? = nil
            func expire() { lock.lock(); expired = true; lock.unlock() }
            func complete(pid: Int32?) -> Bool {
                lock.lock(); defer { lock.unlock() }
                if expired { return false }
                self.pid = pid
                return true
            }
            func resultPid() -> Int32? { lock.lock(); defer { lock.unlock() }; return pid }
        }
        let gate = OpenAppGate()
        let sem = DispatchSemaphore(value: 0)
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        cfg.createsNewApplicationInstance = false
        cfg.hides = false
        NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { launched, _ in
            _ = gate.complete(pid: launched?.processIdentifier)
            sem.signal()
        }
        let openWaitSec = max(0.35, min(0.60, deadline - CFAbsoluteTimeGetCurrent()))
        let waitRes = sem.wait(timeout: .now() + openWaitSec)
        if waitRes == .timedOut || requestTracker.isCancelled(reqKey) {
            gate.expire()
            try throwIfCancelled(reqKey)
        } else if let lp = gate.resultPid(), lp == app.processIdentifier, !app.isTerminated {
            assertAXFrontmostAndActivate()
            raiseTargetWindowIfAny()
        }
        let postOpenDeadline = max(deadline, CFAbsoluteTimeGetCurrent() + 0.25)
        while (liveFrontmostApplication()?.processIdentifier ?? -1) != app.processIdentifier
                && CFAbsoluteTimeGetCurrent() < postOpenDeadline {
            try throwIfCancelled(reqKey)
            usleep(20_000)
        }
    }

    let ok = (liveFrontmostApplication()?.processIdentifier ?? -1) == app.processIdentifier
    return (ok, fallbackUsed)
}

func resolveRunningAppExactBundleId(_ bundleId: String) throws -> NSRunningApplication? {
    let lower = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty else { return nil }
    let hits = NSWorkspace.shared.runningApplications.filter {
        ($0.bundleIdentifier ?? "").lowercased() == lower && !$0.isTerminated
    }
    if hits.count > 1 {
        let pids = hits.map { $0.processIdentifier }
        throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
            NSLocalizedDescriptionKey: "AMBIGUOUS_APP: \(hits.count) running processes matched bundleId '\(bundleId)' (pids: \(pids)). Pass explicit 'pid'."
        ])
    }
    return hits.first
}

let interactiveAXRoles: Set<String> = [
    "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXComboBox", "AXMenuButton", "AXMenuItem", "AXTab", "AXSlider",
    "AXIncrementor", "AXDisclosureTriangle", "AXSegmentedControl", "AXSwitch", "AXToolbarButton",
]

typealias AXGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
let axGetWindowSymbol: AXGetWindowFn? = {
    guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
        return nil
    }
    return unsafeBitCast(sym, to: AXGetWindowFn.self)
}()

func axWindowId(of elem: AXUIElement) -> UInt32? {
    guard let fn = axGetWindowSymbol else { return nil }
    var wid: CGWindowID = 0
    if fn(elem, &wid) == .success && wid != 0 {
        return UInt32(wid)
    }
    return nil
}

let skeletonContainerAXRoles: Set<String> = [
    "AXWindow", "AXSheet", "AXDrawer", "AXGroup", "AXSplitGroup", "AXScrollArea",
    "AXToolbar", "AXTabGroup", "AXOutline", "AXTable", "AXList", "AXBrowser",
    "AXWebArea", "AXMenuBar", "AXMenu", "AXPopover", "AXSplitter",
]

// Dense data/content containers whose children are rows/cells/DOM/menu items rather than layout chrome.
// In skeleton mode we emit the container with exact childCount + ref (and pruned:true when non-empty)
// without walking its interior; callers drill in on demand with rootRef.
let skeletonOpaqueContainerAXRoles: Set<String> = [
    "AXOutline", "AXTable", "AXList", "AXBrowser", "AXWebArea", "AXMenuBar", "AXMenu",
]

// Non-container leaf roles that hold no structural layout children in skeleton mode.
// Note: AXMenuButton and AXMenuItem are intentionally excluded because they can host open child AXMenu subtrees.
let skeletonLeafAXRoles: Set<String> = [
    "AXStaticText", "AXImage", "AXButton", "AXCheckBox", "AXRadioButton",
    "AXTextField", "AXTextArea", "AXScrollBar", "AXValueIndicator",
    "AXPopUpButton", "AXSlider", "AXIncrementor",
    "AXLink", "AXBusyIndicator", "AXProgressIndicator", "AXColorWell",
    "AXRelevanceIndicator", "AXDisclosureTriangle", "AXSortButton",
    "AXRulerMarker", "AXGrowArea",
]

let axMessagingTimeoutSec: Float = {
    let sec = Float(envDouble("AGY_AX_MSG_TIMEOUT_SEC", defaultValue: 0.8, min: 0.1))
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), sec)
    return sec
}()

func applyAXMessagingTimeout(_ elem: AXUIElement) {
    AXUIElementSetMessagingTimeout(elem, axMessagingTimeoutSec)
}

func inspectWriteTargetsAtPoint(x: Double, y: Double) -> [(bundleId: String?, appName: String?, label: String?)] {
    var cgPid: Int32? = nil
    var cgAppName: String? = nil
    var winTitle: String? = nil
    let selfPid = getpid()
    let pt = CGPoint(x: x, y: y)
    if let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for item in infoList {
            let layer = (item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            if layer < 0 { continue }
            let alpha = (item[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            if alpha <= 0.01 { continue }
            let pid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
            if pid <= 0 || pid == selfPid { continue }
            guard let boundsDict = item[kCGWindowBounds as String] as? NSDictionary else { continue }
            var rect = CGRect.zero
            guard CGRectMakeWithDictionaryRepresentation(boundsDict, &rect), rect.contains(pt) else { continue }
            cgPid = pid
            cgAppName = item[kCGWindowOwnerName as String] as? String
            winTitle = item[kCGWindowName as String] as? String
            break
        }
    }

    var axHitPid: Int32? = nil
    var labelParts: [String] = []
    if let wt = winTitle, !wt.isEmpty { labelParts.append(wt) }

    if AXIsProcessTrusted() {
        let sysWide = AXUIElementCreateSystemWide()
        applyAXMessagingTimeout(sysWide)
        var hitElem: AXUIElement?
        if AXUIElementCopyElementAtPosition(sysWide, Float(x), Float(y), &hitElem) == .success, let elem = hitElem {
            applyAXMessagingTimeout(elem)
            var axPid: pid_t = 0
            if AXUIElementGetPid(elem, &axPid) == .success, axPid > 0 {
                axHitPid = axPid
            }
            for attr in [kAXTitleAttribute as String, kAXDescriptionAttribute as String] {
                if let s: String = axAttr(elem, attr), !s.isEmpty {
                    labelParts.append(s)
                }
            }
        }
    }

    let joined = labelParts.isEmpty ? nil : labelParts.joined(separator: " | ")
    var out: [(bundleId: String?, appName: String?, label: String?)] = []
    var seenPids = Set<Int32>()
    // Enforce AX hit target FIRST (accurate through transparent overlays), then CG rectangle owner if different.
    for candPid in [axHitPid, cgPid].compactMap({ $0 }) {
        if seenPids.insert(candPid).inserted {
            let app = NSRunningApplication(processIdentifier: candPid)
            out.append((app?.bundleIdentifier, app?.localizedName ?? (candPid == cgPid ? cgAppName : nil), joined))
        }
    }
    if out.isEmpty {
        let front = liveFrontmostApplication()
        out.append((front?.bundleIdentifier, front?.localizedName, joined))
    }
    return out
}

func inspectFocusedKeyboardLabel(app: NSRunningApplication?) -> String? {
    guard let app, AXIsProcessTrusted() else { return nil }
    let appElem = makeTimedAppElement(pid: app.processIdentifier)
    var parts: [String] = []
    if let focused: AXUIElement = axAttr(appElem, kAXFocusedUIElementAttribute as String) {
        applyAXMessagingTimeout(focused)
        for attr in [kAXTitleAttribute as String, kAXDescriptionAttribute as String] {
            if let s: String = axAttr(focused, attr), !s.isEmpty {
                parts.append(s)
            }
        }
    }
    if let win: AXUIElement = axAttr(appElem, kAXFocusedWindowAttribute as String) {
        applyAXMessagingTimeout(win)
        if let s: String = axAttr(win, kAXTitleAttribute as String), !s.isEmpty {
            parts.append(s)
        }
    }
    return parts.isEmpty ? nil : parts.joined(separator: " | ")
}

private let electronAXLock = NSLock()
private var electronAXAttemptedPids = Set<Int32>()

func ensureElectronAccessibilityEnabled(_ appElem: AXUIElement, pid: Int32) {
    guard pid > 0 else { return }
    electronAXLock.lock()
    if electronAXAttemptedPids.contains(pid) {
        electronAXLock.unlock()
        return
    }
    if electronAXAttemptedPids.count > 256 {
        electronAXAttemptedPids.removeAll(keepingCapacity: true)
    }
    electronAXAttemptedPids.insert(pid)
    electronAXLock.unlock()
    // Official Electron/Chromium opt-in to build AXWebArea without triggering VoiceOver/AXEnhancedUserInterface side effects on native apps.
    _ = AXUIElementSetAttributeValue(appElem, "AXManualAccessibility" as CFString, kCFBooleanTrue)
}

func makeTimedAppElement(pid: Int32) -> AXUIElement {
    let elem = AXUIElementCreateApplication(pid)
    applyAXMessagingTimeout(elem)
    ensureElectronAccessibilityEnabled(elem, pid: pid)
    return elem
}

private let sensitiveAXHints: [String] = [
    "password", "passwd", "passcode", "one-time", "otp", "2fa", "totp",
    "cvv", "cvc", "card number", "credit card", "secret", "api key", "apikey",
    "private key", "pin code", "密码", "验证码", "口令", "安全码", "卡号",
]

func isSensitiveAXTextHint(_ raw: String) -> Bool {
    guard !raw.isEmpty else { return false }
    let lower = raw.lowercased()
    return sensitiveAXHints.contains(where: { lower.contains($0) })
}

func isSensitiveAXElement(_ elem: AXUIElement) -> Bool {
    let role: String = axAttr(elem, kAXRoleAttribute as String) ?? ""
    let subrole: String = axAttr(elem, kAXSubroleAttribute as String) ?? ""
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    let isTextInput = (role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox")
    if isTextInput {
        let title: String = axAttr(elem, kAXTitleAttribute as String) ?? ""
        let desc: String = axAttr(elem, kAXDescriptionAttribute as String) ?? ""
        let ident: String = axAttr(elem, "AXIdentifier") ?? ""
        let placeholder: String = axAttr(elem, "AXPlaceholderValue") ?? ""
        return isSensitiveAXTextHint("\(title) \(desc) \(ident) \(placeholder)")
    }
    return false
}

func readAXValueString(_ elem: AXUIElement, maxLen: Int = 240) -> String {
    if isSensitiveAXElement(elem) {
        return ""
    }
    var val: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, kAXValueAttribute as CFString, &val)
    guard err == .success, let unwrapped = val else { return "" }
    return axDecodeValueString(unwrapped, maxLen: maxLen)
}

func resolveTargetAXWindows(appElem: AXUIElement, windowId: UInt32?) throws -> [(element: AXUIElement, windowId: UInt32?)] {
    let rawWindows: [AXUIElement] = axAttr(appElem, kAXWindowsAttribute as String) ?? []
    guard let wantWid = windowId else {
        if rawWindows.isEmpty {
            return [(appElem, nil)]
        }
        return rawWindows.map { ($0, axWindowId(of: $0)) }
    }

    for win in rawWindows {
        if axWindowId(of: win) == wantWid {
            return [(win, wantWid)]
        }
    }
    // Fallback: match window bounds closely ONLY when CGWindow owner PID matches appElem's PID,
    // _AXUIElementGetWindow returned nil for that AXWindow, and the match is unambiguous.
    var targetAppPid: pid_t = 0
    _ = AXUIElementGetPid(appElem, &targetAppPid)
    if let wantInfo = findWindowBoundsAndPid(windowId: wantWid),
       targetAppPid > 0,
       wantInfo.pid == targetAppPid {
        let wantRect = wantInfo.rect
        var boundsMatches: [AXUIElement] = []
        for win in rawWindows {
            applyAXMessagingTimeout(win)
            if axWindowId(of: win) != nil { continue }
            if let r = axFrame(win),
               abs(r.origin.x - wantRect.origin.x) <= 6,
               abs(r.origin.y - wantRect.origin.y) <= 6,
               abs(r.width - wantRect.width) <= 6,
               abs(r.height - wantRect.height) <= 6 {
                boundsMatches.append(win)
            }
        }
        if boundsMatches.count == 1 {
            return [(boundsMatches[0], wantWid)]
        }
        if boundsMatches.count > 1 {
            throw NSError(domain: "agy.computer-use", code: 55, userInfo: [
                NSLocalizedDescriptionKey: "AMBIGUOUS_WINDOW: \(boundsMatches.count) overlapping AX windows match bounds of windowId=\(wantWid) and _AXUIElementGetWindow returned no exact id. Separate or raise the target window and retry."
            ])
        }
    }
    let available = rawWindows.compactMap { axWindowId(of: $0) }
    throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
        NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: windowId=\(wantWid) not found in target app (available: \(available)). Call desktop_list_windows first."
    ])
}

struct AXSnapshotEntry {
    let element: AXUIElement
    let windowId: UInt32?
    let role: String
    let title: String
    let description: String
}

struct AXSnapshot {
    let snapshotId: String
    let pid: Int32
    let bundleId: String
    let appName: String
    let scopeKey: String
    let windowId: UInt32?
    let isSubView: Bool
    let parentSnapshotId: String?
    let appEpoch: UInt64
    let scopeEpoch: UInt64
    let entries: [String: AXSnapshotEntry]
}

final class AXSnapshotStore: @unchecked Sendable {
    private let lock = NSLock()
    private var nextSeq: UInt64 = 1
    private var order: [String] = []
    private var snapshots: [String: AXSnapshot] = [:]
    private var latestFullByScope: [String: String] = [:]
    private var scopeEpochByKey: [String: UInt64] = [:]
    private var appEpochByPid: [Int32: UInt64] = [:]
    private var baselinesById: [String: AXDiffBaseline] = [:]
    private var baselineOrder: [String] = []
    private var latestBaselineBySig: [String: String] = [:]
    private var totalBaselineBytes: Int = 0
    private let maxKeep = 24

    func lookupBaseline(since: String, scopeSignature: String) -> (baseline: AXDiffBaseline?, reason: String?) {
        lock.lock()
        defer { lock.unlock() }
        let trimmed = since.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == "latest" {
            guard let sid = latestBaselineBySig[scopeSignature] else {
                return (nil, "no_baseline")
            }
            guard let b = baselinesById[sid] else {
                latestBaselineBySig.removeValue(forKey: scopeSignature)
                return (nil, "baseline_evicted")
            }
            return (b, nil)
        }
        let normalizedId = trimmed.hasPrefix("@") ? String(trimmed.dropFirst()) : trimmed
        guard let b = baselinesById[normalizedId] else {
            return (nil, "baseline_not_found")
        }
        return (b, nil)
    }

    func storeBaseline(_ baseline: AXDiffBaseline) {
        guard baseline.approxBytes <= maxAXBaselineEntryBytes else { return }
        lock.lock()
        defer { lock.unlock() }
        if let prev = baselinesById.removeValue(forKey: baseline.snapshotId) {
            totalBaselineBytes = max(0, totalBaselineBytes - prev.approxBytes)
            baselineOrder.removeAll { $0 == baseline.snapshotId }
        }
        baselinesById[baseline.snapshotId] = baseline
        baselineOrder.append(baseline.snapshotId)
        latestBaselineBySig[baseline.scopeSignature] = baseline.snapshotId
        totalBaselineBytes += baseline.approxBytes
        while (totalBaselineBytes > maxAXTotalBaselineBytes || baselineOrder.count > maxKeep), !baselineOrder.isEmpty {
            let evId = baselineOrder.removeFirst()
            if let old = baselinesById.removeValue(forKey: evId) {
                totalBaselineBytes = max(0, totalBaselineBytes - old.approxBytes)
                if latestBaselineBySig[old.scopeSignature] == evId {
                    latestBaselineBySig.removeValue(forKey: old.scopeSignature)
                }
            }
        }
    }

    func scopeKey(pid: Int32, windowId: UInt32?) -> String {
        "\(pid):\(windowId.map(String.init) ?? "all")"
    }

    func createSnapshot(
        pid: Int32,
        bundleId: String,
        appName: String,
        windowId: UInt32?,
        isSubView: Bool,
        parentSnapshotId: String?,
        entries: [String: AXSnapshotEntry]
    ) -> String {
        lock.lock()
        defer { lock.unlock() }
        let sid = String(format: "s%08llx", nextSeq)
        nextSeq += 1
        var key = scopeKey(pid: pid, windowId: windowId)

        var currentAppEpoch = appEpochByPid[pid] ?? 0
        var currentScopeEpoch = scopeEpochByKey[key] ?? 0

        if !isSubView {
            // A full snapshot advances its own scope epoch; an app-wide full snapshot also advances the app epoch
            // so stale per-window snapshots from before an app-wide refresh cannot survive silently.
            if windowId == nil {
                currentAppEpoch += 1
                appEpochByPid[pid] = currentAppEpoch
            }
            currentScopeEpoch += 1
            scopeEpochByKey[key] = currentScopeEpoch
            latestFullByScope[key] = sid
        } else if let parentId = parentSnapshotId, let parent = snapshots[parentId] {
            // Inherit parent scopeKey so cross-scope rootRef drill-downs (e.g. app-wide parent -> windowed subtree)
            // track the parent snapshot's epoch instead of mismatching a separate scope key.
            key = parent.scopeKey
            currentAppEpoch = parent.appEpoch
            currentScopeEpoch = parent.scopeEpoch
        }

        snapshots[sid] = AXSnapshot(
            snapshotId: sid,
            pid: pid,
            bundleId: bundleId,
            appName: appName,
            scopeKey: key,
            windowId: windowId,
            isSubView: isSubView,
            parentSnapshotId: parentSnapshotId,
            appEpoch: currentAppEpoch,
            scopeEpoch: currentScopeEpoch,
            entries: entries
        )
        order.append(sid)
        while order.count > maxKeep {
            let evicted = order.removeFirst()
            if let old = snapshots.removeValue(forKey: evicted), latestFullByScope[old.scopeKey] == evicted {
                latestFullByScope.removeValue(forKey: old.scopeKey)
            }
            if let oldBase = baselinesById.removeValue(forKey: evicted) {
                totalBaselineBytes = max(0, totalBaselineBytes - oldBase.approxBytes)
                baselineOrder.removeAll { $0 == evicted }
                if latestBaselineBySig[oldBase.scopeSignature] == evicted {
                    latestBaselineBySig.removeValue(forKey: oldBase.scopeSignature)
                }
            }
        }
        return sid
    }

    func resolve(
        ref rawRef: String,
        expectedPid: Int32?,
        expectedWindowId: UInt32?,
        verifyFingerprint: Bool = true
    ) throws -> (snapshot: AXSnapshot, entry: AXSnapshotEntry, normalizedRef: String) {
        let trimmed = rawRef.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("@") else {
            throw NSError(domain: "agy.computer-use", code: 51, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REF: ref '\(rawRef)' must use snapshot-bound format '@<snapshotId>:e<N>' from desktop_ax_tree."
            ])
        }
        let body = trimmed.dropFirst()
        let parts = body.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2, !parts[0].isEmpty, parts[1].hasPrefix("e") else {
            throw NSError(domain: "agy.computer-use", code: 51, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_REF: malformed ref '\(rawRef)'. Expected '@<snapshotId>:e<N>'."
            ])
        }
        let sid = parts[0]
        let localId = parts[1]

        lock.lock()
        let snap = snapshots[sid]
        let curAppEpoch = snap.map { appEpochByPid[$0.pid] ?? 0 } ?? 0
        let curScopeEpoch = snap.map { scopeEpochByKey[$0.scopeKey] ?? 0 } ?? 0
        let latestFull = snap.flatMap { latestFullByScope[$0.scopeKey] }
        let parentAlive: Bool = {
            guard let pidRef = snap?.parentSnapshotId else { return true }
            return snapshots[pidRef] != nil
        }()
        lock.unlock()

        guard let foundSnap = snap else {
            throw NSError(domain: "agy.computer-use", code: 52, userInfo: [
                NSLocalizedDescriptionKey: "STALE_REF: snapshot '\(sid)' expired or unknown. Call desktop_ax_tree again."
            ])
        }
        if foundSnap.appEpoch != curAppEpoch {
            throw NSError(domain: "agy.computer-use", code: 52, userInfo: [
                NSLocalizedDescriptionKey: "STALE_REF: ref '\(trimmed)' invalidated by a newer app-wide snapshot. Call desktop_ax_tree again."
            ])
        }
        if foundSnap.scopeEpoch != curScopeEpoch {
            let note = latestFull.map { " (latest: '\($0)')" } ?? ""
            throw NSError(domain: "agy.computer-use", code: 52, userInfo: [
                NSLocalizedDescriptionKey: "STALE_REF: ref '\(trimmed)' belongs to superseded snapshot '\(sid)'\(note). Call desktop_ax_tree again."
            ])
        }
        if foundSnap.parentSnapshotId != nil && !parentAlive {
            throw NSError(domain: "agy.computer-use", code: 52, userInfo: [
                NSLocalizedDescriptionKey: "STALE_REF: parent snapshot of '\(sid)' expired. Call desktop_ax_tree again."
            ])
        }
        if let ep = expectedPid, ep != foundSnap.pid {
            throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                NSLocalizedDescriptionKey: "TARGET_MISMATCH: ref '\(trimmed)' belongs to pid=\(foundSnap.pid), not pid=\(ep)."
            ])
        }
        guard let entry = foundSnap.entries[localId] else {
            throw NSError(domain: "agy.computer-use", code: 54, userInfo: [
                NSLocalizedDescriptionKey: "REF_NOT_FOUND: element '\(localId)' does not exist in snapshot '\(sid)'."
            ])
        }
        // Fail-closed: if caller demands a specific windowId, refuse when window ownership is unknown (nil) or mismatched.
        if let ewid = expectedWindowId {
            guard let aw = entry.windowId ?? foundSnap.windowId else {
                throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                    NSLocalizedDescriptionKey: "WINDOW_UNKNOWN: ref '\(trimmed)' has no verified windowId ownership; cannot validate against requested windowId=\(ewid). Re-snapshot with windowId."
                ])
            }
            if aw != ewid {
                throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                    NSLocalizedDescriptionKey: "WINDOW_MISMATCH: ref '\(trimmed)' belongs to windowId=\(aw), not windowId=\(ewid)."
                ])
            }
        }

        applyAXMessagingTimeout(entry.element)
        if verifyFingerprint {
            let fp = axFingerprintAttrs(entry.element)
            let liveRole = fp.role
            let liveTitle = fp.title
            let liveDesc = fp.desc
            if liveRole.isEmpty || liveRole != entry.role {
                throw NSError(domain: "agy.computer-use", code: 56, userInfo: [
                    NSLocalizedDescriptionKey: "TARGET_CHANGED: ref '\(trimmed)' role drifted from '\(entry.role)' to '\(liveRole.isEmpty ? "<unavailable>" : liveRole)'. Re-snapshot before acting."
                ])
            }
            let titleDrifted = !entry.title.isEmpty && liveTitle != entry.title
            let descDrifted = !entry.description.isEmpty && liveDesc != entry.description
            if titleDrifted || descDrifted {
                throw NSError(domain: "agy.computer-use", code: 56, userInfo: [
                    NSLocalizedDescriptionKey: "TARGET_CHANGED: ref '\(trimmed)' label drifted from '\(entry.title.isEmpty ? entry.description : entry.title)' to '\(liveTitle.isEmpty ? liveDesc : liveTitle)' (possible recycled row). Re-snapshot before acting."
                ])
            }
        }
        return (foundSnap, entry, trimmed)
    }
}

let axSnapshotStore = AXSnapshotStore()
