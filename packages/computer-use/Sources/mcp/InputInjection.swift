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

func dispatchCGEvent(_ ev: CGEvent, deliveryMode: String, targetPid: Int32?) {
    if deliveryMode == "background", let pid = targetPid, pid > 0 {
        ev.postToPid(pid)
    } else {
        ev.post(tap: .cghidEventTap)
    }
}

func validateDeliveryTarget(deliveryMode rawMode: String?, pid: Int32?, windowId: UInt32?, appName: String?) throws -> (mode: String, pid: Int32?, app: NSRunningApplication?) {
    let mode = (rawMode ?? "hid").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard mode == "hid" || mode == "background" else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: deliveryMode must be 'hid' or 'background' (got '\(mode)')."
        ])
    }
    if mode == "hid" {
        return ("hid", nil, nil)
    }
    var resolvedPid = pid
    let trimmedApp = appName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if resolvedPid == nil && windowId == nil && trimmedApp.isEmpty {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: deliveryMode='background' requires an explicit target via 'pid', 'windowId', or 'app'."
        ])
    }
    if resolvedPid == nil, let wid = windowId {
        guard let info = findWindowBoundsAndPid(windowId: wid), info.pid > 0 else {
            throw NSError(domain: "agy.computer-use", code: 50, userInfo: [
                NSLocalizedDescriptionKey: "WINDOW_NOT_FOUND: cannot resolve owning pid for windowId=\(wid)."
            ])
        }
        resolvedPid = info.pid
    }
    let resolvedApp = resolveRunningApp(appName: trimmedApp.isEmpty ? nil : trimmedApp, pid: resolvedPid)
    guard let app = resolvedApp, app.processIdentifier > 0 else {
        throw NSError(domain: "agy.computer-use", code: 41, userInfo: [
            NSLocalizedDescriptionKey: "INVALID_PARAM: deliveryMode='background' requires a running target via 'pid', 'windowId', or 'app'."
        ])
    }
    return ("background", app.processIdentifier, app)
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
    targetPid: Int32? = nil
) throws -> [String: Any] {
    try requireAccessibilityForInput()
    let pt = CGPoint(x: x, y: y)
    let flags = parseModifierFlags(modifiers)

    func postMouse(_ type: CGEventType, button: CGMouseButton, at point: CGPoint, clickState: Int64 = 1) {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
        if !flags.isEmpty { ev.flags = flags }
        ev.setIntegerValueField(.mouseEventClickState, value: clickState)
        dispatchCGEvent(ev, deliveryMode: deliveryMode, targetPid: targetPid)
    }

    switch action {
    case "move":
        postMouse(.mouseMoved, button: .left, at: pt)

    case "left_click":
        postMouse(.mouseMoved, button: .left, at: pt)
        usleep(15_000)
        postMouse(.leftMouseDown, button: .left, at: pt, clickState: 1)
        usleep(25_000)
        postMouse(.leftMouseUp, button: .left, at: pt, clickState: 1)

    case "double_click":
        postMouse(.mouseMoved, button: .left, at: pt)
        usleep(15_000)
        postMouse(.leftMouseDown, button: .left, at: pt, clickState: 1)
        postMouse(.leftMouseUp, button: .left, at: pt, clickState: 1)
        usleep(40_000)
        postMouse(.leftMouseDown, button: .left, at: pt, clickState: 2)
        postMouse(.leftMouseUp, button: .left, at: pt, clickState: 2)

    case "right_click":
        postMouse(.mouseMoved, button: .right, at: pt)
        usleep(15_000)
        postMouse(.rightMouseDown, button: .right, at: pt, clickState: 1)
        usleep(25_000)
        postMouse(.rightMouseUp, button: .right, at: pt, clickState: 1)

    case "drag":
        guard let tx = toX, let ty = toY else {
            throw NSError(domain: "agy.computer-use", code: 32, userInfo: [NSLocalizedDescriptionKey: "toX and toY are required for drag action."])
        }
        let endPt = CGPoint(x: tx, y: ty)
        postMouse(.mouseMoved, button: .left, at: pt)
        usleep(20_000)
        postMouse(.leftMouseDown, button: .left, at: pt)
        let steps = 12
        for i in 1...steps {
            let ratio = Double(i) / Double(steps)
            let cur = CGPoint(x: x + (tx - x) * ratio, y: y + (ty - y) * ratio)
            postMouse(.leftMouseDragged, button: .left, at: cur)
            usleep(12_000)
        }
        postMouse(.leftMouseUp, button: .left, at: endPt)

    case "scroll":
        if deliveryMode != "background" {
            postMouse(.mouseMoved, button: .left, at: pt)
            usleep(10_000)
        }
        if let scrollEv = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) {
            scrollEv.location = pt
            if !flags.isEmpty { scrollEv.flags = flags }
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
    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var idx = 0
    while idx < utf16.count {
        let end = min(idx + chunkSize, utf16.count)
        var slice = Array(utf16[idx..<end])
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            dispatchCGEvent(down, deliveryMode: deliveryMode, targetPid: targetPid)
            dispatchCGEvent(up, deliveryMode: deliveryMode, targetPid: targetPid)
        }
        usleep(8_000)
        idx = end
    }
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

    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else {
        throw NSError(domain: "agy.computer-use", code: 36, userInfo: [NSLocalizedDescriptionKey: "Failed to construct CGEvent for key combo."])
    }
    if !flags.isEmpty {
        down.flags = flags
        up.flags = flags
    }
    dispatchCGEvent(down, deliveryMode: deliveryMode, targetPid: targetPid)
    usleep(20_000)
    dispatchCGEvent(up, deliveryMode: deliveryMode, targetPid: targetPid)
}
