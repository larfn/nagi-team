# Nagi Team 全局插件使用与维护（v2.0.0）

本机已将 **Antigravity** 设为默认主 Agent，并在 `~/.gemini/config/plugins/nagi-team/` 安装原生用户级插件 `nagi-team`（同时与 `~/.agents/nagi-team-plugins/plugins/nagi-team/` 保持同步，兼容 Codex / Claude Code 本地市场）。

插件封装精简后的 `team` 与 `setup-team` 两个技能（v2.0.0 已移除 `prove-it` 与 `verify-pptx.py` 重型自我验收组件）。共享模型表、派单规则与子模型配置统一保存在 `~/.agents/team.md`。

## 使用

在任意项目的 Antigravity 对话中说「用 Nagi Team 派单……」，主 Agent 会读取 `~/.agents/team.md`，拆解任务后通过插件 `scripts/` 下的无头包装脚本调度外部子 Agent：

- **Antigravity 原生插件目录**：`~/.gemini/config/plugins/nagi-team/`（含 `plugin.json`、`rules/AGENTS.md`、`skills/team/`、`skills/setup-team/`、`scripts/`）。
- **本地插件市场同步源**：`~/.agents/nagi-team-plugins/plugins/nagi-team/`（兼容 Codex / Claude Code）。
- **本机运行时与熔断状态**：`~/.agents/nagi-team-runtime/`（保存 CodeBuddy CLI 运行时、DSH OFM 配置以及共享熔断文件 `health-state.json`）。

## v2.0.0 核心变更

1. **主/子 Agent 角色切换**：Antigravity 接管为主 Agent；**Codex CLI（`0.177.0-alpha.2.1`）** 正式加入子 Agent 体系（新增 `scripts/codex-dispatch.mjs`），自动定位 WindowsApps 下的 `codex.exe`，强制开启 `--enable respect_system_proxy` 与 `approval_policy="never"`，避免忽略用户配置后因丢失系统代理而超时。
2. **DSH Our Free Model 仅留确认可用子模型**：严格裁剪为 26 条实测确认返回有效响应的子模型（Kilo 11 + EAC 13 + MiniMax Code 2），并在 `scripts/ofm-dispatch.mjs` 内置同名白名单；剔除 `429` 限流、`402` 缺额、不可泛用的 `ising-calibration`、全部未验证 OpenCode 目录与 `combo:recommended-free`。本机 OFM 网关（`127.0.0.1:8326`）离线时，已确认的 Kilo `:free` 路线自动直连 `https://ai-gateway.kilo.ai/api/v1`。
3. **子模型超时 / 失败调用容错升级**：引入共享模块 `scripts/lib/resilience.mjs`，统一覆盖 `codex-dispatch.mjs`、`codebuddy-text.cjs` 与 `ofm-dispatch.mjs`：
   - 分层超时（首输出/首事件、流/输出空闲卡死、单次总时长）+ Windows `taskkill /T /F` 进程树清理；
   - 统一错误分类（`quota-exceeded` / `rate-limited` / `auth-failed` / `gateway-down` / `timed-out` / `transport-error` / `empty-output`）；
   - 共享熔断冷却（`~/.agents/nagi-team-runtime/health-state.json`），记录 `Retry-After`、402/usage limit 账户级冷却与连续超时退避，自动跳过故障路线并执行 `--fallback` 回退链。
4. **移除重型自我验收，改为弱验收交付**：下线 `skills/prove-it/`、`scripts/verify-pptx.py` 与 `references/acceptance.md`，新增 `references/weak-acceptance.md`——进程正常结束、产物非空且主 Agent 大致浏览无明显硬伤即直接整合交付。

## 日常维护

- **修改模型或路由规则**：直接编辑 `~/.agents/team.md`（或调用 `/setup-team`），立即生效。
- **重置熔断冷却**：某路线限流或额度恢复后，运行：
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\nagi-team\scripts\ofm-dispatch.mjs" --reset-health
  ```
- **同步插件源码**：若更新了插件脚本或技能，同步 `~/.gemini/config/plugins/nagi-team/` 与 `~/.agents/nagi-team-plugins/plugins/nagi-team/`；Antigravity 原生插件目录无需重启即可在下一轮生效。

[Nagi Studio 上游](https://github.com/nagi-studio/skills)
