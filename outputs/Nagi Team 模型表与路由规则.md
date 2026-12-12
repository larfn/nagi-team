# Nagi Team 模型表与路由规则（v2.0.0）

主 Agent 为 **Antigravity**。本机接入的子 Agent 渠道包括 **Codex CLI 0.177.0-alpha.2.1**、**CodeBuddy Code 2.190.0** 与 **DSH 0.2.2-rc.5 + Our Free Model 3.0.1**。主 Agent 在派单前从 `~/.agents/team.md` 选定子模型与备用链，通过插件包装脚本执行，并按**弱验收（大致浏览通过）**直接交付。

## 默认任务派单表

表中的 `×` 为 CodeBuddy 积分倍率；Codex 使用本机账号订阅额度；OFM Kilo / EAC 为免费池。

| 任务类型 | 默认执行 | 自动备用 / 升级顺序 | 说明 |
| --- | --- | --- | --- |
| 摘要、简单提取、短翻译、格式转换、轻量阅读 | CodeBuddy `hy4flash-free` ×0.00 | OFM/Kilo `meta/muse-ember-1.1:free` → `nvidia/nemotron-3.5-lightning:free` → `nvidia/nemotron-3.5-super-vl:free` | 零费用优先；OFM 网关离线时自动直连 Kilo |
| 轻量代码阅读、快速小改、常规脚本 | Codex `gpt-6-luna`（额度可用时）或 CodeBuddy `deepseek-v4.1-flash` ×0.11 | CodeBuddy `deepseek-v4.1-flash` ×0.11 → `mimo-v2.6-pro` ×0.13 → OFM/EAC `poolside/laguna-xs-2.1` / Kilo `recursive/flint-v1.1:free` | Codex 额度为零时直接从 CodeBuddy 起步 |
| 常规编码、局部重构、补测试、跨字段核对 | Codex `gpt-6.2-sol`（`medium`） | Codex `gpt-6.1-sol` → CodeBuddy `deepseek-v4.1-flash` ×0.11 → `step-5` ×0.33 | 日常编码主力 |
| 多约束分析、方案拆解与对比 | CodeBuddy `mimo-v2.6-pro` ×0.13 | Codex `gpt-6.2-sol` → CodeBuddy `minimax-m4` ×0.35 → OFM/EAC `mistralai/mistral-large-4-1t-a52b` | 兼顾速度与推理密度 |
| 多文件改动、疑难缺陷定位、复杂重构与架构设计 | Codex `gpt-6.2-astra`（`high`） | Codex `gpt-6.2-sol` → CodeBuddy `step-5` ×0.33 → `minimax-m4` ×0.35 → `glm-5.4` ×0.69 | 高难工程首选；Codex 无额度时由 `step-5` 起步 |
| 长文档综合、多材料比对、复杂办公交付 | CodeBuddy `minimax-m4` ×0.35 | CodeBuddy `step-5` ×0.33 → `kimi-k3.1-pro` ×0.97（或 OFM/EAC `moonshotai/kimi-k3.1-pro`） | 长程办公与多材料综合主力 |
| 看截图、图表、界面理解、图文分析 | Codex `gpt-6.1-terra` | Codex `gpt-6.2-sol` → OFM/Kilo `nvidia/nemotron-3.5-super-vl:free` → CodeBuddy `glm-5.3-flash` ×0.08 / `minimax-m4` ×0.35 | 视觉与界面理解优先 Codex `gpt-6.1-terra` |
| 按需第二意见（仅用户点名要求时触发） | 选用与执行者不同发行方的强模型 | Codex `gpt-6.2-astra` ↔ CodeBuddy `glm-5.4` ×0.69 / `step-5` ×0.33 ↔ Antigravity 主 Agent | 默认走弱验收，不强制独立复核 |

* 简单任务先试可用免费路线；用户限定零付费时跳过付费项。
* 遇超时、`429`、`402` / Codex `usage limit` 或传输中断，由包装脚本自动写入 `health-state.json` 冷却并切下一条 `--fallback`，无需人工介入。
* 交付采用**弱验收**：确认子进程成功且产物非空后，主 Agent 大致浏览核心内容与结构，无明显乱码、截断或严重跑题即直接整合交付。

## Codex 子 Agent 目录（`codex-cli 0.177.0-alpha.2.1`）

通过 `scripts/codex-dispatch.mjs` 无头调用（支持 `read-only` 与 `workspace-write` 沙箱及 `--resume` 续跑）。本机 `~/.codex/models_cache.json` 可见且纳入调度的主要子模型如下：

| 模型 ID | 定位 | 上下文 / 模态 | 派单角色 |
| --- | --- | --- | --- |
| `gpt-6.2-astra` | 复杂编码与专业工作最强档 | 272K / 文本+图片 | 高难多文件改造、疑难排错、架构设计首选 |
| `gpt-6.2-sol` | 快速主力编码与日常任务 | 500K / 文本+图片 | 常规编码、局部重构、补测试默认执行 |
| `gpt-6.1-terra` | 视觉理解与界面操作专长 | 500K / 文本+图片 | 看截图、界面与图表分析首选 |
| `gpt-6-luna` | 轻量快速低成本档 | 272K / 文本+图片 | 简单代码阅读、小改与脚本生成 |
| `gpt-6.1-sol` | 上代主力编码档 | 500K / 文本+图片 | `gpt-6.2-sol` 异常时的同渠道备用 |

> 注：当前本机 Codex 账号额度暂为零（2026-12-11 探测返回 `usage limit`），已暂缓实跑，额度恢复后可直接使用或执行 `--reset-health` 清空冷却。

## DSH Our Free Model（仅保留已确认可用子模型）

仅保留 2026-12-11 实测确认返回有效响应的 **26 条** 路线（已全部写入 `scripts/ofm-dispatch.mjs` 白名单）。以下路线已被移除：Kilo 限流路线（`google/gemma-4-31b-it:free`、`liquid/lfm-3-1.7b:free`）、MiniMax Code 缺额路线（`minimax/MiniMax-M4` HTTP 402）、EAC 无法泛用路线（`nvidia/ising-calibration-1.5-31b`）、全部未验证的 OpenCode 免费目录及 `combo:recommended-free`。

- **Kilo 已确认可用（11 条，本机 OFM 网关离线时自动直连 `https://ai-gateway.kilo.ai/api/v1`）**：
  - 快速通用：`meta/muse-ember-1.1:free`、`nvidia/nemotron-3.5-super-vl:free`、`nvidia/nemotron-3.5-lightning:free`、`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`、`reflection/beam-contributor`、`stealth/glyph-cluster`
  - 代码 / 慢推理 / 动态 / 工具：`recursive/flint-v1.1:free`、`nvidia/nemotron-3-ultra-550b-a55b:free`、`kilo-auto/free`、`openrouter/free`、`scaledown/toolcall:free`
- **EAC 已确认可用（13 条，需本机 OFM 网关 `127.0.0.1:8326` 在线）**：
  - `poolside/laguna-xs-2.1`、`minimaxai/minimax-m3.1-flash`、`nvidia/nemotron-3.5-lightning-30b-a3b`、`nvidia/nemotron-3.5-super-vl-120b-a12b`、`mistralai/mistral-large-4-1t-a52b`、`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`、`stepfun-ai/step-5-preview`、`nvidia/nemotron-3.5-bolt-e4b`、`nvidia/nemotron-3-ultra-550b-a55b`、`thinkingmachines/inkling-2-small`、`moonshotai/kimi-k3.1-pro`、`nvidia/riva-translate-4b-instruct-v2`（翻译专项）、`nvidia/llama-3.1-nemotron-safety-guard-8b-v3`（安全分类专项）
- **MiniMax Code 账号已确认可用（2 条，需本机 OFM 网关在线）**：
  - `minimax/MiniMax-M3.1-Flash`、`minimax/MiniMax-M3`

## CodeBuddy 当前 CLI 目录

| 状态 | 模型 ID |
| --- | --- |
| 已用无头文本任务核对回稿 | `hy4flash-free`、`deepseek-v4.1-flash`、`glm-5.3`、`mimo-v2.6-pro`、`step-5`、`minimax-m4`、`glm-5.4` |
| CLI 已识别，按需选用 | `hy4std`、`hy4flash`、`glm-5.3-flash`、`glm-5.2`、`space-bunny`、`minimax-m3.1-flash`、`kimi-k3.1-pro`、`kimi-k3-1`、`kimi-k2.8-preview`、`deepseek-v4-pro` |

逐模型用途与实测耗时详见 [Nagi Team 模型适用任务与证据](./Nagi%20Team%20模型适用任务与证据.md)。
