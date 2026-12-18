# NullG (`v1.0.3`)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-wantai-dev-nullg-6bf18e95/badge.svg)](https://www.tensorblock.co/mcp/servers/github-wantai-dev-nullg-6bf18e95)

**Zero-hijack, fail-closed background Computer Use for real Chrome & Apple Silicon macOS** — built for **Google Antigravity** and standard MCP agents.

[简体中文](./README.zh-CN.md) · [Privacy Policy](./PRIVACY.md) · [Security Policy](./SECURITY.md) · [CWS Review Guide](./docs/CWS_REVIEW_GUIDE.md) · [Tool-Surface A/B JSON](./benchmarks/results/tool_surface.json) · [Reproducible E2E Race Protocol](./benchmarks/e2e_race/README.md)

<p align="center">
  <img src="./docs/assets/nullg-zero-hijack-demo.gif" alt="NullG v1.0.0 Zero-Hijack Computer Use Demo" width="900" />
</p>

### Why NullG?

Most open-source Computer Use stacks take over your mouse, launch blank headless browsers without your login sessions, and burn massive context windows. **NullG** is built around four hard guarantees:

- **Zero Focus Steal**: Keep typing in your editor while NullG operates native macOS apps via background `AXUIElement` / `CGEventPostToPid` and runs Chrome tasks in `isolated` windows (9/9 checkpoints `Frontmost App Unchanged: true`).
- **Real Signed-In Chrome (Zero `--remote-debugging-port=9222` Prompt)**: Automates already signed-in multi-profile Chrome over authenticated `127.0.0.1` loopback + Chrome Native Messaging (`com.nullg.chrome_bridge`), with cross-origin `iframe` refs, CSS-grid visual zoom, one-step `observe`, one-step Canvas `ocr_click` (**258 ms warm**), pre-armed `dialog.autoHandle`, and honest synthetic fallback if third-party password extensions inject a `chrome-extension://` iframe.
- **Native Apple Silicon Speed & `-85.7%` Tool Context**: Zero npm runtime dependencies. Compiled `arm64` Swift MCP + auto-recycling `ScreenCaptureKit` & Apple Vision OCR workers + **Core 24 proxy** (`93 → 24` tools, `36,018 B` / ~9,005 tokens, `1.42 ms` warm p50).
- **Fail-Closed Security by Default**: 1Password / Apple Passwords / Keychain default to `POLICY_BLOCKED`; password/OTP fields omitted from snapshots & batches; network headers/tokens auto-`[REDACTED]`; Chrome Web Store build disables `eval` & raw `cdp` and adds a persisted `Pause` / `Stop & Detach All` popup kill switch.

### 30-Second Install

```bash
git clone https://github.com/wantai-dev/nullg.git && cd nullg

# Apple Silicon macOS (Chrome Bridge + native Swift macOS Computer Use + Core 24 proxy)
npm run install-core-proxy

# Cross-platform Chrome Bridge only (macOS / Linux / Windows — skips Swift build)
npm run install-chrome-only
```

Then open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `./chrome-extension` (badge turns green **ON**).

### Live 8-Task Real-Machine Benchmark (`v1.0.0` vs Pre-Release Baseline vs Codex CLI `0.177.1`)

Measured on Apple Silicon macOS 27.2 (`Build 26B123`) using the reproducible privacy-safe local fixture `npm run race:server` (pure stock Core 24, zero extra-tool overrides):

| Metric / Task | **NullG `v1.0.0`** | Pre-Release Baseline | Codex CLI `0.177.1` (`gpt-6.2-sol`) |
| :--- | :--- | :--- | :--- |
| **Pass Rate (8 Tasks)** | **8/8 PASS (100%)** + GIF | 8/8 PASS + GIF | 4/8 PASS · 1 PARTIAL · 3 desktop N/A |
| **Native macOS Desktop (T1/T2/1Password Guard)** | **3/3 PASS** (`0 B` prior AX tree on T1 via cross-locale `titles`; `POLICY_BLOCKED` 26.9 ms) | 3/3 PASS (10.9 KB prior AX dump) | **0/3 UNAVAILABLE** (no desktop backend) |
| **Web MCP Calls (T3–T7)** | **17 calls (`-48.5%`)** | 33 calls | 11 REPL calls (incl. 4 setup retries) |
| **Pure Engine Time (All 8 + GIF / Web 5)** | **11.36 s (`-42.7%`)** / **7.14 s** | 19.83 s / 11.51 s | — / 5.43 s pure tool (**151.51 s** E2E w/ LLM) |
| **T6 Pure Canvas CJK Button (`导出报表`)** | **2 calls · 1,735 ms** (one-step `ocr_click` 906 ms; 258 ms warm) | 7 calls · 2,888 ms (7,096 ms pre-fix) | 2 calls · 140 ms (headless, cloud vision) |
| **T7 Diagnostics Redaction + `prompt()`** | **PASS · 8 calls · 1,198 ms** (`autoHandle` 98 ms, **0 secret leaks**) | PASS · 13 calls · 2,450 ms | **PARTIAL** (headers/cookies/tokens exposed in plaintext) |
| **Signed-In Real Chrome + 0 Focus Steals** | **Yes** (`9/9` frontmost unchanged) | Yes (`9/9` unchanged) | Headless blank profile only |

---

## Capabilities Overview

High-speed, zero-npm-dependency local MCP suite giving **Google Antigravity** (plus optional cross-client support) multi-profile real Chrome control (**cross-platform: macOS / Linux / Windows**) and native Apple Silicon macOS desktop automation — with `cua-driver` strictly opt-in.

- **Tier 1 · Chrome Bridge (`16` tools, cross-platform macOS/Linux/Windows)** — Control already signed-in real Chrome tabs across multiple isolated Chrome profiles over authenticated `127.0.0.1` loopback (`chrome-extension` MV3 native ES modules, **no `--remote-debugging-port=9222` prompt**). Supports same-origin & cross-origin `iframe` refs, `ISOLATED`-world `Map` ref storage, fail-closed `chrome_snapshot({ since, includeScreenshot, grid, zoom })` (incremental diff + inline CSS-coordinate grid/zoom visual snapshots), **one-step `observe` on `chrome_open_tab` / `chrome_interact` / `chrome_batch`**, **isolated / incognito windows (`chrome_open_tab(isolated/incognito)`)**, **fast focus-emulated `click_point` (~243–339ms on background tabs with 1.6× DPR auto-conversion + 64×64 `verifyVisualChange`)**, **one-step `chrome_interact(action:"ocr_click")` with element-cropped Vision OCR**, **declarative `chrome_batch` (`extract` + strict `{{var}}` interpolation + `if_text` + bounded `loop_until <= 20` + sensitive input redaction)**, **`chrome_upload_files`** (no 10 MB cap, symlink rejection, `NULLG_UPLOAD_STRICT_SESSION=1` copy-on-validate staging), **pre-armed `chrome_dialog(watch, autoHandle)`** (zero-deadlock `alert`/`confirm`/`prompt`), **`chrome_diagnostics`** (`includeHeaders: false` default, fragment strip, safe-header allowlist, secret redaction), and **Chrome Web Store compliant build (`npm run build:cws`)** (`dist/nullg-chrome-bridge-cws.zip`) using Chrome Native Messaging (`com.nullg.chrome_bridge`), persisted Pause / `Stop & Detach All` popup kill switch, zero bundled secrets, and disabled `eval` & raw `cdp`.
- **Tier 2/3 · Native macOS Computer Use (`14` tools, Apple Silicon macOS)** — Compiled `arm64` Swift MCP server with auto-recycling `ScreenCaptureKit` (`sck_helper`) and Apple Vision OCR (`ocr_worker`, Rev 2 pinned on macOS 27.2 Build `26B123`, automatic >1600px thumbnail downscaling), batched AX IPC + `compact` & `since` diff + **`titles` OR-filter**, background `CGEventPostToPid` mouse/keyboard (`verifyVisualChange` + `backgroundIgnoredSuspected`), **`desktop_ax_batch` (`titles` cross-locale alias arrays, `titleRegex`, `ocr_click` with live window re-verification, `extract` with `AXSecureTextField` guard, bounded `loop_until`)**, **zero-dependency native macOS `ImageIO` animated GIF replay (`desktop_screenshot(exportGifFrames)`)**, `desktop_invoke_menu`, `desktop_window_control`, `desktop_app`, `desktop_clipboard`, and **5-tier per-`bundleId` `policy.json` guardrails**.
- **Core Proxy (`93 → 24` tools)** — Thin stdio MCP aggregator preserving **100% verbatim native JSON Schemas** under short `mcpServers.core` key (all qualified tool names `<= 53` chars, under Antigravity's 64-char ceiling), combining 12 Chrome (full tab lifecycle + visual snapshot + `ocr_click`) + 12 native macOS tools (`cua-driver` opt-in via `NULLG_PROXY_INCLUDE_CUA=1`). Internal plugin/server IDs (`agy-*`) and `AGY_*` environment variables remain supported for seamless backwards compatibility.

---

## Architecture

```mermaid
flowchart TD
    Host["MCP Client (Google Antigravity)"]
    Proxy["Core Proxy: mcp_proxy.mjs (24/93 native schemas, cancel pass-through)"]

    Host -->|"Default Core 24"| Proxy
    Host -.->|"Or direct servers"| T1
    Host -.->|"macOS native"| T2A
    Proxy --> T1
    Proxy --> T2A
    Proxy -.->|"Opt-in: NULLG_PROXY_INCLUDE_CUA=1"| T2C

    subgraph Web["Tier 1: Signed-In Chrome (macOS / Linux / Windows, Zero 9222 Prompt)"]
        T1["NullG Chrome Bridge MCP (16 tools + content_security.mjs)"]
        Hub["Loopback Hub 127.0.0.1:18923 (256-bit token + com.nullg.chrome_bridge)"]
        Ext["NullG MV3 Extension (popup kill switch, isolated windows, click_point, batch flow)"]
        T1 --> Hub --> Ext
    end

    subgraph Background["Tier 2: Optional Background Pixel Driver"]
        T2C["cua-driver MCP (opt-in)"]
    end

    subgraph Native["Tier 2/3: Native Apple Silicon Swift MCP (macOS)"]
        T2A["NullG macOS Computer Use MCP (14 tools, 5-tier WritePolicy, ImageIO GIF, contentSecurity)"]
        SCK["sck_helper Worker (ScreenCaptureKit)"]
        OCR["ocr_worker (Apple Vision Rev 2/3 + circuit breaker)"]
        AX["AXUIElement Engine (batched IPC, ocr_click, extract, loop_until)"]
        T2A --> SCK
        T2A --> OCR
        T2A --> AX
    end
```

---

## Historical Frozen Benchmarks (`v1.8.0` Baseline, `c9158d3`)

Measured on frozen clean signed commit **`c9158d3`** prior to the `NullG` brand rename (`gitDirty: false`, binaries `mcp=553c31b2e260`, `sck=67f140f0f554`, `ocr=337afbda56d6`, `ocr_worker=9c7a5001a3fc`, `chrome-bridge=1.8.0`; see [tool_surface.json](./benchmarks/results/tool_surface.json) for current `v1.0.0` Core 24 tool-surface numbers), **macOS 27.2 (Build 26B123), Apple Silicon (`arm64`), 8 CPUs, 16 GB RAM**, **`Frontmost App Unchanged: true`**, `ANECompilerService` 0% CPU delta (`1:59.53` before & after, `OCR rev pin = 2`).

### 1. Core Speed & Same-Run `cua-driver` Comparison

| Operation | `NullG 1.8.0` (frozen `c9158d3`) | `v1.6.0` baseline | `cua-driver 0.73.1` (same run) | Notes |
| :--- | ---: | ---: | ---: | :--- |
| `desktop_list_windows` (x5 p50) | **2.03ms** | 1.84ms | 74.76ms | **36.8× faster** (`includeOffscreen:true` optional) |
| Window inline JPEG screenshot (warm x10 p50 / p95) | **59.12ms** / 78.71ms | 54.32ms / 66.73ms | 82.89ms (JPEG) / 84.1ms (AX+JPEG) | `sck=10/10`, `front_same = true` (**1.40× faster**) |
| Calculator AX `skeleton` (x5 p50) / `rootRef` drill-down | **8.56ms** / **16.88ms** | 6.69ms / 26.89ms | — | `rootRef` **1.59× faster**; full → `compact`: 18,778 B → **4,623 B (-75.4%)**; `since:"latest"`: **1,269 B (-93.2%)** |
| `desktop_ax_batch` (5-key + `observe`, background) | **80.07ms** p50 | 74.71ms | — | `front_same = true`, 9 actions + `ifExists`/`retry` |
| Offline Retina OCR (warm x3 p50, `worker_rev2_pinned`) | **69.54ms** (`conf=1`) | 226.06ms | No built-in OCR | **3.25× faster (-69.2%)** via auto-recycling `ocr_worker` |
| Offline OCR relative `region` crop | **42.17ms** | 209.72ms | — | **4.97× faster (-79.9%)** (`Allow9527テスト`) |
| Cross-origin `iframe` `allFrames` / 3-step `chrome_batch` | **4.14ms** / **2.85ms** | 5.16ms / 2.48ms | — | Frame-locked + hidden-trap scan |
| Reproducible 20-task scorecard | **20/20 PASSED (100%)** | 20/20 | — | **`Frontmost App Unchanged: true`**; see [latest.md](./benchmarks/results/latest.md) |

### 2. Tool-Surface Slimming A/B (`npm run bench:surface`, commit `c9158d3`, binary `553c31b2e260`)

| Profile | Total Tools | Raw JSON Schema Bytes | Est. Schema Tokens (`bytes/4`) | Cold Init / Warm p50 |
| :--- | ---: | ---: | ---: | ---: |
| **Full Stack** (`chrome-bridge` 16 + `computer-use` 14 + `cua-driver` 63) | 93 | 239,822 B | ~59,957 | — / 2.13ms (direct) |
| **`v1.6.0` Core Proxy** (with `cua-driver` 3 tools) | 18 | 42,610 B | ~10,653 | 129.1ms / 2.17ms |
| **`v1.8.0` Core Proxy** (10 Chrome + 12 macOS, `cua` opt-in) | **22** (`-76.3%`) | **23,564 B** (**`-90.2%`**) | **~5,891** | **94.8ms** / **2.01ms** (`-0.12ms`) |
| **`v1.0.0` Core Proxy** (default 12 Chrome + 12 macOS, `cua` opt-in) | **24** (`-74.2%`) | **36,018 B** (**`-85.7%`**) | **~9,005** | **83.3ms** / **1.42ms** (`+0.51ms`) |

---

## Honest Comparison vs Ecosystem & First-Party Tools

Tags distinguish **`[Measured]`** (reproduced on this machine) from **`[Public Docs]`** (2026 official documentation/reporting; no identical cross-vendor ms benchmark exists).

| Dimension | `NullG` (`v1.0.0`, opt-in `cua-driver`) | Claude Computer Use (Code CLI / Desktop) | OpenAI Codex macOS App |
| :--- | :--- | :--- | :--- |
| **Scope & Portability** | `[Measured]` Open-source macOS `arm64` MCP plugins; works in Antigravity, Claude Code, etc. | `[Public Docs]` First-party closed integration on macOS | `[Public Docs]` First-party closed macOS app + workspace ecosystem |
| **Background / Cursor Isolation** | `[Measured]` Single-stream background AX + SkyLight (`front_same = true`); Canvas fallback uses foreground | `[Public Docs]` CLI desktop layer takes exclusive control (`Esc` to abort) | `[Public Docs]` Multi-app parallel background virtual cursors |
| **Locked-Mac Execution** | `[Measured]` Refuses actions when locked (explicit anti-goal to auto-unlock) | `[Public Docs]` Active desktop session | `[Public Docs]` Supports Locked-Mac execution |
| **Multi-Profile Chrome** | `[Measured]` Multi-profile isolation, cross-origin `iframe`, `ISOLATED` Map, zero 9222 prompt | `[Public Docs]` `Claude in Chrome` bound to official host | `[Public Docs]` Official Chrome extension + enterprise policy |
| **Offline CJK OCR** | `[Measured]` Apple Vision ~210–226ms (Rev 2 pinned on Build `26B123`; full `ja-JP` needs Rev 3) | `[Public Docs]` Cloud multimodal vision only | `[Public Docs]` Cloud multimodal vision only |
| **Visual Grounding** | Generic LLM via MCP (weaker on pure icon/Canvas UIs than jointly trained agents) | `[Public Docs]` End-to-end jointly trained model + tool | `[Public Docs]` End-to-end jointly trained model + multi-step recovery |
| **Safety & Prompt-Injection** | `[Measured]` `policy.json`, fail-closed refs, CSPRNG `contentSecurity` nonce + heuristic scanner (no native approval dialog) | `[Public Docs]` Per-app approval prompts, `Esc` abort, built-in prompt-injection checks | `[Public Docs]` Enterprise site/app policy, sandbox profiles, diff review |

> **Compared to broad GitHub frameworks**: repositories like `trycua/cua` (~34.8K+ stars) and `vercel-labs/agent-desktop` (~28.3K stars) cover cross-OS drivers, VM sandboxes, and large ecosystems (we reuse `cua-driver` ourselves). This repo focuses strictly on being **ultra-fast, lightweight, zero-dependency, and tightly contract-hardened for single-machine Apple Silicon macOS + Antigravity**.

---

## Security Model & Known Limitations

- **Untrusted Data Boundary (`contentSecurity`, `framing: "metadata_only"`)**: External text reads include `trust: "untrusted_external"`, `framing: "metadata_only"` (JSON string fields remain unwrapped for backwards compatibility), `sourceKind`, `sourceOrigin`, per-call CSPRNG `boundaryNonce` / `boundaryTag` (`UNTRUSTED_DATA_<12-hex>`), `riskLevel` (`"none" | "suspect"`), English & Chinese injection regex heuristics (`{ rule, matchLength }`, without re-echoing raw injection text), zero-width/BiDi scalar stripping & counting (catches split tricks like `ig\u200Bnore previous instructions`), and ancestor-aware hidden-CSS DOM trap detection (emits `{ tag, reason, charLength }` metadata only — never echoes raw `display:none` attacker text into the snapshot). Chrome error strings that may include page-controlled exceptions append `[contentSecurity trust=untrusted_external ...]` while keeping canonical error prefixes intact.
  - **Honest limitation**: Heuristic detection is **defense-in-depth only** — it cannot catch every novel adversarial phrasing. Never rely on it as the sole barrier for destructive actions.
- **Write Policy (`~/.config/nullg-computer-use/policy.json`, or legacy `~/.config/agy-computer-use/policy.json`)**: Supports `allowBundleIds`, `blockedBundleIds` (`POLICY_BLOCKED`), `confirmBundleIds`, and `confirmKeywords` (`APPROVAL_REQUIRED`, enforced on AX actions, `desktop_ax_batch`, `desktop_mouse` AX+CG hit targets including drag destination, and `desktop_keyboard` focused label + text). Override sensitive confirmation only with an explicit JSON boolean `confirmSensitive: true`.
- **Fail-Closed Refs & Strict Types**: Bare `e1`, stale, cross-tab, cross-window, and cross-frame refs fail closed (`INVALID_REF` / `STALE_REF` / `WINDOW_MISMATCH` / `TARGET_MISMATCH`). All Swift MCP boolean arguments use `CFBooleanGetTypeID()` (preventing Darwin Foundation `NSNumber` `1 → true` bridging).
- **Process-Group & Cooperative Batch Cancellation**: Every native subprocess spawns in its own process group (`POSIX_SPAWN_SETPGROUP`); `waitid(WNOWAIT)` + `kill(-pgid, SIGKILL)` guarantees grandchild cleanup on timeout, MCP `notifications/cancelled`, stdin EOF, or two-stage `SIGTERM`/`SIGINT` (`SIGTERM` 350ms → lock-held `SIGKILL` sweep 450ms → `sckWorker.shutdown()`). For `chrome_batch`, cancellation immediately aborts the MCP HTTP fetch, routes `cancel_batch` straight to the in-flight `activeBatchTargets` (`browserId`, `tabId`, locked `frameId`) into the matching frame's `ISOLATED` world (`window.__agyCancelledBatches` with active-batch protection, duplicate in-flight `batchId` rejection, and shared Hub `expiresAtEpochMs` 130s TTL strictly exceeding the clamped 120s batch deadline), requires both handshake `cancel_batch_ack` capability and `{ ok: true, acked: true }` injection proof (legacy un-reloaded extensions report `delivered: false`), and returns explicit `batchCancelDelivered=true|false` status (tagging undelivered external reasons with `contentSecurity`). `scripts/install.mjs` verifies Hub `/health` `version` + `capabilities` (`cancel_batch`, `reload_extension`, `snapshot_diff`), validates UID + absolute executable `node` realpath + exact `hub.mjs` suffix before signaling stale Hubs, refuses duplicate spawns on `EPERM`, installs allowlist-accurate Core 18 skills via symlink-rejecting same-directory atomic replacement (`writeManagedFileAtomic`), and exits non-zero (`ok: false`) on upgrade verification failure.
- **Hardened Extension Self-Reload (`reload_extension`) & Profile Identity Isolation**: Requires an explicit valid `{ ok: true, reloading: true }` ACK (`ackState`: `'pending' | 'accepted' | 'unknown'`; disconnect-before-ACK reports `ok: false, status: "unknown"` with typed `ExtensionCallError`), refuses reload on in-flight commands/batches (`status: "busy"`) or active reload (`status: "conflict"`), and guards disconnected profiles via bounded monotonic `reloadingBrowsers` locks (`<= 10s` independent of `waitMs`). Modern `1.5.14+` extensions enforce per-nonce two-phase `chrome.storage.local` persistence (`agyPendingReload:<nonce>` `scheduled → executing`, 1s monotonic per-write timeout), timestamped cancellation tombstones (`agyCancelledReloadNonces` + `agyCancelledReloadMeta`, capped at 32 with untruncated boot union, lossless legacy untimestamped migration, and per-nonce fallback keys deleted only after confirmed snapshot/pending removal), bounded 1s boot storage/identity timeouts (so hung storage never stalls WebSocket reconnect), and post-`chrome.runtime.reload()` `reload_invoking` proof (`reloadVerified: true` strictly requires new `workerInstanceId` + matching persisted nonce + `reload_invoking`; `--no-wait` honestly reports `status: "accepted", reloadVerified: false`). For multi-profile safety, Hub durably persists exact raw `browserId`s into `known_browsers.json` (mode `0600`, atomic temp+rename) before sending `welcome` (closing with `1011` on write failure while keeping in-process guards), rejects `prof-*`/`chrome-*` reserved alias prefixes (`INVALID_ALIAS`) and case-insensitive alias/`browserId` collisions (`DUPLICATE_ALIAS`), preserves distinct legacy leading/trailing-whitespace `browserId`s verbatim (both in `background.js` `getOrCreateBrowserId` and Hub registration) without collapsing aliases or connections, rejects both alias routing (`Ambiguous`, even when that alias matches a live `profileEmail`) and new non-empty `name_profile` assignments (`AMBIGUOUS_BROWSER_ID`, while still allowing `alias: ""` clearing — including exact/unique-fuzzy clearing when the legacy trimmed alias equals a live `profileEmail` — and rejecting non-string `alias` values) on trimmed keys whenever any distinct whitespace-differing sibling is present in online/reloading connections, `profiles.json`, `known_browsers.json`, or in-process `seenBrowserIds` *(known boundary: a legacy plain ledger produced by unshipped local commit `219e428` that already discarded raw whitespace cannot be distinguished from a normal single-profile ledger until that sibling connects with its raw ID or aliases are re-verified; plain `profiles.json` compatibility is preserved intentionally)*, reads `profiles.json` through null-prototype own-property lookups (`constructor`/`__proto__` return `alias: null`), and returns `Ambiguous`/`disconnected` fail-closed across exact and fuzzy online/offline selectors. `scripts/reload_extension.mjs` sets `redirect: 'error'`, validates `secret.json` token syntax before sending, redacts all stdout/stderr, preserves HTTP status on non-JSON errors, and exits non-zero on invalid, partial, or contradictory responses.
- **Screen Lock & `NSOpenPanel`**: Refuses interactive input when `CGSSessionScreenIsLocked` is set; never bypasses macOS TCC or `NSOpenPanel` clickjacking protections.

---

## Module Layout (`v1.0.3`)

- `packages/chrome-bridge/`: `hub.mjs`, `mcp_server.mjs`, `ocr_client.mjs` (persistent Apple Vision `ocr_worker` bridge), `native_host.mjs` (32-bit LE Native Messaging), `narrow_tools.mjs` (upload validation/staging & redaction), `reload_manager.mjs`, `profile_router.mjs`, `snapshot_registry.mjs`, `snapshot_diff.mjs`, `content_security.mjs`, `config.mjs`, `ws_server.mjs`.
- `packages/computer-use/Sources/`: Swift MCP server (`main.swift` + modular `mcp/*.swift` + `ocr_worker.swift` + `sck_helper.swift` + `ocr_helper.swift`).
- `packages/core-proxy/`: `mcp_proxy.mjs` (24-tool zero-dependency aggregator).
- `chrome-extension/` (MV3 native ES modules, zero build step): `background.js`, `dom_injected.js`, `diagnostics_helpers.js`, `reload_storage.js`, `snapshot_frames.js`, `popup.html`, `popup.js`, `offscreen.html`, `offscreen.js`, `icons/`.
- `scripts/`: `install.mjs` (macOS full or `--chrome-only` cross-platform), `register_native_host.mjs` (macOS/Linux/Windows registry + `--verify` / `--uninstall`), `build_cws_package.mjs`, `export_oss_snapshot.mjs`, `reload_extension.mjs`.
- `tests/`: `verify_all.mjs` + 11 suites in `tests/suites/` (incl. `v180_parity.mjs` & `v101_hardening.mjs`).

---

## Quickstart

### Prerequisites
- **Chrome Bridge Only (macOS / Linux / Windows)**: Node.js 20+ and Chrome / Chromium / Brave / Edge
- **Full macOS Desktop + Chrome Suite**: macOS 14+ on Apple Silicon (`arm64`) with Xcode Command Line Tools (`swiftc`, `codesign`), plus **Accessibility** and **Screen & System Audio Recording** permissions for your MCP host

### Build & Install

```bash
# Cross-platform Chrome Bridge only (macOS / Linux / Windows — skips Swift build)
npm run install-chrome-only

# Full Apple Silicon macOS suite (Chrome Bridge + native Swift Computer Use)
npm run install-plugins

# Recommended on macOS: install the 24-tool Core Proxy plugin (12 Chrome + 12 macOS)
npm run install-core-proxy

# Build Chrome Web Store compliant package (zero secrets, no eval/raw CDP, nativeMessaging + popup kill switch)
npm run build:cws

# Register & verify Native Messaging Host (macOS/Linux/Windows registry) for a CWS or unpacked Extension ID
npm run register-native-host -- --extension-id <32-char-extension-id> --verify

# Export a history-free, leak-scanned open-source snapshot to dist/oss-snapshot
npm run export:oss

# Reload unpacked Chrome extension in a verified profile without opening chrome://extensions
npm run reload-extension -- --browser <alias>
```

Load the unpacked Chrome extension in each Chrome profile you want to automate:
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `./chrome-extension`.
3. Confirm the badge turns **ON** (green) and run `chrome_name_profile` to tag each profile.

### Verify & Benchmark

```bash
npm test                 # 5/5 syntax, Hub security, RFC 6455, iframe, Swift MCP, scanner & proxy checks
npm run bench            # 20-task reproducible scorecard -> benchmarks/results/latest.{json,md}
npm run bench:compare    # Same 20 tasks + side-by-side cua-driver comparison
npm run bench:surface    # Real A/B tool-surface bytes/tokens/overhead -> benchmarks/results/tool_surface.json
```

### Environment Variables

All `NULLG_*` environment variables take priority; legacy `AGY_*` equivalents remain supported for backwards compatibility.

| Variable (Legacy Alias) | Values | Purpose |
| :--- | :--- | :--- |
| `NULLG_OCR_REVISION` (`AGY_OCR_REVISION`) | `2`, `3`, `auto` | Pin Apple Vision OCR revision. **Auto-pinned to `2` on macOS 27.2 Build `26B123`** where Vision Revision 3 repeatedly spins `ANECompilerService.xpc` for 25–75s even after reboot. Pass `NULLG_OCR_REVISION=auto npm run install-plugins` to unpin, or pass `forceRev3: true` on a single `desktop_ocr` call. Invalid values fail closed (`INVALID_ENV`). |
| `NULLG_OCR_REV3_COOLDOWN_SEC` (`AGY_OCR_REV3_COOLDOWN_SEC`) | integer (default `600`) | Rev 3 circuit-breaker cooldown duration after dual timeout. |
| `NULLG_DISABLE_SCK` (`AGY_DISABLE_SCK`) | `1` | Force `/usr/sbin/screencapture` instead of `sck_helper`. |
| `NULLG_STORE_MODE` (`AGY_STORE_MODE`) | `1` | Hide and reject `chrome_eval` & `chrome_cdp_command` in Chrome Bridge MCP server (CWS strict mode). |
| `NULLG_UPLOAD_STRICT_SESSION` (`AGY_UPLOAD_STRICT_SESSION`) | `1` | Restrict uploads to `NULLG_UPLOAD_SESSION_DIRS` with `O_NOFOLLOW` identity-verified copy staging. |
| `NULLG_PROXY_INCLUDE_CUA` (`AGY_PROXY_INCLUDE_CUA`) | `1` | Opt-in 3 `cua-driver` tools in Core Proxy (disabled by default). |
| `NULLG_PROXY_EXTRA_TOOLS` (`AGY_PROXY_EXTRA_TOOLS`) | comma-separated `server:tool` or `tool` | Expose additional upstream tools inside Core Proxy (e.g. `agy-computer-use:desktop_clipboard,agy-chrome-bridge:chrome_cdp_command`). |
| `NULLG_PROXY_DISABLE_CUA` (`AGY_PROXY_DISABLE_CUA`) | `1` | Hard-disable `cua-driver` inside Core Proxy. |
