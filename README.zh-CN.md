# NullG（`v1.0.3`）

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-wantai-dev-nullg-6bf18e95/badge.svg)](https://www.tensorblock.co/mcp/servers/github-wantai-dev-nullg-6bf18e95)

**面向 Google Antigravity 与标准 MCP Agent 的零抢鼠、fail-closed 后台 Computer Use 套件。**

[English](./README.md) · [隐私政策](./PRIVACY.md) · [安全策略](./SECURITY.md) · [CWS 提审指南](./docs/CWS_REVIEW_GUIDE.md) · [工具面 A/B 测算 JSON](./benchmarks/results/tool_surface.json) · [可复现隐私安全竞速协议](./benchmarks/e2e_race/README.md)

<p align="center">
  <img src="./docs/assets/nullg-zero-hijack-demo.gif" alt="NullG v1.0.0 零抢焦 Computer Use 演示" width="900" />
</p>

### 为什么选 NullG？

多数开源 Computer Use 方案一跑起来就会抢占鼠标焦点、只能开无登录态的空白无头浏览器，还会把上百个工具 Schema 塞爆上下文。**NullG** 主打 4 条硬核底线：

- **全程零抢焦（Zero-Hijack）**：你可以照常写代码/看网页，NullG 在后台通过原生 `AXUIElement` / `CGEventPostToPid` 操控 macOS 应用，并在 Chrome `isolated` 隔离窗口完成 Web 任务（9/9 检查点前台未变化）。
- **直连真实已登录 Chrome（零 9222 弹窗）**：经本机 `127.0.0.1` 鉴权 loopback + Native Messaging（`com.nullg.chrome_bridge`）操控已登录多账号 Profile，支持跨源 `iframe`、CSS 坐标网格截图、一步 `observe`、一步 Canvas `ocr_click`（热态 **258 ms**）、预挂载 `dialog.autoHandle`，以及第三方密码扩展注入 `chrome-extension://` iframe 时的诚实降级点击。
- **Apple Silicon 原生速度 + 省 85.7% Context**：零 npm 依赖，`arm64` Swift MCP + 自动回收 `ScreenCaptureKit` / Apple Vision OCR 进程 + **默认 Core 24 代理**（93 → 24 工具，36,018 B / 约 9,005 tokens，热态 p50 仅 1.42 ms）。
- **协议层 Fail-Closed 真安全**：1Password / Apple Passwords / 钥匙串默认 `POLICY_BLOCKED` 拦截；密码/OTP 输入框自动过滤；诊断敏感头/Cookie/Token 自动 `[REDACTED]`；Chrome Web Store 商店包彻底禁用 `eval` 与原始 `cdp` 并内置跨重启持久 `Pause` / `Stop & Detach All` 急停。

### 30 秒安装

```bash
git clone https://github.com/wantai-dev/nullg.git && cd nullg

# Apple Silicon macOS 推荐：Chrome Bridge + 原生 Swift 桌面 + Core 24 核心代理
npm run install-core-proxy

# 跨平台仅装 Chrome Bridge（macOS / Linux / Windows，跳过 Swift 编译）
npm run install-chrome-only
```

随后在 Chrome 打开 `chrome://extensions` 开启开发者模式，点击「加载已解压的扩展程序」选择 `./chrome-extension`（图标变绿显示 **ON** 即连通）。

### 真机 8 项同题实测（`NullG v1.0.0` vs 预发布基线 vs Codex CLI `0.177.1`）

在 Apple Silicon macOS 27.2（Build `26B123`）上使用可复现隐私安全本地夹具 `npm run race:server` 实测（纯默认 Core 24，零额外工具覆盖）：

| 维度 / 题目 | **NullG `v1.0.0`** | 预发布基线 | Codex CLI `0.177.1`（`gpt-6.2-sol`） |
| :--- | :--- | :--- | :--- |
| **总通过率（8 项）** | **8/8 PASS（100%）** + 原生 GIF | 8/8 PASS + GIF | 4/8 PASS · 1 PARTIAL · 3 桌面不可用 |
| **原生 macOS 桌面（T1/T2/1Password 拦截）** | **3/3 PASS**（T1 跨语言 `titles` 盲打 0 B 预拉树；`POLICY_BLOCKED` 26.9 ms） | 3/3 PASS（需先拉 10.9 KB 全树） | **0/3 UNAVAILABLE**（无原生桌面后端） |
| **Web MCP 调用次数（T3–T7）** | **17 调（-48.5%）** | 33 调 | 11 次 REPL（含 4 次排错） |
| **纯引擎执行耗时（全 8 项+GIF / 仅 Web 5 项）** | **11.36 s（-42.7%）** / **7.14 s** | 19.83 s / 11.51 s | — / 5.43 s 纯工具（含 LLM **151.51 s**） |
| **T6 无 AX 纯 Canvas 中文按钮（`导出报表`）** | **2 调 · 1,735 ms**（一步 `ocr_click` 906 ms；热态 258 ms） | 7 调 · 2,888 ms（修复前 7,096 ms） | 2 调 · 140 ms（无头 + 云端视觉） |
| **T7 诊断脱敏 + 原生 `prompt()`** | **PASS · 8 调 · 1,198 ms**（`autoHandle` 98 ms，**0 明文泄露**） | PASS · 13 调 · 2,450 ms | **PARTIAL**（敏感头/Cookie/Token 明文暴露） |
| **真实登录态 Chrome + 零抢焦** | **是**（9/9 检查点前台未变） | 是（9/9 未变） | 仅空白无头浏览器 |

---

## 能力总览

零 npm 依赖、极速、**后台不抢鼠标**的本地 Computer Use 套件：提供**跨平台（macOS / Linux / Windows）多 Profile 真实 Chrome 控制**与 **Apple Silicon macOS 原生桌面自动化**；`cua-driver` 默认关闭、按需挂载。

- **Tier 1 · Chrome Bridge（16 个工具，支持 macOS / Linux / Windows）**：经本机 `127.0.0.1` 鉴权 loopback 控制已登录真实 Chrome 多账号 Profile（MV3 原生 ES 模块，**免 9222 弹窗**）。支持跨源 `iframe`、`ISOLATED` 世界 `Map` 引用、`chrome_snapshot({ since, includeScreenshot, grid, zoom })`（增量 diff + CSS 坐标网格/局部放大内嵌截图）、`chrome_open_tab`/`chrome_interact`/`chrome_batch` 一步 `observe` 回显、`chrome_open_tab(isolated/incognito)` 隔离窗口、焦点仿真极速 `click_point`（后台约 243–339ms，自动换算 DPR + 64×64 `verifyVisualChange`）、一步 `chrome_interact(action:"ocr_click")`（支持按元素裁剪区域加速 OCR）、受控声明式 `chrome_batch`（`extract` 敏感框拒读 + 严格 `{{var}}` 插值 + `if_text` + 上限 20 轮 `loop_until`）、`chrome_upload_files`（支持 `NULLG_UPLOAD_STRICT_SESSION=1` 校验拷贝防 TOCTOU）、`chrome_dialog(watch, autoHandle)` 预装弹零阻塞弹窗、`chrome_diagnostics`（默认不回传头、清 fragment、严格头白名单脱敏），以及 **Chrome Web Store 合规商店包（`npm run build:cws` → `dist/nullg-chrome-bridge-cws.zip`）**（零内置密钥 `com.nullg.chrome_bridge` Native Messaging 握手、跨 SW 重启持久 Pause / `Stop & Detach All` 急停、全面禁用 `eval` 与原始 `cdp`）。
- **Tier 2/3 · macOS 原生 Computer Use（14 个工具，Apple Silicon macOS）**：原生 `arm64` Swift MCP，含自动回收 `sck_helper` 与 `ocr_worker`（macOS 27.2 Build `26B123` 固定 Rev 2，超 1,600 px 大图自动缩略降采样加速）、批量 AX IPC 与 `compact`/`since` diff + **`titles` 多别名过滤**、后台 `CGEventPostToPid` 键鼠（含 `verifyVisualChange` 与 `backgroundIgnoredSuspected`）、`desktop_ax_batch`（跨语言 `titles` 别名数组、`titleRegex`、`ocr_click` 点击前活体窗口校验、`extract` 禁读 `AXSecureTextField`、有界 `loop_until`）、零依赖原生 `ImageIO` GIF 轨迹回放（`desktop_screenshot(exportGifFrames)`）及五档 `policy.json` 权限护栏。
- **核心代理（93 → 24 工具）**：短键 `mcpServers.core` 保证全部工具限定名 `<= 53` 字符（低于 Antigravity 64 字符上限），默认暴露 12 Chrome（含 `chrome_navigate` / `chrome_close_tab` 全生命周期 + 视觉网格快照 + `ocr_click`）+ 12 原生 macOS（`cua-driver` 按需用 `NULLG_PROXY_INCLUDE_CUA=1` 开启）。内部插件 ID（`agy-*`）与旧版 `AGY_*` 环境变量保持完整向后兼容。

---

## 架构图

```mermaid
flowchart TD
    Host["MCP 宿主（Google Antigravity）"]
    Proxy["核心代理：mcp_proxy.mjs（24/93 原生 Schema + 取消透传）"]

    Host -->|"默认 Core 24"| Proxy
    Host -.->|"或直连服务"| T1
    Host -.->|"macOS 原生"| T2A
    Proxy --> T1
    Proxy --> T2A
    Proxy -.->|"按需：NULLG_PROXY_INCLUDE_CUA=1"| T2C

    subgraph Web["Tier 1：已登录真实 Chrome（macOS / Linux / Windows，零 9222 弹窗）"]
        T1["NullG Chrome Bridge MCP（16 工具 + content_security.mjs）"]
        Hub["本机 Hub 127.0.0.1:18923（256 位密钥 + com.nullg.chrome_bridge）"]
        Ext["NullG MV3 扩展（弹窗急停、隔离窗口、click_point、受控 batch）"]
        T1 --> Hub --> Ext
    end

    subgraph Background["Tier 2：可选后台像素驱动"]
        T2C["cua-driver MCP（按需启用）"]
    end

    subgraph Native["Tier 2/3：原生 Apple Silicon Swift MCP（macOS）"]
        T2A["NullG macOS Computer Use MCP（14 工具、五档策略、ImageIO GIF、contentSecurity）"]
        SCK["sck_helper Worker（ScreenCaptureKit）"]
        OCR["ocr_worker（Apple Vision Rev 2/3 + 熔断）"]
        AX["AXUIElement 引擎（批量 IPC、ocr_click、extract、loop_until）"]
        T2A --> SCK
        T2A --> OCR
        T2A --> AX
    end
```

---

## 历史冻结实测基准（`v1.8.0` 基线，`c9158d3`）

测试基线：冻结干净签名提交 **`c9158d3`**（更名 `NullG` 前实测，`gitDirty: false`，二进制 `mcp=553c31b2e260`、`sck=67f140f0f554`、`ocr=337afbda56d6`、`ocr_worker=9c7a5001a3fc`；当前 `v1.0.0` Core 24 工具面见 [tool_surface.json](./benchmarks/results/tool_surface.json)），**macOS 27.2（Build 26B123），Apple Silicon（`arm64`），8 核 / 16 GB**，**全程 `Frontmost App Unchanged: true`**，`ANECompilerService` 零 CPU 增量（前后均为 `1:59.53`，`OCR rev pin = 2`）。

### 1. 核心速度与同机 `cua-driver` 对比

| 测试项 | `NullG 1.8.0`（冻结 `c9158d3`） | `v1.6.0` 基线 | `cua-driver 0.73.1`（同次实测） | 备注 |
| :--- | ---: | ---: | ---: | :--- |
| `desktop_list_windows`（×5 p50） | **2.03ms** | 1.84ms | 74.76ms | **快 36.8×**（支持 `includeOffscreen:true`） |
| 窗口内嵌 JPEG 截图（热态 ×10 p50 / p95） | **59.12ms** / 78.71ms | 54.32ms / 66.73ms | 82.89ms（仅图）/ 84.1ms（AX+图） | `sck=10/10`，`front_same = true`（**快 1.40×**） |
| 计算器 AX `skeleton` / `rootRef` 钻取 | **8.56ms** / **16.88ms** | 6.69ms / 26.89ms | — | `rootRef` **快 1.59×**；`compact` 18,778 B → **4,623 B（-75.4%）**；`since:"latest"` **1,269 B（-93.2%）** |
| `desktop_ax_batch`（5 键 + `observe`，后台） | **80.07ms** p50 | 74.71ms | — | `front_same = true`，9 动作 + `ifExists`/`retry` |
| 离线 Retina OCR（热态 ×3 p50，`worker_rev2_pinned`） | **69.54ms**（`conf=1`） | 226.06ms | 无内置 OCR | 常驻自动回收 `ocr_worker`，**快 3.25×（-69.2%）** |
| 离线 OCR 相对 `region` 裁剪 | **42.17ms** | 209.72ms | — | **快 4.97×（-79.9%）**（`Allow9527テスト`） |
| 跨源 `iframe` `allFrames` / 3 步 `chrome_batch` | **4.14ms** / **2.85ms** | 5.16ms / 2.48ms | — | 帧锁 + 隐藏陷阱扫描 |
| 可复现 20 项基准总成绩 | **20/20 通过（100%）** | 20/20 | — | **全程 `Frontmost App Unchanged: true`**，详见 [latest.md](./benchmarks/results/latest.md) |

### 2. 工具面瘦身 A/B 测算（`npm run bench:surface`，提交 `c9158d3`，二进制 `553c31b2e260`）

| 配置档 | 工具总数 | 原始 JSON Schema 字节 | 估算 Token（`bytes/4`） | 冷启 / 热态 p50 |
| :--- | ---: | ---: | ---: | ---: |
| **全量栈**（`chrome-bridge` 16 + `computer-use` 14 + `cua-driver` 63） | 93 | 239,822 B | ~59,957 | — / 2.13ms（直连） |
| **`v1.6.0` 核心代理**（含 `cua-driver` 3 工具） | 18 | 42,610 B | ~10,653 | 129.1ms / 2.17ms |
| **`v1.8.0` 核心代理**（10 Chrome + 12 macOS，`cua` 按需开启） | **22**（**-76.3%**） | **23,564 B**（**-90.2%**） | **~5,891** | **94.8ms** / **2.01ms**（`-0.12ms`） |
| **`v1.0.0` 核心代理**（默认 12 Chrome + 12 macOS，`cua` 按需开启） | **24**（**-74.2%**） | **36,018 B**（**-85.7%**） | **~9,005** | **83.3ms** / **1.42ms**（`+0.51ms`） |

---

## 与生态项目及第一方工具的客观对比

标注说明：**`[实测]`** 为本机实测事实；**`[公开资料]`** 为 2026 官方文档与媒体报道（无跨厂商同条件 ms 跑分）。

| 维度 | `NullG`（`v1.0.0`，按需 `cua-driver`） | Claude Computer Use（Code CLI / Desktop） | OpenAI Codex macOS App |
| :--- | :--- | :--- | :--- |
| **定位与可移植性** | `[实测]` 开源 macOS `arm64` MCP 插件，支持 Antigravity / Claude Code 等 | `[公开资料]` 闭源第一方原生集成 | `[公开资料]` 闭源第一方 macOS 应用与工作台 |
| **后台与焦点隔离** | `[实测]` 单路后台 AX + SkyLight（`front_same = true`）；Canvas 兜底占前台 | `[公开资料]` CLI 桌面层为独占接管（`Esc` 中止） | `[公开资料]` 多 App 并行后台虚拟光标 |
| **锁屏继续运行** | `[实测]` 锁屏主动拒动（不做自动解锁） | `[公开资料]` 依赖活跃桌面会话 | `[公开资料]` 支持 Locked-Mac 锁屏运行 |
| **多账号 Chrome** | `[实测]` 多 Profile 隔离、跨源 `iframe`、`ISOLATED` Map、零 9222 弹窗 | `[公开资料]` `Claude in Chrome` 绑定官方宿主 | `[公开资料]` 官方 Chrome 扩展 + 企业策略 |
| **离线中文 OCR** | `[实测]` Apple Vision 约 210–226ms（Build `26B123` 固定 Rev 2，完整 `ja-JP` 需 Rev 3） | `[公开资料]` 依赖云端多模态视觉 | `[公开资料]` 依赖云端多模态视觉 |
| **视觉 Grounding** | 通用模型调 MCP（纯图标/Canvas 弱于联合训练模型） | `[公开资料]` 模型与工具端到端联合训练 | `[公开资料]` 模型与多步 GUI 恢复联合训练 |
| **安全审批与防注入** | `[实测]` `policy.json`、强 ref、CSPRNG `contentSecurity` nonce + 启发式扫描（无原生弹窗） | `[公开资料]` 逐 App 授权弹窗、`Esc` 中止、内置提示注入检查 | `[公开资料]` 企业站点/App 策略、沙箱 profile、diff 协作台 |

---

## 安全模型与已知边界

- **不可信数据边界（`contentSecurity`，`framing: "metadata_only"`）**：外部文本读取统一携带 `trust: "untrusted_external"`、`framing: "metadata_only"`（为保持向后兼容，JSON 字符串字段本身不做标签包裹）、`sourceKind`、`sourceOrigin`、单次 CSPRNG `boundaryNonce` / `boundaryTag`（`UNTRUSTED_DATA_<12位hex>`）、`riskLevel`（`"none" | "suspect"`）、中英文提示注入启发式规则（仅输出 `{ rule, matchLength }`，不重复回显原始注入文本）、零宽/BiDi 隐形字符剥离与计数，以及支持祖先链的 Chrome 隐藏 CSS 文本陷阱扫描（仅输出 `{ tag, reason, charLength }`，绝不回显 `display:none` 原始文本）；可能含页面异常文本的 Chrome 错误响应末尾附带 `[contentSecurity trust=untrusted_external ...]`（保留原有错误码前缀）。
  - **明确局限**：启发式扫描属于**纵深防御辅助信号**，无法拦住所有新型对抗措辞；不可替代写策略拦截与用户显式确认。
- **写策略护栏（`~/.config/nullg-computer-use/policy.json`，兼容旧路径 `~/.config/agy-computer-use/policy.json`）**：支持 `allowBundleIds`、`blockedBundleIds`（`POLICY_BLOCKED`）、`confirmBundleIds`、`confirmKeywords`（`APPROVAL_REQUIRED`），覆盖 AX 操作、`desktop_ax_batch`、`desktop_mouse`（含拖拽终点 AX+CG 命中窗）与 `desktop_keyboard`。仅接受严格 JSON 布尔 `confirmSensitive: true`。
- **强绑定 Ref 与严格布尔**：裸 `e1`、过期、跨标签、跨窗口、跨帧 ref 一律 fail-closed 拒绝；Swift 全部 MCP 布尔参数统一走 `CFBooleanGetTypeID()`。
- **进程组与批次协同取消**：原生子进程均独立成组（`POSIX_SPAWN_SETPGROUP`），超时、收到 `notifications/cancelled`、`stdin` EOF 或两阶段 `SIGTERM`/`SIGINT`（`SIGTERM` 350ms → 持锁 `SIGKILL` 清扫 450ms → `sckWorker.shutdown()`）均彻底回收孙进程；`chrome_batch` 取消时立即中止 MCP 侧 HTTP 请求，经 Hub 按在途 `activeBatchTargets`（精确绑定 `browserId`、`tabId` 与锁定 `frameId`）直达对应帧 `ISOLATED` 世界（`window.__agyCancelledBatches`，带活跃批次保护、并发重复 `batchId` 拒收与 Hub 同源 `expiresAtEpochMs` 130 秒 TTL 严格大于 120 秒批次截止上限），同时要求握手 `cancel_batch_ack` 能力与注入 `{ ok: true, acked: true }` 回执（未刷新的旧扩展诚实回报 `delivered: false`），并显式输出 `batchCancelDelivered=true|false`（未送达的外部原因附 `contentSecurity` 标记）；`scripts/install.mjs` 核验 Hub `/health` 版本与能力（`cancel_batch`、`reload_extension`、`snapshot_diff`），发信号前校验 UID + 绝对可执行 `node` realpath + 精确 `hub.mjs` 后缀，`EPERM` 时拒盲启新实例，经拒绝符号链接的同目录原子替换（`writeManagedFileAtomic`）写入与 Core 18 白名单一致的技能文件，校验失败输出 `ok: false` 并退出非 0。
- **加固扩展自重载（`reload_extension`）与多 Profile 身份隔离**：强制要求有效 `{ ok: true, reloading: true }` ACK（`ackState`: `'pending' | 'accepted' | 'unknown'`；ACK 前断连返 `ok: false, status: "unknown"` 及类型化 `ExtensionCallError`），存在在途命令/活跃 `batch` 时拒收（`status: "busy"`），并发重载拒收（`status: "conflict"`），断连期间由单调时钟有界 `reloadingBrowsers` 锁（上限 10s，独立于 `waitMs`）保护防错路由。`1.5.14+` 扩展采用按 nonce 分键的两阶段 `chrome.storage.local` 持久化（`agyPendingReload:<nonce>` `scheduled → executing`，单次写入 1s 单调上限）、带时间戳的取消墓碑（`agyCancelledReloadNonces` + `agyCancelledReloadMeta`，保留最新 32 条；启动以未截断并集过滤、旧无时间戳列表无损迁移、独立兜底键仅在快照覆盖或 pending 确认删除后清理）、启动存储/身份读取 1s 超时（防存储挂起卡死 WebSocket 重连），以及在 `chrome.runtime.reload()` 正常返回后发送的 `reload_invoking` 确认（`reloadVerified: true` 严格要求新 `workerInstanceId` + 匹配持久化 nonce + `reload_invoking`；`--no-wait` 诚实回报 `status: "accepted", reloadVerified: false`）。多 Profile 路由方面，Hub 在发送 `welcome` 前以原子写（`tmp+rename`、`0600`）将原始 `browserId` 持久化至 `known_browsers.json`（写盘失败保留进程内拦截并以 `1011` 关闭重试），拒绝 `prof-*`/`chrome-*` 保留别名前缀（`INVALID_ALIAS`）与忽略大小写的别名/`browserId` 冲突（`DUPLICATE_ALIAS`），在扩展 `getOrCreateBrowserId` 与 Hub 全链路原样保留含前导/尾随空白的旧 `browserId` 避免折叠别名或顶掉连接，当在线/重载连接、`profiles.json`、`known_browsers.json` 或进程内 `seenBrowserIds` 中存在任何仅差首尾空白的兄弟 ID 时，对已裁剪键统一拒绝别名路由（返 `Ambiguous`，即使该别名与在线 `profileEmail` 重合）并拒绝 `name_profile` 写入新的非空别名（返 `AMBIGUOUS_BROWSER_ID`，仍允许 `alias: ""` 清空——含旧裁剪别名与在线 `profileEmail` 重合时的精确/唯一模糊清空，并严格校验 `alias` 字符串类型；*已知边界：若账本由未发布的本地拒绝提交 `219e428` 写出并已丢弃原始空白，在该兄弟 ID 以原始 ID 重连或人工复核前，其磁盘字节与正常单档案账本不可区分，仓内有意保留纯 `profiles.json` 向后兼容以免破坏既有别名*），并通过无原型自有属性查表读取 `profiles.json`（`constructor`/`__proto__` 返 `alias: null`），在精确/模糊及在线/离线场景下统一 fail-closed 返回 `Ambiguous`/`disconnected`。`scripts/reload_extension.mjs` 启用 `redirect: 'error'`、发包前校验 token 语法、统一脱敏全部 stdout/stderr、保留非 JSON HTTP 状态码，并在畸形/部分失败/矛盾响应时退出 1。

---

## 模块目录结构（`v1.0.3`）

- `packages/chrome-bridge/`：`hub.mjs`、`mcp_server.mjs`、`ocr_client.mjs`（常驻 Apple Vision `ocr_worker` 客户端）、`native_host.mjs`（32-bit LE Native Messaging）、`narrow_tools.mjs`（上传校验/隔离拷贝与脱敏）、`reload_manager.mjs`、`profile_router.mjs`、`snapshot_registry.mjs`、`snapshot_diff.mjs`、`content_security.mjs`、`config.mjs`、`ws_server.mjs`。
- `packages/computer-use/Sources/`：原生 Swift MCP（`main.swift` + `mcp/*.swift` + `ocr_worker.swift` + `sck_helper.swift` + `ocr_helper.swift`）。
- `packages/core-proxy/`：`mcp_proxy.mjs`（24 工具零依赖核心代理）。
- `chrome-extension/`（MV3 原生 ES 模块，零构建步骤）：`background.js`、`dom_injected.js`、`diagnostics_helpers.js`、`reload_storage.js`、`snapshot_frames.js`、`popup.html`、`popup.js`、`offscreen.html`、`offscreen.js`、`icons/`。
- `scripts/`：`install.mjs`（macOS 全量或 `--chrome-only` 跨平台）、`register_native_host.mjs`（macOS/Linux/Windows 注册表 + `--verify`/`--uninstall`）、`build_cws_package.mjs`、`export_oss_snapshot.mjs`、`reload_extension.mjs`。
- `tests/`：`verify_all.mjs` + `tests/suites/` 下 11 个测试套件（含 `v180_parity.mjs` 与 `v101_hardening.mjs`）。

---

## 快速开始

```bash
# 跨平台仅装 Chrome Bridge（macOS / Linux / Windows，跳过 Swift 编译）
npm run install-chrome-only

# Apple Silicon macOS 全量安装（Chrome Bridge + 原生 Swift Computer Use）
npm run install-plugins

# 推荐（macOS）：安装 24 工具核心代理插件（12 Chrome + 12 macOS）
npm run install-core-proxy

# 构建 Chrome Web Store 合规商店包（零内置密钥、禁 eval 与原始 cdp、nativeMessaging + 弹窗急停）
npm run build:cws

# 为扩展 ID 注册并验通本地 Native Messaging Host（含 Windows 注册表）
npm run register-native-host -- --extension-id <32位扩展ID> --verify

# 导出无历史、全文件泄露扫描的开源快照到 dist/oss-snapshot
npm run export:oss

# 对已核实的 Profile 自重载已加载 Chrome 扩展（v1.5.8+），无需打开 chrome://extensions
# 本机单次实测：v1.5.8 518ms、v1.5.9 629ms/174ms、v1.5.14 958ms/311ms/267ms、v1.5.15 1,285ms/346ms/253ms、v1.5.18 287ms/172ms、v1.5.19 332ms/168ms、1.5.19 -> 1.5.20 426ms、1.5.20 -> 1.5.20 174ms
# 跨协议升级（pre-1.5.14 -> 1.5.14+）：先传 --no-wait 拿 accepted 回执，再调 chrome_list_browsers 回读确认 extensionVersion 与 capabilities
# 严格只读 secret.json、禁用重定向（redirect:error）、发包前校验 token 格式并脱敏全部输出
npm run reload-extension -- --browser <alias>  # 仅在明确要全量重载时传 --all；可选 [--wait-ms 0..15000 | --no-wait] [--delay-ms 20..1000]

# 验证与跑分
npm test                 # 5/5 语法、安全门禁、RFC 6455、iframe、Swift MCP、防注入与代理测试
npm run bench            # 20 项可复现基准 -> benchmarks/results/latest.{json,md}
npm run bench:compare    # 同上 + 同机 cua-driver 对比
npm run bench:surface    # 工具面 A/B 实测 -> benchmarks/results/tool_surface.json
```

### 常用环境变量

所有变量均优先读取 `NULLG_*`，同时保留旧版 `AGY_*` 向后兼容。

| 变量（兼容旧名） | 可选值 | 说明 |
| :--- | :--- | :--- |
| `NULLG_OCR_REVISION`（`AGY_OCR_REVISION`） | `2`、`3`、`auto` | 固定 Apple Vision OCR 版本。在 **macOS 27.2 Build `26B123`** 上自动固定为 `2`（规避系统 Rev 3 触发 `ANECompilerService.xpc` 连续满核 25–75 秒）；升级 macOS 后重跑 `install-plugins` 自动解除，也可传 `NULLG_OCR_REVISION=auto` 手动解除或单次调用传 `forceRev3: true`。非法值一律 fail-closed（`INVALID_ENV`）。 |
| `NULLG_OCR_REV3_COOLDOWN_SEC`（`AGY_OCR_REV3_COOLDOWN_SEC`） | 整数（默认 `600`） | Rev 3 双超时后的熔断冷却秒数。 |
| `NULLG_DISABLE_SCK`（`AGY_DISABLE_SCK`） | `1` | 强制改用 `/usr/sbin/screencapture`。 |
| `NULLG_STORE_MODE`（`AGY_STORE_MODE`） | `1` | 在 Chrome Bridge MCP 侧隐藏并拒绝 `chrome_eval` 与 `chrome_cdp_command`（CWS 严格模式）。 |
| `NULLG_UPLOAD_STRICT_SESSION`（`AGY_UPLOAD_STRICT_SESSION`） | `1` | 仅允许 `NULLG_UPLOAD_SESSION_DIRS` 并启用 `O_NOFOLLOW` 身份校验临时拷贝防 TOCTOU。 |
| `NULLG_PROXY_INCLUDE_CUA`（`AGY_PROXY_INCLUDE_CUA`） | `1` | 在核心代理中按需挂载 3 个 `cua-driver` 工具（默认关闭）。 |
| `NULLG_PROXY_EXTRA_TOOLS`（`AGY_PROXY_EXTRA_TOOLS`） | 逗号分隔 `server:tool` 或 `tool` | 在核心代理中额外放行指定上游工具（如 `agy-computer-use:desktop_clipboard,agy-chrome-bridge:chrome_cdp_command`）。 |
| `NULLG_PROXY_DISABLE_CUA`（`AGY_PROXY_DISABLE_CUA`） | `1` | 在核心代理中彻底禁用 `cua-driver`。 |
