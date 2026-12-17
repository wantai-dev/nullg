import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// MARK: - CGEvent Mouse & Keyboard Injection

func parseModifierFlags(_ mods: [String]?) -> CGEventFlags {
    guard let mods = mods else { return [] }
    var flags: CGEventFlags = []
    for raw in mods {
        switch raw.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) {
        case "cmd", "command", "meta", "super":
            flags.insert(.maskCommand)
        case "shift":
            flags.insert(.maskShift)
        case "alt", "option", "opt":
            flags.insert(.maskAlternate)
        case "ctrl", "control":
            flags.insert(.maskControl)
        default:
            break
        }
    }
    return flags
}

func requireAccessibilityForInput() throws {
    if isScreenLocked() {
        throw NSError(domain: "agy.computer-use", code: 29, userInfo: [
            NSLocalizedDescriptionKey: "macOS screen is currently locked (CGSSessionScreenIsLocked=1). Ask the user to unlock the Mac screen before sending mouse/keyboard input."
        ])
    }
    if !AXIsProcessTrusted() {
        throw NSError(domain: "agy.computer-use", code: 31, userInfo: [
            NSLocalizedDescriptionKey: "Accessibility permission is required to send mouse/keyboard events. Grant Accessibility to Antigravity in macOS System Settings -> Privacy & Security -> Accessibility."
        ])
    }
}

private let syntheticHidLock = NSLock()
private var lastSyntheticHidPostTime: CFAbsoluteTime = 0

func dispatchCGEvent(_ ev: CGEvent, deliveryMode: String, targetPid: Int32?) {
    if deliveryMode == "background", let pid = targetPid, pid > 0 {
        ev.postToPid(pid)
    } else {
        syntheticHidLock.lock()
        lastSyntheticHidPostTime = CFAbsoluteTimeGetCurrent()
        syntheticHidLock.unlock()
        ev.post(tap: .cghidEventTap)
    }
}

struct FlashHidResult {
    let flashFocused: Bool
    let focusRestored: Bool
    let cursorRestored: Bool
    let yieldedForUserInputMs: Int
    let previousAppName: String?
}

private func activateAppWithMacOS27Fallback(_ app: NSRunningApplication, windowId: UInt32? = nil, deadlineSec: Double = 0.45, reqKey: String? = nil) throws -> Bool {
    guard !app.isTerminated else { return false }
    if let wid = windowId, AXIsProcessTrusted() {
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
    _ = app.activate(options: [.activateAllWindows])
    let deadline = CFAbsoluteTimeGetCurrent() + deadlineSec
    let phase1Limit = min(deadline, CFAbsoluteTimeGetCurrent() + 0.14)
    while (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1) != app.processIdentifier && CFAbsoluteTimeGetCurrent() < phase1Limit {
        try throwIfCancelled(reqKey)
        usleep(20_000)
    }
    if (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1) == app.processIdentifier {
        return true
    }
    if !app.isTerminated, let bundleURL = app.bundleURL, CFAbsoluteTimeGetCurrent() < deadline {
        let sem = DispatchSemaphore(value: 0)
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        cfg.createsNewApplicationInstance = false
        cfg.hides = false
        NSWorkspace.shared.openApplication(at: bundleURL, configuration: cfg) { _, _ in
            sem.signal()
        }
        let rem = max(0.05, min(0.28, deadline - CFAbsoluteTimeGetCurrent()))
        _ = sem.wait(timeout: .now() + rem)
        while (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1) != app.processIdentifier && CFAbsoluteTimeGetCurrent() < deadline {
            try throwIfCancelled(reqKey)
            usleep(20_000)
        }
    }
    return (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1) == app.processIdentifier
}

private func yieldBrieflyForHumanInput(reqKey: String?) throws -> Int {
    syntheticHidLock.lock()
    let sinceSynthetic = CFAbsoluteTimeGetCurrent() - lastSyntheticHidPostTime
    syntheticHidLock.unlock()
    if sinceSynthetic <= 0.35 {
        return 0
    }
    let start = CFAbsoluteTimeGetCurrent()
    let maxWait = 0.45
    while CFAbsoluteTimeGetCurrent() - start < maxWait {
        let idleKey = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .keyDown)
        let idleMove = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .mouseMoved)
        let idleClick = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown)
        let idleScroll = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .scrollWheel)
        let idle = min(min(idleKey, idleMove), min(idleClick, idleScroll))
        if !idle.isFinite || idle >= 0.30 {
            break
        }
        try throwIfCancelled(reqKey)
        usleep(50_000)
    }
    return Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
}

func withFlashHidFocus<T>(
    targetApp: NSRunningApplication?,
    windowId: UInt32?,
    restoreFocus: Bool,
    reqKey: String?,
    body: () throws -> T
) throws -> (value: T, meta: FlashHidResult) {
    let prevFront = NSWorkspace.shared.frontmostApplication
    let prevCursor = CGEvent(source: nil)?.location
    var flashFocused = false
    var yieldedMs = 0
    var focusRestored = false
    var cursorRestored = false

    if let target = targetApp, prevFront?.processIdentifier != target.processIdentifier {
        yieldedMs = try yieldBrieflyForHumanInput(reqKey: reqKey)
        let ok = try activateAppWithMacOS27Fallback(target, windowId: windowId, deadlineSec: 0.45, reqKey: reqKey)
        if !ok {
            if restoreFocus, let pf = prevFront, !pf.isTerminated {
                _ = try? activateAppWithMacOS27Fallback(pf, windowId: nil, deadlineSec: 0.25, reqKey: nil)
            }
            let curFront = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
            throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                NSLocalizedDescriptionKey: "FOREGROUND_MISMATCH: failed to flash-focus target app '\(target.localizedName ?? "")' (pid=\(target.processIdentifier), frontmost pid=\(curFront))."
            ])
        }
        flashFocused = true
        try cancellableSleepMs(35, reqKey: reqKey)
    }

    func restoreIfNeeded() {
        guard restoreFocus else { return }
        if flashFocused {
            usleep(35_000)
        }
        if let loc = prevCursor, flashFocused {
            if CGWarpMouseCursorPosition(loc) == .success {
                cursorRestored = true
            }
        }
        if let pf = prevFront, !pf.isTerminated {
            let curPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
            if curPid != pf.processIdentifier {
                let ok = (try? activateAppWithMacOS27Fallback(pf, windowId: nil, deadlineSec: 0.30, reqKey: nil)) ?? false
                focusRestored = ok
            }
        }
    }

    do {
        let value = try body()
        restoreIfNeeded()
        return (
            value,
            FlashHidResult(
                flashFocused: flashFocused,
                focusRestored: focusRestored,
                cursorRestored: cursorRestored,
                yieldedForUserInputMs: yieldedMs,
                previousAppName: flashFocused ? prevFront?.localizedName : nil
            )
        )
    } catch {
        restoreIfNeeded()
        throw error
    }
}

func validateDeliveryTarget(deliveryMode rawMode: String?, pid: Int32?, windowId: UInt32?, appName: String?) throws -> (mode: String, pid: Int32?, app: NSRunningApplication?) {
    let hasExplicitTarget = (pid != nil || windowId != nil || appName != nil)
    // Zero-hijack default: when caller specifies a target (windowId/pid/app) without explicit deliveryMode, default to 'background'.
    let defaultMode = hasExplicitTarget ? "background" : "hid"
    let mode = (rawMode ?? defaultMode).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard mode == "hid" || mode == "background" else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: deliveryMode must be 'hid' or 'background' (got '\(mode)')."
        ])
    }
    if mode == "hid" {
        if hasExplicitTarget {
            let resolved = try resolveRunningAppStrict(
                appName: appName,
                pid: pid,
                windowId: windowId,
                allowFrontmostFallback: false,
                requireKnownBundleIdForWindow: windowId != nil
            )
            return ("hid", resolved.processIdentifier, resolved)
        }
        return ("hid", nil, nil)
    }
    let resolved = try resolveRunningAppStrict(
        appName: appName,
        pid: pid,
        windowId: windowId,
        allowFrontmostFallback: false,
        requireKnownBundleIdForWindow: windowId != nil
    )
    return ("background", resolved.processIdentifier, resolved)
}

private func makeIsolatedEventSource() -> CGEventSource? {
    // Isolate injected CGEvents from live physical HID modifier state so lingering Cmd/Shift/Alt/Ctrl never leaks into typed text or clicks.
    return CGEventSource(stateID: .privateState)
}

func cancellableSleepMs(_ totalMs: Int, reqKey: String?) throws {
    guard totalMs > 0 else { return }
    var remaining = totalMs
    while remaining > 0 {
        try throwIfCancelled(reqKey)
        let slice = min(remaining, 25)
        usleep(useconds_t(slice * 1000))
        remaining -= slice
    }
    try throwIfCancelled(reqKey)
}

func performMouseAction(
    action: String,
    x: Double,
    y: Double,
    toX: Double?,
    toY: Double?,
    deltaX: Int32,
    deltaY: Int32,
    modifiers: [String]?,
    deliveryMode: String = "hid",
    targetPid: Int32? = nil,
    repeatCount: Int = 1,
    intervalMs: Int = 25,
    steps: Int = 12,
    stepDelayMs: Int = 12,
    holdStartMs: Int = 0,
    holdEndMs: Int = 0,
    reqKey: String? = nil
) throws -> [String: Any] {
    try throwIfCancelled(reqKey)
    try requireAccessibilityForInput()

    // Upfront gesture duration budget validation (fail-closed before posting any event).
    let maxGestureBudgetMs = 5000
    if action == "scroll" {
        guard repeatCount >= 1 && repeatCount <= 30 && intervalMs >= 10 && intervalMs <= 200 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: scroll repeatCount must be 1..30 and intervalMs must be 10..200."
            ])
        }
        let scrollDurationMs = (repeatCount - 1) * intervalMs
        if scrollDurationMs > maxGestureBudgetMs {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: scroll gesture duration \(scrollDurationMs)ms exceeds \(maxGestureBudgetMs)ms cap (repeatCount=\(repeatCount), intervalMs=\(intervalMs))."
            ])
        }
    } else if action == "drag" {
        guard steps >= 1 && steps <= 60 && stepDelayMs >= 5 && stepDelayMs <= 100 && holdStartMs >= 0 && holdStartMs <= 500 && holdEndMs >= 0 && holdEndMs <= 500 else {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: drag steps must be 1..60, stepDelayMs 5..100, holdStartMs/holdEndMs 0..500."
            ])
        }
        let dragDurationMs = holdStartMs + steps * stepDelayMs + holdEndMs
        if dragDurationMs > maxGestureBudgetMs {
            throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "INVALID_PARAM: drag gesture duration \(dragDurationMs)ms exceeds \(maxGestureBudgetMs)ms cap (holdStartMs=\(holdStartMs), steps=\(steps), stepDelayMs=\(stepDelayMs), holdEndMs=\(holdEndMs))."
            ])
        }
    }

    let pt = CGPoint(x: x, y: y)
    let flags = parseModifierFlags(modifiers)
    let evSource = makeIsolatedEventSource()

    func ensureTargetAliveIfBound() throws {
        if let pid = targetPid, pid > 0 {
            guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
                throw NSError(domain: "agy.computer-use", code: 42, userInfo: [
                    NSLocalizedDescriptionKey: "TARGET_APP_TERMINATED: target pid=\(pid) exited during mouse gesture."
                ])
            }
            if deliveryMode == "hid" {
                let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
                if frontPid != pid {
                    throw NSError(domain: "agy.computer-use", code: 53, userInfo: [
                        NSLocalizedDescriptionKey: "FOREGROUND_MISMATCH: frontmost pid changed to \(frontPid) (expected \(pid)) during hid gesture."
                    ])
                }
            }
        }
    }

    func postMouse(_ type: CGEventType, button: CGMouseButton, at point: CGPoint, clickState: Int64 = 1) throws {
        guard let ev = CGEvent(mouseEventSource: evSource, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
            throw NSError(domain: "agy.computer-use", code: 34, userInfo: [
                NSLocalizedDescriptionKey: "CGEVENT_CREATE_FAILED: failed to construct mouse CGEvent (type=\(type.rawValue))."
            ])
        }
        ev.flags = flags
        ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        dispatchCGEvent(ev, deliveryMode: deliveryMode, targetPid: targetPid)
    }

    try ensureTargetAliveIfBound()

    switch action {
    case "move":
        try postMouse(.mouseMoved, button: .left, at: pt)

    case "left_click":
        try postMouse(.mouseMoved, button: .left, at: pt)
        usleep(15_000)
        var downPosted = false
        defer { if downPosted { _ = try? postMouse(.leftMouseUp, button: .left, at: pt, clickState: 1) } }
        try postMouse(.leftMouseDown, button: .left, at: pt, clickState: 1)
        downPosted = true
        usleep(25_000)
        try postMouse(.leftMouseUp, button: .left, at: pt, clickState: 1)
        downPosted = false

    case "double_click":
        try postMouse(.mouseMoved, button: .left, at: pt)
        usleep(15_000)
        var downPosted = false
        var activeClickState: Int64 = 1
        defer { if downPosted { _ = try? postMouse(.leftMouseUp, button: .left, at: pt, clickState: activeClickState) } }
        try postMouse(.leftMouseDown, button: .left, at: pt, clickState: 1)
        downPosted = true
        try postMouse(.leftMouseUp, button: .left, at: pt, clickState: 1)
        downPosted = false
        usleep(40_000)
        activeClickState = 2
        try postMouse(.leftMouseDown, button: .left, at: pt, clickState: 2)
        downPosted = true
        try postMouse(.leftMouseUp, button: .left, at: pt, clickState: 2)
        downPosted = false

    case "right_click":
        try postMouse(.mouseMoved, button: .right, at: pt)
        usleep(15_000)
        var downPosted = false
        defer { if downPosted { _ = try? postMouse(.rightMouseUp, button: .right, at: pt, clickState: 1) } }
        try postMouse(.rightMouseDown, button: .right, at: pt, clickState: 1)
        downPosted = true
        usleep(25_000)
        try postMouse(.rightMouseUp, button: .right, at: pt, clickState: 1)
        downPosted = false

    case "drag":
        guard let tx = toX, let ty = toY else {
            throw NSError(domain: "agy.computer-use", code: 32, userInfo: [NSLocalizedDescriptionKey: "toX and toY are required for drag action."])
        }
        let endPt = CGPoint(x: tx, y: ty)
        try postMouse(.mouseMoved, button: .left, at: pt)
        try cancellableSleepMs(20, reqKey: reqKey)
        try ensureTargetAliveIfBound()

        var mouseDownPosted = false
        var lastPoint = pt
        // Guarantee matching leftMouseUp on normal completion, cancellation, or error (never leave button stuck down).
        defer {
            if mouseDownPosted {
                _ = try? postMouse(.leftMouseUp, button: .left, at: lastPoint)
                mouseDownPosted = false
            }
        }
        try postMouse(.leftMouseDown, button: .left, at: pt)
        mouseDownPosted = true
        do {
            if holdStartMs > 0 {
                try cancellableSleepMs(holdStartMs, reqKey: reqKey)
            }
            for i in 1...steps {
                try throwIfCancelled(reqKey)
                try ensureTargetAliveIfBound()
                let ratio = Double(i) / Double(steps)
                let cur = CGPoint(x: x + (tx - x) * ratio, y: y + (ty - y) * ratio)
                try postMouse(.leftMouseDragged, button: .left, at: cur)
                lastPoint = cur
                try cancellableSleepMs(stepDelayMs, reqKey: reqKey)
            }
            if holdEndMs > 0 {
                try cancellableSleepMs(holdEndMs, reqKey: reqKey)
            }
            try postMouse(.leftMouseUp, button: .left, at: endPt)
            mouseDownPosted = false
        } catch let err as NSError {
            if err.code == 60 {
                throw NSError(domain: "agy.computer-use", code: 60, userInfo: [
                    NSLocalizedDescriptionKey: "CANCELLED: drag cancelled mid-gesture (mouseReleased=true, partialSideEffect=true at \(safeRoundedInt(lastPoint.x)),\(safeRoundedInt(lastPoint.y)))."
                ])
            }
            throw err
        }

    case "scroll":
        if deliveryMode != "background" {
            try postMouse(.mouseMoved, button: .left, at: pt)
            usleep(10_000)
        }
        for i in 0..<repeatCount {
            if i > 0 {
                try cancellableSleepMs(intervalMs, reqKey: reqKey)
                try ensureTargetAliveIfBound()
            } else {
                try throwIfCancelled(reqKey)
            }
            guard let scrollEv = CGEvent(scrollWheelEvent2Source: evSource, units: .pixel, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) else {
                throw NSError(domain: "agy.computer-use", code: 34, userInfo: [
                    NSLocalizedDescriptionKey: "CGEVENT_CREATE_FAILED: failed to construct scroll CGEvent."
                ])
            }
            scrollEv.location = pt
            scrollEv.flags = flags
            dispatchCGEvent(scrollEv, deliveryMode: deliveryMode, targetPid: targetPid)
        }

    default:
        throw NSError(domain: "agy.computer-use", code: 33, userInfo: [NSLocalizedDescriptionKey: "Unknown mouse action: \(action)"])
    }

    var res: [String: Any] = [
        "ok": true,
        "action": action,
        "deliveryMode": deliveryMode,
        "x": safeRoundedInt(x),
        "y": safeRoundedInt(y),
    ]
    if action == "scroll" && repeatCount > 1 {
        res["repeatCount"] = repeatCount
        res["intervalMs"] = intervalMs
    }
    if action == "drag" {
        res["steps"] = steps
        res["stepDelayMs"] = stepDelayMs
        if holdStartMs > 0 { res["holdStartMs"] = holdStartMs }
        if holdEndMs > 0 { res["holdEndMs"] = holdEndMs }
    }
    if deliveryMode == "background", let pid = targetPid {
        res["pid"] = pid
        res["note"] = "Posted via CGEventPostToPid without moving the physical cursor or activating the window. Some Electron/sandboxed apps may ignore background CGEvents; verify via desktop_ax_tree or desktop_screenshot."
    }
    return res
}

let macKeyCodeMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "backspace": 51,
    "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
    "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "arrowleft": 123, "right": 124, "arrowright": 124,
    "down": 125, "arrowdown": 125, "up": 126, "arrowup": 126,
]

func typeUnicodeText(_ text: String, deliveryMode: String = "hid", targetPid: Int32? = nil) throws {
    try requireAccessibilityForInput()
    let evSource = makeIsolatedEventSource()
    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var idx = 0
    while idx < utf16.count {
        let end = min(idx + chunkSize, utf16.count)
        var slice = Array(utf16[idx..<end])
        if let down = CGEvent(keyboardEventSource: evSource, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: evSource, virtualKey: 0, keyDown: false) {
            down.flags = []
            up.flags = []
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            dispatchCGEvent(down, deliveryMode: deliveryMode, targetPid: targetPid)
            dispatchCGEvent(up, deliveryMode: deliveryMode, targetPid: targetPid)
        }
        usleep(8_000)
        idx = end
    }
}

private func modifierKeyCode(for flag: CGEventFlags) -> CGKeyCode? {
    if flag == .maskCommand { return 55 }
    if flag == .maskShift { return 56 }
    if flag == .maskAlternate { return 58 }
    if flag == .maskControl { return 59 }
    return nil
}

func sendKeyCombo(_ combo: String, deliveryMode: String = "hid", targetPid: Int32? = nil) throws {
    try requireAccessibilityForInput()
    let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    guard let keyPart = parts.last else {
        throw NSError(domain: "agy.computer-use", code: 34, userInfo: [NSLocalizedDescriptionKey: "Empty key combo"])
    }
    guard let keyCode = macKeyCodeMap[keyPart] else {
        throw NSError(domain: "agy.computer-use", code: 35, userInfo: [NSLocalizedDescriptionKey: "Unsupported key name '\(keyPart)' in combo '\(combo)'."])
    }
    let modList = Array(parts.dropLast())
    let flags = parseModifierFlags(modList)
    let evSource = makeIsolatedEventSource()

    guard let down = CGEvent(keyboardEventSource: evSource, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: evSource, virtualKey: keyCode, keyDown: false) else {
        throw NSError(domain: "agy.computer-use", code: 36, userInfo: [NSLocalizedDescriptionKey: "Failed to construct CGEvent for key combo."])
    }
    down.flags = flags
    up.flags = flags
    dispatchCGEvent(down, deliveryMode: deliveryMode, targetPid: targetPid)
    usleep(20_000)
    dispatchCGEvent(up, deliveryMode: deliveryMode, targetPid: targetPid)

    // Explicitly flush modifier release state so subsequent text input never inherits a stuck Cmd/Shift/Alt/Ctrl flag (e.g., Cmd+A followed by 'h' triggering Cmd+H).
    if !flags.isEmpty {
        usleep(8_000)
        let orderedMods: [CGEventFlags] = [.maskCommand, .maskShift, .maskAlternate, .maskControl]
        for modFlag in orderedMods where flags.contains(modFlag) {
            if let modCode = modifierKeyCode(for: modFlag),
               let resetEv = CGEvent(keyboardEventSource: evSource, virtualKey: modCode, keyDown: false) {
                resetEv.type = .flagsChanged
                resetEv.flags = []
                dispatchCGEvent(resetEv, deliveryMode: deliveryMode, targetPid: targetPid)
            }
        }
    }
}
