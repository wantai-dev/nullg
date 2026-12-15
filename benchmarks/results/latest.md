# v1.8.0 Reproducible 20-Task Benchmark Scorecard

- **Timestamp**: 2026-12-08T17:59:36.318Z
- **Commit**: `c9158d3` (dirty: `false`)
- **Binaries (SHA-256 prefix)**: `mcp=553c31b2e260`, `sck=67f140f0f554`, `ocr=337afbda56d6`
- **Host**: macOS 27.2 (Build 26B123), `arm64`, 8 CPUs, 16 GB RAM
- **OCR Revision Pin**: `2`
- **ANECompilerService**: before running=`true` (1:59.53), after running=`true` (1:59.53)
- **Chrome Harness**: `isolated_loopback_hub_vm` (live hub connected browsers: 1)
- **Frontmost App Unchanged**: `true`
- **Result**: **20/20 PASSED (100%)**

| # | Category | Task | Status | Metric (p50 / wall) | Summary |
|---:|---|---|---|---:|---|
| 1 | A:AX | desktop_check_permissions | PASS | 66.31ms | 66.31ms (AX=true, SR=true, displays=1) |
| 2 | A:AX | desktop_list_windows (x5 median) | PASS | 2.03ms | p50=2.03ms (15 windows, calc wid=2145) |
| 3 | A:AX | desktop_ax_tree full vs skeleton x5 (Calculator) | PASS | 8.56ms | full=152.72ms/18799B -> skeleton p50=8.56ms/3017B (-84%) |
| 4 | A:AX | desktop_ax_tree rootRef subtree drill-down | PASS | 16.88ms | 16.88ms (isSubView=true, nodes=52) |
| 5 | A:AX | desktop_ax_tree skeleton (Finder) | PASS | 45.02ms | 45.02ms (2 containers, 1477B) |
| 6 | A:AX | desktop_ax_batch 5-key + observe (background) | PASS | 80.07ms | p50=80.07ms (front_same=true) |
| 7 | B:Capture/OCR | desktop_screenshot cold SCK inline JPEG | PASS | 308.81ms | 308.81ms (backend=sck, 46576B) |
| 8 | B:Capture/OCR | desktop_screenshot warm SCK inline JPEG (x10) | PASS | 59.12ms | p50=59.12ms, p95=78.71ms (sck=10/10, 46572B, front_same=true) |
| 9 | B:Capture/OCR | desktop_ocr CJK+EN+JP offline Retina (x3 warm) | PASS | 69.54ms | p50=69.54ms (backend=worker_rev2_pinned, conf=1) |
| 10 | B:Capture/OCR | desktop_ocr relative region crop projection | PASS | 42.17ms | 42.17ms (centerX=354, text="Allow9527テスト") |
| 11 | B:Capture/OCR | sck_helper up-front null/overflow/resample reject | PASS | 0.23ms | p50=0.23ms (4/4 rejected, file_written=false) |
| 12 | C:Security | strict CFBoolean rejection (no 1 -> true bridge) | PASS | 0.31ms | p50=0.31ms (6/6 rejected) |
| 13 | C:Security | write policy guardrails (POLICY_BLOCKED & APPROVAL_REQUIRED) | PASS | 68.82ms | 68.82ms (POLICY_BLOCKED + APPROVAL_REQUIRED enforced) |
| 14 | C:Security | fail-closed stale/cross-window ref rejection | PASS | 1.61ms | 1.61ms (bare ref + stale ref rejected fail-closed) |
| 15 | C:Security | notifications/cancelled process-group grandchild reap | PASS | 259.16ms | 259.16ms (CANCELLED, grandchild pid 7607 reaped) |
| 16 | C:Security | indirect prompt-injection scanner + nonce immunity | PASS | 10.59ms | JS=10.59ms (6 rules + nonce unique + Swift OCR scanner PASS) |
| 17 | D:Chrome | 2-profile isolation + RPC 401 + WS Origin 403 gate | PASS | 42.45ms | 42.45ms (RPC 401 + WS Origin 403 + 2 profiles ambiguous rejected) |
| 18 | D:Chrome | chrome_snapshot ancestor hidden-trap + bfcache STALE_REF | PASS | 9.2ms | 9.2ms (ancestor trap metadata-only + bfcache STALE_REF) |
| 19 | D:Chrome | cross-origin iframe allFrames hidden-trap & frame lock | PASS | 4.14ms | 4.14ms (2 frames, 2 hidden traps, cross-frame rejected TARGET_MISMATCH) |
| 20 | D:Chrome | cross-origin iframe chrome_batch (3 steps + verify) | PASS | 2.85ms | 2.85ms (3 steps verified in cross-origin frameId=7) |

## Side-by-Side `cua-driver` Comparison (cua-driver 0.73.1)
- `list_windows` p50: **74.76ms**
- `get_window_state(screenshot JPEG only)` p50: **82.89ms**
- `get_window_state(AX + JPEG)` p50: **84.1ms**
