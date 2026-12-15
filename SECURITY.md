# Security Policy

## Supported Versions
| Version | Supported |
| :--- | :--- |
| `1.x` | Yes |
| `< 1.0.0` | No (upgrade to `1.x`) |

## Threat Model & Built-In Guardrails
NullG provides high-privilege local browser and Apple Silicon macOS desktop automation. Defense-in-depth controls are enforced at every boundary:

1. **Chrome Web Store Build Hardening (`npm run build:cws`)**
   - Store packages (`dist/nullg-chrome-bridge-cws.zip`) contain zero bundled tokens, authenticate via Chrome Native Messaging (`com.nullg.chrome_bridge`), omit the `identity` permission, and disable **both** arbitrary JS evaluation (`allowArbitraryEval: false`) **and** raw CDP passthrough (`allowRawCdp: false`) at both the extension and Hub layers (`NULLG_STORE_MODE=1` / `AGY_STORE_MODE=1` also hides those tools from MCP `tools/list`).
   - Extension `Pause Agent` and `Stop & Detach All` controls persist across Service Worker restarts (fail-closed if storage is unavailable, epoch-guarded against stale boot reads), block remote `reload_extension` while paused, cancel active DOM batches and detach debugger sessions in parallel (surfacing `ok: false` on any incomplete cancel/detach), and enforce trusted extension sender checks.
2. **Sensitive Field & Output Path Boundaries**
   - Chrome DOM snapshots and batch steps (`extract`/`if_text`/`loop_until`) omit/block values from password inputs (`input[type="password"]`), OTP/payment `autocomplete` fields, heuristic credential-named inputs, and secret `data-*` attributes.
   - macOS native `AXCore` (both bulk `axNodeFullAttrs` and single `readAXValueString`) and `desktop_ax_batch(extract)` refuse to decode/read `AXSecureTextField` and heuristic credential/OTP/password inputs.
   - Native GIF export (`desktop_screenshot(exportGifFrames)`) restricts output to canonical paths inside the managed screenshots directory or system temp directory, requires `.gif`, rejects symlinks/existing-file overwrites/same-as-input paths, commits strictly via non-overwriting atomic `link(2)` from a private `0700` staging dir, and enforces pre-decode source (100M px/frame) & projected cumulative (48M px) pixel budgets with strict thumbnail decoding (32 MiB/frame cap).
3. **Five-Tier macOS App Write Policy (`~/.config/nullg-computer-use/policy.json`, legacy `~/.config/agy-computer-use/policy.json`)**
   - Modes: `blocked`, `view_only`, `click_only`, `confirm_sensitive`, `full`.
   - Password managers (1Password, Apple Passwords, Keychain Access) are `blocked` by default across AX trees, screenshots, OCR, focus, and input injection. Unknown or malformed policies fail closed to `blocked`.
4. **Fail-Closed Element, Target & Upload Isolation**
   - Chrome and macOS AX element refs are bound to `(profile, tabId, frameId, documentId, snapshotId)` or `(pid, windowId, snapshotId)` with live fingerprint checks. `ocr_click` validates positive coordinates and re-verifies live window ownership/bounds immediately before clicking.
   - `chrome_upload_files` checks directory allowlists before leaf stat, rejects symlinks and non-regular files, supports `NULLG_UPLOAD_STRICT_SESSION=1` (legacy `AGY_UPLOAD_STRICT_SESSION=1`) with `O_NOFOLLOW` identity- and size-verified ephemeral copy staging to reduce check-to-use TOCTOU windows, and never echoes full paths.
   - `chrome_diagnostics` omits HTTP headers by default (`includeHeaders: false`), strips URL fragments, enforces a safe-header allowlist, and applies depth-bounded recursive JSON + regex redaction for standard Bearer/Basic/JWT/API-key/token/secret patterns (defense-in-depth).
5. **Untrusted Content Framing**
   - Observed web/AX/OCR/clipboard responses carry `contentSecurity` metadata with per-response `boundaryNonce` and prompt-injection heuristic risk scoring.

## Reporting a Vulnerability
Please report suspected security vulnerabilities privately via the repository's **GitHub Security Advisories** ("Report a vulnerability" in the Security tab) rather than opening a public issue. Include reproduction steps, OS/Chrome/Node versions, and the affected component (`chrome-extension`, `chrome-bridge`, `computer-use`, or `core-proxy`).
