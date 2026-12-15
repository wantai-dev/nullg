# NullG — Chrome Web Store (CWS) Submission & Review Guide

## 1. Build & Audit the Store Package
```bash
npm run build:cws
```
This generates:
- `dist/cws-extension/` — clean Manifest V3 staging directory (zero bundled tokens, `allowArbitraryEval: false`, `allowRawCdp: false`, `nativeMessaging` enabled, `identity` removed, `popup.html` Pause / Stop control panel, 16/48/128 PNG icons).
- `dist/nullg-chrome-bridge-cws.zip` — ready to upload to the Chrome Web Store Developer Dashboard.

The builder automatically fails if any forbidden pattern (`eval(`, `new Function(`, remote `<script src="http...">`, non-empty static token, unused `identity` permission, missing `EVAL_DISABLED_IN_STORE_BUILD` / `RAW_CDP_DISABLED_IN_STORE_BUILD` / `hydratePauseState` guards, or missing icons) is detected.

## 2. Visibility & Listing Settings
- **Visibility:** Choose **Public** (avoid Unlisted when requesting `debugger` + `<all_urls>`).
- **Single Purpose Description:**
  > NullG bridges Chrome tabs to a local developer AI assistant (such as Google Antigravity or MCP clients) over Chrome Native Messaging and loopback (`127.0.0.1`) for structured DOM inspection, form automation, diagnostics capture, and screenshots without enabling remote debugging port 9222.
- **Privacy Policy URL:** `https://github.com/wantai-dev/nullg/blob/main/PRIVACY.md` (published directly in the public repository).

## 3. Permission Justifications (Copy for CWS Privacy Tab)
- **`debugger`:** Used strictly for fixed, internal extension operations: background/full-page screenshots (`Page.captureScreenshot`), JS dialog handling (`Page.handleJavaScriptDialog`), local `<input type="file">` assignment (`DOM.setFileInputFiles`), background viewport click dispatch (`Emulation.setFocusEmulationEnabled` + `Input.dispatchMouseEvent`), and read-only Console/Network diagnostics (`Runtime`/`Log`/`Network`) without opening port 9222. Raw CDP passthrough (`chrome_cdp_command`) and arbitrary JS `eval` (`chrome_eval`) are **completely disabled** in the Chrome Web Store build. Users can detach all active debugger sessions with one click (`Stop & Detach All`).
- **`<all_urls>` (host permissions):** Developers and local AI assistants automate arbitrary localhost staging servers, internal dashboards, and user-chosen web apps; static domain allowlists cannot cover user-defined developer URLs.
- **`scripting`:** Injects bundled, self-contained MV3 functions into user-selected tabs to build compact DOM accessibility snapshots and execute structured click/fill/select/batch interactions (zero remotely hosted code; DOM snapshots and batch steps filter standard password/OTP/payment credential inputs).
- **`tabs`:** Lists open tab metadata locally to the user's loopback Hub so the user's agent can target the intended tab, and creates/activates/closes tabs (including isolated windows).
- **`nativeMessaging`:** Performs a local handshake with `com.nullg.chrome_bridge` to retrieve the per-machine loopback session token without bundling static credentials in the extension.
- **`storage` / `offscreen` / `alarms`:** Persists a random local profile ID (`prof-<hex>`) and the user's Pause state across Service Worker restarts (fail-closed if storage is unavailable), and maintains the local loopback keepalive.
- *(Note: `identity` is NOT requested by the Chrome Web Store package. On Windows, run `npm run register-native-host -- --extension-id <id> --verify` on a local Windows machine to verify Registry discovery + live stdio ping before testing.)*

## 4. Reviewer Pre-Requisites (Complete BEFORE Testing the Extension)
Because the Chrome Web Store build communicates exclusively with a local companion host (zero cloud servers), reviewers testing live functionality locally should run these 3 commands first (Node.js 20+ required on macOS, Linux, or Windows):

```bash
# 1) Start the local loopback Hub (127.0.0.1:18923) in cross-platform Chrome-only mode
npm run install-chrome-only

# 2) Register the Native Messaging Host for the loaded Extension ID and verify live ping/pong
#    (Copy the 32-character Extension ID from chrome://extensions after installing the package)
npm run register-native-host -- --extension-id <32-char-extension-id> --verify

# 3) Start the local privacy-safe test fixture server (http://127.0.0.1:18991)
npm run race:server
```
Expected verification outputs:
- `install-chrome-only`: JSON with `"ok": true, "hubHealthy": true, "hubVersion": "1.0.0"`.
- `register-native-host --verify`: JSON with `"ok": true, "pingVerified": true` (and Windows registry key read-back on Windows).
- `race:server`: prints `baseUrl: "http://127.0.0.1:18991"` with routes `/t4-host`, `/t5-upload`, `/t6-canvas`, `/t7-diagnostics`.

Troubleshooting:
- If the popup displays `OFF` / `disconnected`, verify the Extension ID passed to `register-native-host` matches `chrome://extensions` exactly, then click **Reconnect** in the popup.
- To clean up after review: `npm run register-native-host -- --uninstall`.

## 5. Recommended 60-Second Reviewer Demo Video Script
1. Open `chrome://extensions` with the CWS build installed, click the toolbar icon, and show the popup (`ON`, Build: `CWS Store`, Transport: `native_messaging`, `Pause Agent`, `Stop & Detach All`).
2. Open `http://127.0.0.1:18991/t4-host`, run a structured snapshot + form fill from the local agent, and confirm live popup counters update.
3. Show that calling `chrome_eval` or `chrome_cdp_command` against the CWS build is rejected (`EVAL_DISABLED_IN_STORE_BUILD` / `RAW_CDP_DISABLED_IN_STORE_BUILD`).
4. Click **Pause Agent**, reload or idle the Service Worker, and confirm commands remain rejected (`AGENT_PAUSED_BY_USER`).
5. Click **Stop & Detach All** while diagnostics capture is active on `/t7-diagnostics` and confirm the Chrome debugger banner disappears immediately.
