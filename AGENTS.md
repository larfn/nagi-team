# 本项目的 Nagi Team 默认规则（v2.0.0）

本项目由 **Antigravity** 担任默认主 Agent。用户要求使用 Nagi `team` 或派给外部子 Agent 时，加载用户级插件 `nagi-team`（`~/.gemini/config/plugins/nagi-team`）并读取 `~/.agents/team.md`。任务卡指定的模型、预算和权限优先；无全局表时回退查阅 `outputs/Nagi Team 模型表与路由规则.md` 与 `outputs/Nagi Team 后台 CLI 工作流.md`。

- **子模型选型与容错**：简单任务先走已验证免费路线（`hy4flash-free` 或已确认可用的 DSH OFM 子模型）；复杂编码与架构任务优先 **Codex**（额度可用时）或 **CodeBuddy** 工程档。统一通过插件 `scripts/` 包装脚本派单，启用分层超时、进程树清理、共享冷却熔断（`health-state.json`）及 `--fallback` 自动回退。
- **DSH Our Free Model 仅用已确认子模型**：只使用白名单内 26 条实测可用的 Kilo/EAC/MiniMax 路线，本机 OFM 网关离线时允许 Kilo `:free` 自动直连。
- **弱验收交付**：去除重型 Agent 自我验收（不跑 `prove-it`、SHA-256 验收合同或默认强制二审）。检查子进程成功与非空产物后，由主 Agent 大致浏览无明显硬伤即直接整合交付；仅当用户当次明确要求时才追加测试或独立复核。
- **增删模型**：通过 `setup-team` 核对 CLI、认证与可用性后更新 `~/.agents/team.md` 及脚本白名单。
