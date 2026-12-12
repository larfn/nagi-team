# Nagi Team 模型适用任务与证据（v2.0.0）

核对日期：2026 年 12 月 11 日。范围覆盖 **Antigravity 主 Agent** 调度下的 **Codex 子 Agent**、**CodeBuddy 内置模型** 及 **DSH Our Free Model 已确认可用子模型（26 条）**。v2.0.0 已彻底移除 OFM 中限流（`429`）、缺额（`402`）、不可泛用及未验证的 OpenCode / 组合路由条目。

按任务类型的路由顺序见 [Nagi Team 模型表与路由规则](./Nagi%20Team%20模型表与路由规则.md)。

## Codex 子 Agent（`codex-cli 0.177.0-alpha.2.1`）

模型清单来自本机 `~/.codex/models_cache.json`，通过 `scripts/codex-dispatch.mjs` 无头调用（自动启用系统代理、超时进程清理与额度熔断）。

| 模型 ID | 适用任务 | 派单判断与状态 |
| --- | --- | --- |
| `gpt-6.2-astra` | 复杂多文件编码、疑难缺陷排查、系统架构设计 | 272K 上下文、支持图文；Codex 最高能力档，作为高难工程首选子模型（当前账号额度暂为零，恢复后立即可用）。 |
| `gpt-6.2-sol` | 常规编码、局部重构、补测试与日常工程任务 | 500K 上下文、支持图文；快速主力编码档，兼顾速度与长上下文。 |
| `gpt-6.1-terra` | 截图理解、界面诊断、图表分析与桌面任务 | 500K 上下文、支持图文；视觉与界面理解首选子模型。 |
| `gpt-6-luna` | 轻量代码阅读、简单改码与快速脚本生成 | 272K 上下文；低耗快速档，适合轻量任务。 |
| `gpt-6.1-sol` | 常规编码备用 | 500K 上下文；上代主力编码档，作 `gpt-6.2-sol` 同渠道备用。 |

> 2026-12-11 本机实测 `codex-cli 0.177.0-alpha.2.1` 加上 `--enable respect_system_proxy` 后 7.2s 返回明确 JSONL 事件；因当前账户额度为零收到 `usage limit` 提示，已按用户要求暂缓实跑，由 `codex-dispatch.mjs` 离线单测覆盖完整执行、续跑、超时与额度熔断逻辑。

## CodeBuddy 内置聊天模型（CLI `2.190.0`）

倍率取自本机产品快照，已验证型号均通过无头短任务实测。

| 模型 ID | 适用任务 | 派单判断 |
| --- | --- | --- |
| `hy4flash-free` | 短文摘要、简单提取、格式转换、轻量代码阅读 | ×0.00。简单文本首选，CLI 短测已通过。 |
| `hy4flash` | 日常文本任务的低成本付费备用 | ×0.03。与免费档同家族。 |
| `glm-5.3-flash` | 读图、票据抽取、轻量视觉初筛 | ×0.08。低成本视觉备用。 |
| `minimax-m3.1-flash` | 办公材料整理、轻量图文、工具辅助编码 | ×0.08。高频初稿备用。 |
| `deepseek-v4.1-flash` | 结构化输出、边界清晰的改码、测试设计、常规技术分析 | ×0.11。默认工程档，CLI 实测已通过。 |
| `mimo-v2.6-pro` | 多约束分析、方案拆解、复杂任务初稿 | ×0.13。高性价比分析档，CLI 实测已通过。 |
| `hy4std` | 中文办公与常规流程 | ×0.29。中文办公对照候选。 |
| `step-5` | 多文件代码、复杂交付流程、测试与迭代 | ×0.33。CodeBuddy 复杂代码首选，CLI 实测已通过。 |
| `minimax-m4` | 长文档、多材料综合、复杂办公和跨文件编码 | ×0.35。复杂办公首选及代码升级候选，CLI 实测已通过。 |
| `deepseek-v4-pro` | 复杂文本推理和长上下文对照 | ×0.51。按需升级。 |
| `glm-5.3` | 长程软件工程、实现审查 | ×0.69。`glm-5.4` 不可用时的同类备用，CLI 实测已通过。 |
| `glm-5.4` | 高难工程与专业分析、按需第二意见 | ×0.69。CLI 实测已通过。 |
| `kimi-k3.1-pro` | 长程规划、前端版式与复杂文档 | ×0.97。低档不足时按需升级。 |

## DSH Our Free Model — 已确认可用子模型（共 26 条）

以下条目均在 2026-12-11 本机探针测试中确认返回有效响应；其余未确认、限流（`429`）、缺额（`402`）或不可泛用的条目已从本表及 `scripts/ofm-dispatch.mjs` 白名单中彻底移除。

### 1. Kilo 免费池（11 条，支持网关离线直连）

| 模型 ID | 实测耗时 | 适用任务与派单判断 |
| --- | --- | --- |
| `nvidia/nemotron-3.5-super-vl:free` | 0.97s | 快速短文本与图文初读（本次实测文字）。 |
| `reflection/beam-contributor` | 1.38s | 快速轻量编码与文本（遵循贡献者条款，仅派非敏感材料）。 |
| `meta/muse-ember-1.1:free` | 1.45s | **Kilo 通用短文本默认首选**，速度快、稳定。 |
| `stealth/glyph-cluster` | 1.59s | 快速一般文本探索。 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 1.66s | 快速轻量推理与摘要（本次实测文字）。 |
| `nvidia/nemotron-3.5-lightning:free` | 2.85s | 大批量摘要、事实提取与常规免费备用。 |
| `kilo-auto/free` | 6.33s | 允许动态选模的低风险批处理。 |
| `recursive/flint-v1.1:free` | 28.56s | 免费代码定位、小缺陷修复与测试草拟。 |
| `openrouter/free` | 44.22s | 允许动态选模的慢速免费兜底。 |
| `scaledown/toolcall:free` | 44.35s | 仅用于带函数定义的工具选择步骤。 |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | 45.49s | 复杂文本推理慢模型，调用时需加 `--first-seconds 60 --extended-seconds 75`。 |

### 2. EAC 已授权池（13 条，需本机 OFM 网关在线）

| 模型 ID | 实测耗时 | 适用任务与派单判断 |
| --- | --- | --- |
| `poolside/laguna-xs-2.1` | 0.63s | 极速轻量编码与仓库定位。 |
| `minimaxai/minimax-m3.1-flash` | 1.20s | 快速办公整理与常规文本。 |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 1.61s | 高频摘要与常规评审。 |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 1.72s | 图表/视觉与常规文本（本次实测文字）。 |
| `nvidia/llama-3.1-nemotron-safety-guard-8b-v3` | 2.21s | 安全分类 JSON 专项。 |
| `mistralai/mistral-large-4-1t-a52b` | 2.95s | 多语言综合、长材料分析主力免费档。 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 4.04s | 轻量推理。 |
| `stepfun-ai/step-5-preview` | 5.99s | 软件工程与流程规划免费候选。 |
| `nvidia/nemotron-3.5-bolt-e4b` | 6.63s | 轻量分类与边缘任务。 |
| `nvidia/nemotron-3-ultra-550b-a55b` | 8.16s | 复杂推理与方案比较（比 Kilo 版明显更快）。 |
| `nvidia/riva-translate-4b-instruct-v2` | 10.44s | 专项翻译。 |
| `thinkingmachines/inkling-2-small` | 10.71s | 视觉编码、交互页面对照。 |
| `moonshotai/kimi-k3.1-pro` | 18.23s | 长程编码与复杂交付免费候选。 |

### 3. MiniMax Code 账号池（2 条，需本机 OFM 网关在线）

| 模型 ID | 实测耗时 | 适用任务与派单判断 |
| --- | --- | --- |
| `minimax/MiniMax-M3` | 1.22s | 账号路线快速备用。 |
| `minimax/MiniMax-M3.1-Flash` | 2.93s | 账号路线首选。 |

## 已从 OFM 剔除的不可用 / 未验证条目

- `google/gemma-4-31b-it:free`（Kilo 上游 `429 RATE_LIMIT`）
- `liquid/lfm-3-1.7b:free`（Kilo 首轮 45s 超时 + 复测 `429 RATE_LIMIT`）
- `minimax/MiniMax-M4`（MiniMax Code 账号 `402 insufficient_balance_error 1008`）
- `nvidia/ising-calibration-1.5-31b`（EAC 首轮超时 + 复测 59.58s 仅响应量子校准且未通过泛用短句）
- 全部 OpenCode 免费目录（14 项）与 `combo:recommended-free`（受限 OpenCode 客户端，本机 OFM 无有效推理证据）
