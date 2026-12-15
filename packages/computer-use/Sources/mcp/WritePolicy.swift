import Foundation

// MARK: - Tiered Permission Guardrail Policy (v1.8.0: blocked / view_only / click_only / confirm_sensitive / full)

enum AppAccessKind: String {
    case read
    case click
    case keyboard
    case write
}

enum AppPolicyMode: String {
    case blocked
    case viewOnly = "view_only"
    case clickOnly = "click_only"
    case confirmSensitive = "confirm_sensitive"
    case full
}

struct WritePolicyConfig {
    let allowBundleIds: Set<String>
    let blockedBundleIds: Set<String>
    let confirmBundleIds: Set<String>
    let appModes: [String: AppPolicyMode]
    let confirmKeywords: [String]
    let corruptPolicy: Bool
}

let defaultBlockedBundles: Set<String> = [
    "com.apple.keychainaccess",
    "com.apple.passwords",
    "com.1password.1password",
    "com.agilebits.onepassword7",
]

let defaultConfirmBundles: Set<String> = [
    "com.apple.systempreferences",
]

let defaultConfirmKeywords: [String] = [
    "确认支付", "立即支付", "付款", "转账", "永久删除", "彻底删除", "抹掉所有", "抹掉",
    "重置密码", "允许访问钥匙串", "始终允许",
    "delete forever", "permanently delete", "erase all", "confirm payment",
    "pay now", "purchase", "buy now", "transfer funds", "wire transfer", "always allow",
]

func loadWritePolicy() -> WritePolicyConfig {
    let policyURL = configDir.appendingPathComponent("policy.json")
    var allow = Set<String>()
    var blocked = defaultBlockedBundles
    var confirm = defaultConfirmBundles
    var modes: [String: AppPolicyMode] = [:]
    var keywords = defaultConfirmKeywords

    var corrupt = false
    if FileManager.default.fileExists(atPath: policyURL.path) {
        if let data = try? Data(contentsOf: policyURL),
           let obj = (try? JSONSerialization.jsonObject(with: data, options: [])) as? [String: Any] {
            if let arr = obj["allowBundleIds"] as? [String] {
                allow = Set(arr.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
            }
            if let arr = obj["blockedBundleIds"] as? [String] {
                blocked = Set(arr.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
            }
            if let arr = obj["confirmBundleIds"] as? [String] {
                confirm = Set(arr.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
            }
            if let rawModes = obj["appModes"] as? [String: String] {
                for (k, v) in rawModes {
                    let bid = k.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
                    let mStr = v.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
                    if !bid.isEmpty {
                        // Fail closed on unrecognized mode names so typos like "read_only" never degrade to .full.
                        modes[bid] = AppPolicyMode(rawValue: mStr) ?? .blocked
                    }
                }
            }
            if let arr = obj["confirmKeywords"] as? [String] {
                keywords = arr.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            }
            if let extra = obj["extraConfirmKeywords"] as? [String] {
                keywords.append(contentsOf: extra.map { $0.lowercased().trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
            }
        } else {
            corrupt = true
            let msg = "[agy-computer-use] WARNING: failed to parse \(policyURL.path); failing closed to blocked mode.\n"
            FileHandle.standardError.write(Data(msg.utf8))
        }
    }
    return WritePolicyConfig(
        allowBundleIds: allow,
        blockedBundleIds: blocked,
        confirmBundleIds: confirm,
        appModes: modes,
        confirmKeywords: keywords,
        corruptPolicy: corrupt
    )
}

func resolveAppPolicyMode(bundleId: String?, policy: WritePolicyConfig) -> AppPolicyMode {
    if policy.corruptPolicy {
        return .blocked
    }
    let bidLower = (bundleId ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    guard !bidLower.isEmpty else { return .full }
    if policy.allowBundleIds.contains(bidLower) {
        return .full
    }
    if let explicit = policy.appModes[bidLower] {
        return explicit
    }
    if policy.blockedBundleIds.contains(bidLower) {
        return .blocked
    }
    if policy.confirmBundleIds.contains(bidLower) {
        return .confirmSensitive
    }
    return .full
}

func enforceReadPolicy(bundleId: String?, appName: String?) throws {
    let policy = loadWritePolicy()
    let mode = resolveAppPolicyMode(bundleId: bundleId, policy: policy)
    if mode == .blocked {
        let bidLower = (bundleId ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let displayApp = appName?.isEmpty == false ? appName! : (bundleId ?? "unknown app")
        throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
            NSLocalizedDescriptionKey: "POLICY_BLOCKED: automated access to '\(displayApp)' (\(bidLower)) is blocked by policy (~/.config/agy-computer-use/policy.json)."
        ])
    }
}

func enforceWritePolicy(
    bundleId: String?,
    appName: String?,
    targetLabel: String?,
    confirmSensitive: Bool,
    kind: AppAccessKind = .write
) throws {
    if kind == .read {
        try enforceReadPolicy(bundleId: bundleId, appName: appName)
        return
    }
    let policy = loadWritePolicy()
    let bidLower = (bundleId ?? "").lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    let displayApp = appName?.isEmpty == false ? appName! : (bundleId ?? "unknown app")
    let mode = resolveAppPolicyMode(bundleId: bundleId, policy: policy)

    switch mode {
    case .blocked:
        throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
            NSLocalizedDescriptionKey: "POLICY_BLOCKED: automated writes to '\(displayApp)' (\(bidLower)) are blocked by write policy (~/.config/agy-computer-use/policy.json)."
        ])
    case .viewOnly:
        throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
            NSLocalizedDescriptionKey: "POLICY_VIEW_ONLY: '\(displayApp)' (\(bidLower)) is restricted to read-only inspection (appModes=view_only in policy.json)."
        ])
    case .clickOnly:
        if kind == .keyboard || kind == .write {
            throw NSError(domain: "agy.computer-use", code: 61, userInfo: [
                NSLocalizedDescriptionKey: "POLICY_CLICK_ONLY: keyboard/text/state writes to '\(displayApp)' (\(bidLower)) are denied (appModes=click_only in policy.json). Only click/press actions are permitted."
            ])
        }
    case .confirmSensitive:
        if !confirmSensitive {
            throw NSError(domain: "agy.computer-use", code: 62, userInfo: [
                NSLocalizedDescriptionKey: "APPROVAL_REQUIRED: automated writes to sensitive app '\(displayApp)' (\(bidLower)) require explicit user approval (pass confirmSensitive: true after user confirms)."
            ])
        }
    case .full:
        break
    }

    if !confirmSensitive, let lbl = targetLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !lbl.isEmpty {
        let lblLower = lbl.lowercased()
        for kw in policy.confirmKeywords {
            if !kw.isEmpty && lblLower.contains(kw) {
                throw NSError(domain: "agy.computer-use", code: 62, userInfo: [
                    NSLocalizedDescriptionKey: "APPROVAL_REQUIRED: control '\(lbl)' in '\(displayApp)' matched sensitive keyword '\(kw)'. Ask the user before passing confirmSensitive: true."
                ])
            }
        }
    }
}
