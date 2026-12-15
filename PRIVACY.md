# Privacy Policy — NullG (Chrome Bridge)

**Effective Date:** December 2026

## 1. Local Extension Processing & External AI Client Boundary
NullG — Chrome Bridge itself runs **exclusively on your local machine**:
- The Chrome extension communicates only with your local Native Messaging Host (`com.nullg.chrome_bridge`) and local loopback bridge (`127.0.0.1`).
- **Zero author-operated servers:** The extension never sends page contents, DOM snapshots, screenshots, tab lists, cookies, console logs, or network diagnostics to any remote server owned by the project authors.
- **Zero analytics or telemetry:** No tracking pixels, crash reporters, or third-party scripts are bundled or loaded.
- **Important AI client disclosure:** Because this extension bridges Chrome to a user-configured local AI agent/MCP client (such as Google Antigravity), any page content, tab titles/URLs, screenshots, or diagnostics explicitly requested by that local AI agent may subsequently be forwarded by the AI client to whichever cloud or local LLM provider the user has configured. You remain in control of which tabs and commands are executed and can pause or stop automation at any time.

## 2. Data Accessed & Purpose
The Chrome Web Store build requests only the Chrome permissions required to fulfill explicit local automation commands initiated by the user's local AI agent (it does **not** request the `identity` permission and does **not** collect Google account email addresses):
- **`tabs`:** Lists open tab metadata (tab ID, window ID, title, URL, active/focused status) to the local loopback Hub so the user's agent can select the intended tab, and creates/activates/closes tabs (including isolated windows).
- **`<all_urls>` / `scripting`:** Inspects DOM accessibility trees and performs structured UI interactions on user-selected tabs. Arbitrary string JS `eval` and raw CDP passthrough are disabled in the Chrome Web Store build.
- **`debugger`:** Captures background/full-page tab screenshots, assigns user-selected local files to `<input type="file">`, handles JS dialogs, and collects read-only Console/Network diagnostics without opening port 9222.
- **`nativeMessaging`:** Exchanges the per-machine loopback session token with the locally installed host (`com.nullg.chrome_bridge`) without bundling static credentials in the extension.
- **`storage` / `offscreen` / `alarms`:** Stores a random local profile ID (`prof-<hex>`) and persisted user Pause state across Service Worker restarts, and maintains the local loopback keepalive.

## 3. Built-In Privacy, Pause & Redaction Controls
- **Persisted User Pause & Emergency Stop:** Click the extension icon at any time to pause automation (persisted across Service Worker restarts; fails closed if storage is unavailable) or click **Stop & Detach All** to immediately block new commands while canceling in-flight DOM batches, persisting Pause, and detaching debugger sessions (reporting explicit warnings if any batch cancel or detach fails).
- **Sensitive Input Extraction & Snapshot Guard:** Both DOM snapshots and declarative DOM batch steps (`extract` / `if_text` / `loop_until`) use standard HTML/attribute heuristics (`input[type="password"]`, OTP/2FA/credit-card `autocomplete` values, and credential field names/labels) to omit sensitive input values and block extraction of sensitive `data-*` attributes. Because sites may use custom non-standard widgets, users should still pause automation on highly sensitive flows.
- **Automatic Credential Redaction:** Console logs and network diagnostics strip URL fragments, apply a strict safe-header allowlist (unknown custom headers are redacted), omit HTTP headers by default (`includeHeaders: false`), and apply JSON-aware + pattern-based redaction for `Authorization`/cookie/API-key/Bearer/JWT/secret fields (defense-in-depth; novel unstructured secret formats may still appear in page text).
- **Local File Upload Guardrails:** File uploads reject symbolic links, non-regular files, and paths outside configured allowed directories (with optional `NULLG_UPLOAD_STRICT_SESSION=1` / `AGY_UPLOAD_STRICT_SESSION=1` `O_NOFOLLOW` identity-verified copy staging). Full local paths are never echoed back to the model.

## 4. Source Transparency
All source code is auditable in the project repository. The authors do not operate any backend storing user browsing data and therefore have no server-side data to sell, share, or retain.
