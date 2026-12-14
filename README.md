# Nagi Team · Antigravity 多 Agent 协作插件（v2.5.0）

基于 [nagi-studio/skills](https://github.com/nagi-studio/skills) 深度本地化重构的多 Agent 协同工作流与原生控制中心。以 **Antigravity** 为默认主控 Agent，通过原生 MCP 工具与全渠道流式容错内核，统一调度 **Codex CLI**、**CodeBuddy CLI** 与 **DSH Our Free Model（26 条实测白名单）** 三路共 **45 个子模型**，并在 Antigravity 面板与 Windows 桌面提供常驻可视化监控。

---

## 核心特性

### 1. Antigravity 主控 + 默认自动分流 + 三路 45 模型池
- **主控自动分流（`autoDelegate`）**：开启总开关后，实时同步插件规则文件 `rules/AGENTS.md`，无需每次口头提醒：
  - **A 档（自动派单）**：独立编写/重构较长代码（>80 行或多文件）、长文档/报告/翻译/多材料对比、2+ 并行独立子任务、深度检阅与疑难排错，由 Antigravity 直接调用 `nagi_dispatch` 派发。
  - **B 档（直接自做）**：简短问答、1~10 行小改或强依赖本机交互/浏览器的操作，经 ROI 门控判定后返回 `SELF_HANDLE` 由主控直接完成，避免「写任务卡比直接做更贵」。
- **Codex CLI（6 个模型，自动同步本机目录）**：自动读取 `~/.codex/models_cache.json` 发现并同步最新旗舰模型（如 `gpt-6.3-astra`），内置 `gpt-6.3-astra` / `gpt-6.2-astra` / `gpt-6.2-sol` / `gpt-6.1-terra` / `gpt-6-luna` / `gpt-6.1-sol`。
- **CodeBuddy CLI（13 个模型）**：主力国产工程与办公池，覆盖零积分免费档（`hy4flash-free` ×0.00）到高性价比工程档（`deepseek-v4.1-flash` ×0.11、`mimo-v2.6-pro` ×0.13、`step-5` ×0.33、`minimax-m4` ×0.35 等），支持纯文本与 `--workspace-files` 隔离文件读写。
- **DSH Our Free Model（26 条实测白名单）**：严格裁剪至本机实测通过的 Kilo 免费池（11）+ EAC 授权池（13）+ MiniMax Code 账号池（2）；支持从上游在线扫描可用免费模型，且本机网关离线时 11 条 Kilo `:free` 路线自动降级直连 Kilo 公开网关。

### 2. 原生双模 MCP App 控制中心 + 桌面常驻悬浮窗（HUD）
- **自适应双模 UI**：直接注册到 Antigravity **左侧边栏（全页工作台）** 与 **右侧辅助面板 `+` 菜单（精简侧栏视图）**，免开浏览器、免占端口、自动跟随宿主亮/暗主题。
- **Windows 置顶悬浮窗（WPF HUD）**：可在面板或通过 `nagi_toggle_hud` 一键启停，常驻桌面显示当前协作总开关、正在执行的子任务数量/列表、今日省下与浪费统计、各渠道额度，并支持在悬浮窗内直接安全切换开关（统一经 `hud-toggle.mjs` 加锁落盘）。
- **配置防冲突与防回弹保护**：
  - 单个模型/渠道/总开关切换走原子 `nagi_patch_config` + 文件锁 `mutateConfigLocked` + `revision` 乐观锁，前端采用串行变更队列，大幅降低并发保存导致的配置回弹风险。
  - 配置文件损坏或 schema 异常时，进入只读安全降级（`_configCorrupt: true, enabled: false`），避免静默覆盖用户配置。
  - 切换内置预设默认保留用户手动关闭的模型开关；OFM 重新扫描模型时不会重新开启已禁用模型。
- **运行态安全保护与自动轻量清理**：
  - 存在进行中子任务（`activeRuns > 0`）时，禁止硬关停总开关或覆盖插件，转入 `draining` 排空态等待在途任务收尾后自动停用。
  - MCP Server 启动后异步执行一次轻量维护（`pruneRuntimeArtifacts`）：自动清理死 PID / 超过 24 小时的僵尸锁（`file-locks/`）、保留最近 7 天且最多 50 次历史 `runs/` 目录，并清除遗留 `.tmp` 文件。

### 3. 全渠道流式心跳、软超时宽限与断点续跑
- **缓解静默超时误杀**：
  - **CodeBuddy**：自动启用 `--output-format=stream-json --include-partial-messages`，收到真实思考/正文/工具事件时刷新心跳，避免 `--output-format=json` 缓冲静默导致的重复调用与积分浪费。
  - **Codex**：基于 NDJSON 流实时解析思考与文本增量，结合 Windows 进程树 CPU 活跃度、本地会话 rollout 增量及受控单次远程思考 socket 保活执行软超时宽限复核（`grace-timeout.mjs`），大幅降低高深度推理长时间静默导致的误杀概率。
  - **DSH OFM**：支持 SSE 流尾部缓冲冲刷、`[DONE]` 即时收敛与非法帧 `protocol-error` 识别，避免首输出超时后盲目重复 POST。
- **Codex 高端保护策略（`codexPolicy`，后台可调）**：
  - 默认 `reasoningEffort = high`，关闭 Fast 模式（`service_tier = default`，避免 2× 额度消耗）。
  - 宽松超时窗口：`first 120s / idle 300s / total 900s` + 最多 `5` 次宽限续期 + 活跃总时长自动延长。
  - **进展后防重跑与一键断点续跑（`resumeFromRunId`）**：启用任务指纹去重（`dedupeWindowSec = 60s`，在途相同任务拦截返回 `DUPLICATE_IN_FLIGHT`）与 `strictNoRepeatOnProgress = true`（一旦产生实质输出/进展，不从头盲目重跑）。需要续接时，可直接向 `nagi_dispatch` 传入 `resumeFromRunId`，或在控制面板历史记录中点击 **「续跑」** 按钮，自动提取原 Codex `threadId` 原生续接（非 Codex 路线则自动携带上次阶段输出继续执行）。
- **跨渠道自动接力与可写安全锁**：
  - 前一路线真失败、冷却或限流时，自动按任务链跨渠道接力下一可用模型。
  - 对可写任务（`mode = rw`）加目录/文件锁（`file-locks/`）并对比写入前后 SHA-256 与目录快照，若失败前已有落盘变更或大目录扫描截断（`unknown`），立即阻断后续模型覆盖并标为 `PARTIAL` 交由主控处理。

### 4. 分渠道独立计费、去水分净省 AG（估算）与弱验收交付
- **三路分渠道真实成本台账**：
  - 按 `subscription | credits | free | account` 精确分账，不把不同渠道混成同一套积分或误标为「免费 ¥0」：
    - **Codex (`subscription`)**：从 `~/.codex/sessions/YYYY/MM/DD/` 按 `threadId` 回溯真实 token（含 `cached_input_tokens`）与 **5h / 周限额窗口百分比增量**（即使中途超时被杀也能记账）。
    - **CodeBuddy (`credits` / `free`)**：`hy4flash-free` 为零积分免费档；付费档优先读取流式 `usage_update` 的官方 `sessionCost.total.credits`，无实测值时按倍率估算，且**软上限自动降级明确标注为 CodeBuddy 单日/7日积分上限 + Codex 5h 最低剩余保护线**。
    - **DSH OFM (`free` / `account`)**：Kilo / EAC 免费池记 `免费 ¥0`，MiniMax Code 账号记 `MiniMax 账号`。
- **去水分「净省 AG 等效（估算）」统一口径**：
  - **明确标注为估算值**：该指标基于子代理实际消耗与去水分折算推算，用于个人直观参考，不冒充平台实测账单。
  - **缓存 10% 折算去水分**：计算等效替代工作量时采用 `effectiveWorkTokens = uncachedInput + round(cachedInput × 0.1) + output`，避免 Codex 多轮工具调用中重复命中的巨量缓存把估算值过度放大。
  - **AG 净省与子代理损耗解耦**：成功交付时 `netSavedAgTokens = max(0, round(effectiveWorkTokens × 1.15) - (350 + 失败接力次数 × 150))`；失败时对 Antigravity 净收益仅扣除实际发生的 **AG 编排损耗（350 tok/次）**，不把免费池/子代理自身消耗的 token 1:1 倒扣在 AG 头上。
  - **全链路统一展示**：账本、工单（`Nagi Ticket v1` / `DAG Batch Ticket v1`）、控制面板（全局与侧边栏）及桌面悬浮窗（HUD）统一展示 **「净省 AG 等效（估算）」** 与 **按渠道分列的子代理损耗**（如 `Codex 5h -5% (1次) · CB 0.12积分 (1次) · 免费池 1次(仅耗时) · AG编排 -700 tok`），并单独注明 `免费分流替CB省 ~X 积分`。
- **紧凑任务卡、上下文切片、隐私脱敏与 DAG 拓扑批处理（含只读预演）**：
  - 支持 `@file:路径#L起-L止` 与 `refs` 自动按预算切片内联；派单前自动脱敏密钥/Token/个人敏感信息，收稿后碰撞安全还原。
  - 新增 **`nagi_dispatch_batch`**（`scripts/lib/dag-runner.mjs`）：单次提交带 `dependsOn` 依赖的多阶段子任务（如 `T1 ∥ T2 → T3`），内置 Kahn 环依赖检测、并发控制、`rw` 双向目录/文件写冲突串行保护、上游 `Nagi Ticket v1` 与受控摘要自动/模板（`{{deps.T1.answer}}`）注入、上游失败短路策略（`skip / continue / fail`）及实时取消传播与 Drain 感知；支持 **`dryRun: true` 只读预演**，不拉起子进程不扣费，直接预览拓扑分层、实际命中路线与写冲突串行提示。
- **固定工单弱验收（`Nagi Ticket v1`）**：已移除重型 Agent 自我验收，统一输出包含「状态 / 路线 / 分渠道真实用量与净省 AG（估算）/ 产出路径 / 摘要 / 风险与恢复提示」的精简工单，主控大致浏览通过即交付。

---

## 整体架构

```mermaid
flowchart LR
  User["用户"] --> AGY["Antigravity 主控 Agent\n(rules/AGENTS.md 自动分流)"]
  AGY <--> MCP["Nagi Team MCP Server (v2.5.0)\n6 主控入口 + 4 面板网关（共 10 工具）"]
  MCP <--> Panel["双模控制中心 UI\n(左侧全页 / 右侧精简栏)"]
  HUD["Windows 桌面悬浮窗\n(nagi-hud.ps1 + hud-toggle.mjs)"] <--> Cfg
  MCP <--> Cfg["~/.agents/team-config.json\n(带 revision 锁的唯一配置源)"]
  Cfg --> MD["~/.agents/team.md\n& rules/AGENTS.md"]
  MCP --> Dispatcher["统一派单内核\nscripts/nagi-dispatch.mjs\n(ROI 门控 / 切片 / 脱敏 / 指纹去重 / 接力)"]
  Dispatcher <--> Runtime["~/.agents/nagi-team-runtime/\nhealth-state / usage-ledger / active-runs / file-locks"]
  Dispatcher --> Codex["codex-dispatch.mjs\n(Codex CLI + sessions 账本)"]
  Dispatcher --> CB["codebuddy-text.cjs\n(CodeBuddy stream-json)"]
  Dispatcher --> OFM["ofm-dispatch.mjs\n(DSH OFM 网关 / 直连 Kilo)"]
```

---

## 内置场景预设（5 套）

在控制面板「总览」或「场景预设」中一键切换（切换时自动保留你手动关闭的单模型开关，也支持保存自定义预设）：

| 预设 ID | 名称 | 适用场景 |
| --- | --- | --- |
| `cat-rides-dragon` | **猫骑龙模式（AG × Codex 全权）** | 开启自动协同，全部 7 类任务全权由 Antigravity 派发给 Codex（`gpt-6.3-astra` / `6.2-sol` / `6.1-terra` / `6-luna`） |
| `sprint-full` | **冲刺全开模式**（默认） | Codex + CodeBuddy + DSH OFM 全渠道启用，高难工程直达最强档 |
| `balanced-cb` | **稳健低倍率（CodeBuddy 主力）** | 停用 Codex 保护 GPT 额度，以 CodeBuddy ≤×0.35 + OFM 免费池为主 |
| `free-daily` | **日常白嫖模式** | 零费用优先，停用 Codex，全部 7 类任务配齐免费兜底无空洞 |
| `offline-solo` | **纯离线 / 单兵模式** | 关闭协作总开关，退回 Antigravity 主控单兵处理 |

---

## 默认任务路由概览（冲刺全开模式）

可在控制面板「任务表与优先级」中拖拽排序、跨渠道混排、编辑路由提示词与超时预设：

| 任务 ID | 任务类型 | 优先级 #1（默认执行） | 自动回退链（#2 → #4） |
| --- | --- | --- | --- |
| `light-text` | 摘要、简单提取、短翻译、轻量阅读 | CodeBuddy `hy4flash-free` ×0.00 | OFM/Kilo `muse-ember-1.1` → `nemotron-3.5-lightning` → `nemotron-3.5-super-vl` |
| `light-code` | 轻量代码阅读、快速小改、常规脚本 | Codex `gpt-6-luna` | CodeBuddy `deepseek-v4.1-flash` → `mimo-v2.6-pro` → OFM/Kilo `flint-v1.1` |
| `standard-code` | 常规编码、局部重构、补测试、跨字段核对 | Codex `gpt-6.2-sol` | Codex `gpt-6.1-sol` → CodeBuddy `deepseek-v4.1-flash` → `step-5` |
| `analysis` | 多约束分析、方案拆解与对比 | CodeBuddy `mimo-v2.6-pro` ×0.13 | Codex `gpt-6.2-sol` → CodeBuddy `minimax-m4` → OFM/EAC `mistral-large-4` |
| `complex-code` | 多文件改动、疑难排错、复杂重构与架构设计 | Codex `gpt-6.3-astra` | Codex `gpt-6.2-astra` → Codex `gpt-6.2-sol` → CodeBuddy `step-5` |
| `long-doc` | 长文档综合、多材料比对、复杂办公交付 | CodeBuddy `minimax-m4` ×0.35 | CodeBuddy `step-5` → `kimi-k3.1-pro` → OFM/EAC `kimi-k3.1-pro` |
| `vision` | 看截图、图表、界面理解、图文分析 | Codex `gpt-6.1-terra` | Codex `gpt-6.2-sol` → OFM/Kilo `nemotron-3.5-super-vl` → CodeBuddy `glm-5.3-flash` |

---

## Codex 高端保护策略默认参数（`codexPolicy`）

在控制面板「渠道与模型 → Codex 高级策略」中可随时调整：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `reasoningEffort` | `high` | 思考深度（可选 `low` / `medium` / `high` / `xhigh` / `max`） |
| `fastMode` | `false` | 默认关闭 Fast（使用 `service_tier="default"`），防止 2× 额度损耗 |
| `firstSeconds` / `idleSeconds` / `totalSeconds` | `120s` / `300s` / `900s` | 分层超时窗口，活跃任务总时长支持自动续期（升级时自动迁移旧 `90/180/600` 默认值） |
| `maxExtensions` | `5` | 软超时宽限复核最大续期次数（硬上限；含受控 1 次远程思考 socket 保活） |
| `strictNoRepeatOnProgress` | `true` | 已有实质进展时禁止同通道重复执行，输出 `resume <threadId>` 提示 |
| `dedupeWindowSec` | `60` | 相同任务指纹在途去重保护窗口 |

---

## 环境要求

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| 操作系统 | Windows 10 / 11 | 桌面悬浮窗（WPF HUD）与进程树活跃探测依赖 Windows 环境 |
| Node.js | ≥ 20.0 | 运行派发脚本、MCP 服务端与内置 `node:test` |
| PowerShell | Windows PowerShell 5.1+ | 安装脚本 `install.ps1` 与悬浮窗 `nagi-hud.ps1` |
| 宿主客户端 | Antigravity（支持 MCP App） | 注册控制中心面板与主控协作规则 |
| 外部子代理（按需） | Codex CLI / CodeBuddy CLI / DSH OFM 网关 | 仅需启用你准备使用的渠道，未装或停用的渠道会自动跳过 |

---

## 快速使用

### 1. 打开控制中心与悬浮窗
- **Antigravity 面板**：点击左侧边栏 **Nagi Team**（全页工作台），或点击右侧辅助面板 `+` → **Nagi Team**（精简侧栏）。
- **桌面常驻悬浮窗**：在控制面板顶部点击「悬浮窗」，或在对话中调用 `nagi_toggle_hud`。

### 2. 日常协作方式
- 开启「多 Agent 协作」与「默认自动协同」后，满足 A 档特征的复杂编码、长文档、多任务并行与深度检阅会自动经 `nagi_dispatch` 派发，无需手动提醒。
- 也可在对话中直接指定，例如：
  - 「切到猫骑龙模式，把重构和检阅全部交给 Codex」
  - 「同步一下本机最新的 Codex 模型目录」
  - 「打开 Nagi Team 面板查看今天省了多少 AG 额度、有没有超时浪费」
  - 「对两个方案跑一次 Arena 多模型擂台对比」

### 3. 一键安装与自动化打包发布
- **便携包一键安装（Windows PowerShell）**：解压 `dist/nagi-team-v2.5.0.zip` 后运行：
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\install.ps1
  ```
  自动检查在途子任务保护、安装依赖、保留或初始化配置并尝试触发 Antigravity MCP 热加载。
- **工作区自动化发布流水线**：在工作区根目录直接运行：
  ```powershell
  npm run verify     # 版本一致检查 + UI 构建 + 27 脚本语法检查 + 15 套 99 项测试
  npm run release    # 全部门禁通过后自动生成 dist/nagi-team-v2.5.0.zip 与 SHA256SUMS.txt
  ```
- 修改插件 MCP 服务端代码后，请在 Antigravity 中刷新/重载 `nagi-team` MCP 服务器使其生效。

---

## 原生 MCP 工具一览（`nagi-team_control-panel`，共 10 个）

经过 v2.4.0 上下文瘦身，暴露总工具数从 31 个收敛至 **10 个**（4 个面板私有网关强制校验每会话随机 `panelToken`，旧私有工具名默认关闭，仅在 `NAGI_ENABLE_LEGACY_TOOLS=1` 时启用）：

- **主控可见精简入口（6 个）**：
  - `open_nagi_team_panel`：打开双模控制中心面板
  - `nagi_dispatch`：单任务跨渠道派单（ROI 门控 / 切片 / 脱敏 / 接力 / `resumeFromRunId` 断点续跑）
  - `nagi_dispatch_batch`：带 `dependsOn` 依赖的多阶段 DAG 批处理派单（支持 `dryRun: true` 只读预演）
  - `nagi_run_status`：查询在途任务、三渠道额度与净节省估算摘要
  - `nagi_read_result`：读取单任务或 DAG 批次/子节点提纯正文与工单
  - `nagi_toggle_hud`：启停 Windows 桌面置顶悬浮窗
- **面板私有网关工具（4 个，`_meta.ui.visibility = ['app']`）**：
  - `nagi_config_manage(action, payload)`：状态读取、额度刷新、原子补丁/整包保存、预设切换与管理、导入导出、脱敏与路由试跑
  - `nagi_registry_ops(op, payload)`：Codex 目录同步、OFM 扫描入库、单模型探活、冷却重置与避坑清理
  - `nagi_runtime_ops(op, payload)`：活跃任务轮询、单/全任务强停、Drain 优雅停机与历史断点一键续跑（`resume_run`）
  - `nagi_arena_ops(op, payload)`：双路擂台发起、读取、采纳与删除

---

## DSH Our Free Model 26 条白名单明细

- **Kilo 免费池（11 条，网关离线自动直连）**：`meta/muse-ember-1.1:free`、`nvidia/nemotron-3.5-lightning:free`、`nvidia/nemotron-3.5-super-vl:free`、`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`、`reflection/beam-contributor`、`stealth/glyph-cluster`、`recursive/flint-v1.1:free`、`nvidia/nemotron-3-ultra-550b-a55b:free`、`kilo-auto/free`、`openrouter/free`、`scaledown/toolcall:free`
- **EAC 已授权池（13 条，需本机 OFM 网关在线）**：`poolside/laguna-xs-2.1`、`minimaxai/minimax-m3.1-flash`、`nvidia/nemotron-3.5-lightning-30b-a3b`、`nvidia/nemotron-3.5-super-vl-120b-a12b`、`mistralai/mistral-large-4-1t-a52b`、`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`、`stepfun-ai/step-5-preview`、`nvidia/nemotron-3.5-bolt-e4b`、`nvidia/nemotron-3-ultra-550b-a55b`、`thinkingmachines/inkling-2-small`、`moonshotai/kimi-k3.1-pro`、`nvidia/riva-translate-4b-instruct-v2`、`nvidia/llama-3.1-nemotron-safety-guard-8b-v3`
- **MiniMax Code 账号池（2 条，需本机 OFM 网关在线）**：`minimax/MiniMax-M3.1-Flash`、`minimax/MiniMax-M3`

---

## 项目与插件目录说明

```text
nagi-team/                             # GitHub 仓库根目录（源码 / 测试 / 发布流水线）
├── README.md                          # 项目总览说明（本文件）
├── LICENSE                            # MIT 开源协议
├── AGENTS.md                          # 工作区协作规则
├── package.json                       # 自动化验证与发布入口（npm run verify / release）
├── scripts/release.mjs                # 一键版本校验、UI 构建、8 套 50 项测试门禁与打包流水线
├── plugin/                            # 插件完整发布白名单源码镜像（对应 ~/.gemini/config/plugins/nagi-team/）
├── outputs/                           # 模型路由、倍率、维护与弱验收参考文档
└── work/
    ├── v2-tests/                      # 7 套核心测试：dispatch-suite / control-panel / v23-upgrade / v232-hardening / v24-billing-ui / v24-dag-gateway / v24-quality-ops
    └── nagi-codebuddy-windows/        # 1 套传输与隔离文件回归测试（transport.test.cjs）

~/.gemini/config/plugins/nagi-team/    # 当前激活插件目录（v2.4.0）
├── plugin.json                        # 插件元信息（v2.4.0）
├── mcp_config.json                    # MCP Server 注册配置
├── rules/AGENTS.md                    # 动态同步的全局自动协作规则
├── skills/                            # team 与 setup-team 技能定义
├── mcp/
│   ├── server.mjs                     # MCP App 控制中心服务端（6 主控 + 4 面板网关 = 10 工具）
│   ├── ui-src/                        # 前端源码（app.js / styles.css）
│   ├── build-ui.mjs                   # esbuild 单文件打包脚本
│   └── ui/dist/app.html               # 预构建控制中心单文件 UI
└── scripts/
    ├── nagi-dispatch.mjs              # 统一派单入口（ROI/切片/脱敏/去重/跨渠道接力）
    ├── dag-dispatch.mjs               # DAG 拓扑批处理 CLI 入口
    ├── codex-dispatch.mjs             # Codex CLI 流式派单与高端保护包装器
    ├── codebuddy-text.cjs             # CodeBuddy CLI stream-json 流式派单包装器
    ├── ofm-dispatch.mjs               # DSH OFM / Kilo 直连流式派单包装器
    ├── arena-dispatch.mjs             # 多模型擂台并发对比入口
    ├── nagi-hud.ps1                   # Windows WPF 常驻置顶悬浮窗
    ├── hud-toggle.mjs                 # 悬浮窗加锁配置切换器
    └── lib/                           # 核心库（含 dag-runner / config-store / resilience / grace-timeout / codex-sync / codex-usage / ticket-engine / task-envelope / run-tracker / redactor / context-slicer / ofm-scanner / quota-probe / route-learning / hud-manager / arena-runner）
```

---

## 常用维护与验证命令

```powershell
$plugin = Join-Path $env:USERPROFILE '.gemini\config\plugins\nagi-team'

# 1. 重置全部熔断冷却（限流或额度恢复后）
node "$plugin\scripts\ofm-dispatch.mjs" --reset-health

# 2. 修改前端 UI 后重新打包（刷新面板热生效）
Push-Location "$plugin\mcp"; npm run build:ui; Pop-Location

# 3. 同步本机最新 Codex 模型缓存
node -e "import('$($plugin -replace '\\','/')/scripts/lib/codex-sync.mjs').then(m => console.log(m.syncCodexModelsIntoConfig()))"

# 4. 一键运行全量门禁验证（版本校验 + UI 构建 + 26 脚本语法检查 + 8 套 50 项测试）
npm run verify

# 5. 自动打包便携发布包（支持 --version x.y.z 统一升版）
npm run release
```

---

## 常见故障速查

1. **模型限流或额度耗尽**：调度器会自动冷却该路线并跨渠道接力；额度恢复后可在控制面板点击「重置冷却」，或运行 `node "$plugin\scripts\ofm-dispatch.mjs" --reset-health`。
2. **更新插件后面板或工具列表未变化**：在 Antigravity 中手动刷新 / 重载 `nagi-team` MCP Server 即可激活最新服务端与前端包。
3. **Codex 任务中途超时或中断**：不要从头重跑；直接向 `nagi_dispatch` 传入原 `resumeFromRunId`，或在控制面板历史记录中点击「续跑」按钮原生续接原 `threadId`。
4. **桌面悬浮窗打不开或数字未刷新**：确认运行在 Windows 桌面会话下（WPF 依赖），点击控制面板顶部「悬浮窗」关开重启一次即可。
5. **异常断电或强杀后残留文件锁**：MCP Server 启动时会自动清理死 PID 僵尸锁；如需立即解除，可删除 `~/.agents/nagi-team-runtime/file-locks/` 中对应的 `.lock` 文件。

---

## 版本演进摘要

- **v2.0.0**：完成 Antigravity 主控化改造，引入 Codex CLI、裁剪 DSH OFM 至 26 条白名单，建立分层超时与共享熔断，转为弱验收交付。
- **v2.1.0**：上线原生 MCP App 控制中心、可视化拖拽任务表、多渠道额度仪表盘与一键打包脚本。
- **v2.2.0**：新增多场景预设、配置导入导出、隐私自动脱敏、上下文切片、OFM 上游扫描、会话避坑、自动路由学习与多模型 Arena 擂台。
- **v2.3.0**：重构双模自适应 UI（宽屏全页 / 窄侧边栏精简视图）、推出 Windows WPF 常驻悬浮窗（HUD）、新增零开销原生 MCP 派单（`nagi_dispatch`）、ROI 门控、软超时宽限复核、Drain 优雅停机与固定 `Nagi Ticket v1` 工单。
- **v2.3.1 ~ v2.3.2**：全渠道升级流式心跳缓解超时误杀；接入本机 Codex 模型自动同步（发现 `gpt-6.3-astra`）；新增「猫骑龙模式」与默认自动协同；上线 Codex 高端保护策略（`high` + 关 Fast + 进展后防重跑）与诚实净 ROI / 超时浪费账本；完成三轮 Codex 独立深度审计与全量并发锁/配置防回弹/协议边界加固。
- **v2.4.0 ~ v2.4.1**：新增拓扑依赖批处理派单 **`nagi_dispatch_batch`**（含 `dryRun: true` 只读预演）、10 工具收敛网关与 `panelToken` 鉴权、Codex 高思考超时窗口升级（`120/300/900/5`）与 `resumeFromRunId` 一键断点续跑、启动时轻量清理、分渠道独立计费与去水分净省 AG（估算）模型，以及 CodeBuddy 流式空闲/轮次上限加固。
- **v2.5.0**：上线 **Codex 外部调用 `fs.watch` 实时同步**（8KB 尾读 + 跨日延续 + HUD 联动）、**CodeBuddy 余额锚点校准**（持久化增量扣减防回涨）与 **CodeBuddy 双账号槽位隔离托管/402/429 自动无感轮换**；前端拆分 4 大独立组件并升级为 **驾驶舱 ROI 能量条 + 地铁信号灯轨道路由 + 45 模型状态点阵 + 实时 DAG 拓扑流光图 + WPF 迷你药丸与 5 场景主题换肤**；通过 15 套共 99 项自动化测试门禁。

---

## 许可证与致谢

- 上游技能来源：[Nagi Studio Skills](https://github.com/nagi-studio/skills)（MIT License）
- 设计参考：`musistudio/claude-code-router`、`BerriAI/litellm`、`steipete/CodexBar` 与 `modelcontextprotocol/ext-apps`
