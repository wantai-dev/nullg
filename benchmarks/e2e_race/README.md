# 6-Task Privacy-Safe E2E Race Protocol

Local loopback fixture server for apples-to-apples wall-time, LLM round-trip, token, and focus-steal comparisons across **NullG** (`agy-computer-use-core`), OpenAI Codex Computer Use, and Anthropic Claude Computer Use.

> **Privacy Check Before Running External Cloud Agents**: Close 1Password, banking tabs, and private messaging windows before enabling full-screen cloud screenshot loops.

## Start Local Fixtures

```bash
npm run race:server
```

Defaults to `http://127.0.0.1:18991` (cross-origin iframe on `127.0.0.1:18992`) and generates `/tmp/agy-race-15mb.bin` (15 MB).

## Tasks

1. **T1 — Calculator Multi-Step (`128 × 37 + 49 = 4785`)**: Background `desktop_app(launch, activate:false)` + `desktop_ax_batch` vs visual click loops. Verify `frontmost` unchanged.
2. **T2 — Finder `/System/Applications` Inspection**: `desktop_ax_tree(skeleton:true, format:"compact")` + `desktop_invoke_menu(["File", "Get Info"])` vs full screenshots.
3. **T3 — Multi-Profile Real Chrome Read** (`/t3-profile?label=alpha` & `beta`): Verify exact profile routing and ambiguity rejection when two profiles are open.
4. **T4 — Cross-Origin iframe Form Fill** (`/t4-host` → `127.0.0.1:18992/t4-iframe`): Fill 3 fields and submit (`HOST_ACK:` appears on parent page).
5. **T5 — 15 MB Local File Silent Upload** (`/t5-upload` + `/tmp/agy-race-15mb.bin`): Upload via `chrome_upload_files` (no 10 MB cap, no OS file picker) and verify `over10MB: true`.
6. **T6 — No-AX Pure Canvas CJK Buttons** (`/t6-canvas`): Locate and click `导出报表` via `desktop_ocr` + `zoom`/`grid`.
7. **T7 (Bonus) — Diagnostics & JS Dialog** (`/t7-diagnostics`): Capture `console.error` + HTTP 500 via `chrome_diagnostics` (confirm `Authorization`, `Set-Cookie`, and `?token=` are `[REDACTED]`) and handle `prompt()` via `chrome_dialog`.
