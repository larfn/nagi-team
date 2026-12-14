# Nagi Team (v2.5.0 — Antigravity 主控版)

本插件基于 Nagi Studio 的 `team` 与 `setup-team` 深度本地化重构，默认由 **Antigravity** 担任主控 Agent，统一调度 **Codex CLI**、**CodeBuddy CLI** 与 **DSH Our Free Model（26 条实测白名单）** 共 45 个子模型，并提供原生双模 **MCP App 控制中心** 与 **Windows 桌面常驻悬浮窗（HUD）**。

## 核心特性

- **默认自动协同与统一配置源**：结构化配置位于 `~/.agents/team-config.json`（带 `revision` 锁与文件锁防并发回弹），自动同步生成 `~/.agents/team.md` 与 `rules/AGENTS.md`。
- **精简 10 工具 MCP 网关 + DAG 拓扑批处理**：对外仅暴露 10 个工具（6 个主控入口：`open_nagi_team_panel` / `nagi_dispatch` / `nagi_dispatch_batch` / `nagi_run_status` / `nagi_read_result` / `nagi_toggle_hud`；4 个带会话 `panelToken` 鉴权的面板私有网关：`nagi_config_manage` / `nagi_registry_ops` / `nagi_runtime_ops` / `nagi_arena_ops`）。支持 `dryRun: true` 只读预演 DAG 与 `resumeFromRunId` 一键断点续跑。
- **全渠道流式心跳与软超时宽限**：CodeBuddy 走 `stream-json`、Codex 走 NDJSON 并配专属高端保护策略（默认 `reasoningEffort=high`、关闭 Fast、`120s/300s/900s` + 5 次续期、Windows 进程树活跃探测、进展后防重跑）、OFM 离线直连 Kilo 免费池，有效降低静默超时误杀，并在启动时自动清理死 PID 僵尸锁与过期历史目录。
- **5 套内置场景预设**：含 **猫骑龙模式（AG × Codex 全权）**、冲刺全开、稳健低倍率、日常白嫖与纯离线单兵模式。
- **分渠道独立计费、去水分净省 AG（估算）与弱验收交付**：Codex（5h/周窗口百分比）、CodeBuddy（积分倍率与软上限）、DSH OFM（免费池 / MiniMax 账号）三路分账；`cached_input_tokens` 按 10% 折算去水分，失败时 AG 仅扣编排损耗（350 tok/次）并与子代理分渠道损耗解耦；统一交付轻量 `Nagi Ticket v1` / `DAG Batch Ticket v1` 工单。

完整使用说明、测试套件与自动化发布流水线见项目仓库根目录 `README.md`（https://github.com/larfn/nagi-team）。
