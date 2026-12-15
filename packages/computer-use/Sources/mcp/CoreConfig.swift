import CoreGraphics
import Foundation

func compatEnv(_ nullgKey: String, _ agyKey: String) -> String? {
    let env = ProcessInfo.processInfo.environment
    if let v = env[nullgKey], !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return v
    }
    if let v = env[agyKey], !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return v
    }
    return nil
}

let homeDir = FileManager.default.homeDirectoryForCurrentUser
let configDir: URL = {
    if let override = compatEnv("NULLG_COMPUTER_USE_CONFIG_DIR", "AGY_COMPUTER_USE_CONFIG_DIR") {
        return URL(fileURLWithPath: override)
    }
    let nullgDir = homeDir.appendingPathComponent(".config/nullg-computer-use", isDirectory: true)
    let legacyDir = homeDir.appendingPathComponent(".config/agy-computer-use", isDirectory: true)
    let fm = FileManager.default
    if fm.fileExists(atPath: nullgDir.path) { return nullgDir }
    if fm.fileExists(atPath: legacyDir.path) { return legacyDir }
    return nullgDir
}()
let screenshotDir = configDir.appendingPathComponent("screenshots", isDirectory: true)

func ensureScreenshotDir() throws {
    try FileManager.default.createDirectory(at: screenshotDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
}

let screenshotPruneLock = NSLock()

func pruneScreenshots(maxKeep: Int = 3) {
    screenshotPruneLock.lock()
    defer { screenshotPruneLock.unlock() }
    guard let urls = try? FileManager.default.contentsOfDirectory(
        at: screenshotDir,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
    ) else { return }

    let candidates = urls.filter { $0.lastPathComponent.hasPrefix("desktop-") }
    let sorted = candidates.sorted { a, b in
        let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        return da > db
    }
    if sorted.count > maxKeep {
        for stale in sorted.dropFirst(maxKeep) {
            try? FileManager.default.trashItem(at: stale, resultingItemURL: nil)
        }
    }
}

func isScreenLocked() -> Bool {
    guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    if let locked = dict["CGSSessionScreenIsLocked"] as? Bool { return locked }
    if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber { return lockedNum.boolValue }
    return false
}
