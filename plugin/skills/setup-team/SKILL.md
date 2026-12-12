---
name: setup-team
description: 建或改 Nagi Team 派活用的共享模型表（~/.agents/team.md）：盘点本机子 Agent CLI、确认可用模型、配置超时与备用回退顺序。用于 /setup-team、建模型表、改模型表、增删子模型。
---

# 维护 Nagi Team 共享模型表

模型表统一保存在 `~/.agents/team.md`（Windows：`$env:USERPROFILE/.agents/team.md`），由主 Agent（默认 Antigravity）在派活时读取。更新前先读取现有内容，只增删改相关条目，保留其余已确认配置。

## 步骤

1. **查本机工具。** 参考 [../team/references/clis.md](../team/references/clis.md)，在 Windows 用 `Get-Command` 或脚本自动探测（如 `codex-dispatch.mjs` 自动定位 WindowsApps 下的 `codex.exe`）确认可用 CLI 与版本。
2. **核对可用性与计费。** 确认每个候选子模型的登录/认证状态、免费额度或付费倍率。**仅将实测确认可用的子模型写入默认派单表**；已知限流（`429`）、额度阻塞（`402` / usage limit）或未验证的模型不放进默认路由（可按需注明状态或暂缓启用）。
3. **归类擅长任务与备用链。** 为每类任务配置主模型及 1～3 个 `--fallback` 备用模型，并注明超时窗口（普通模型首输出 30s，慢模型 60–75s）。
4. **轻量试跑并写入。** 在有可用额度的前提下，用短文本任务试跑一次确认能返回有效内容；用户已授权或暂停某渠道测试时直接按说明落盘，无需复杂自检流程。写入 `~/.agents/team.md` 后即刻对后续派单生效。

## 同步维护提示

- 增删 DSH Our Free Model 已确认可用子模型时，同步更新 `scripts/ofm-dispatch.mjs` 中的 `CONFIRMED_KILO_IDS` / `CONFIRMED_EAC_IDS` / `CONFIRMED_MINIMAX_IDS` 白名单。
- 某条路线临时限流或额度耗尽后恢复，可运行 `node <plugin>/scripts/ofm-dispatch.mjs --reset-health` 清空 `~/.agents/nagi-team-runtime/health-state.json` 冷却状态。
