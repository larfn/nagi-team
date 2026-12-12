# Nagi Team 后台 CLI 工作流（v2.0.0）

适用于 Windows PowerShell。**Antigravity 主 Agent** 负责拆任务、通过包装脚本无头派活、处理超时与故障回退，并在**弱验收（大致浏览通过）**后直接整合交付。

## Skill 调用规则

| Skill | 触发时机 | 应产出什么 |
| --- | --- | --- |
| Nagi `team` | 用户要求跨 Agent 派活、并行分工或咨询第二意见 | 读 `~/.agents/team.md`，拆分互不冲突的子任务，用包装脚本调度子 Agent 并弱验收交付 |
| Nagi `setup-team` | 增删子模型、更新 CLI 路由或调整熔断白名单 | 核对 CLI、可用性与计费，更新 `~/.agents/team.md` 与脚本白名单 |

> v2.0.0 已移除 `prove-it` 及重型自我验收流程；不再要求子 Agent 自检报告、SHA-256 验收合同或默认独立二审。

## 从派活到交付

1. **拆分任务卡**：为每个子任务准备独立的 `task.md` 与独立输出目录（`--out-dir`），写清目标、输入路径、允许修改范围与期望格式；同一文件只分给一个负责写入的子 Agent。
2. **通过包装脚本无头调用**：优先使用插件 `scripts/` 下的统一包装脚本（自带分层超时、进程树清理、错误分类、共享熔断 `health-state.json` 与 `--fallback` 自动回退）。独立任务可并行派发。
3. **容错与换路**：
   - 超时（`124`）、限流（`429`）、额度不足（`402` / Codex `usage limit`）、流中断或空回包时，脚本自动写冷却并切换 `--fallback`；
   - 若单渠道整体不可用（如 Codex 额度暂为零或认证失效 `3`），主 Agent 直接切换到任务表下一渠道继续。
4. **弱验收收稿并交付**：
   - 检查退出码为 `0`、`status.json` 状态成功、产出 `reply.txt` / `result.json` 或目标文件非空；
   - 主 Agent **大致浏览**产出要点、结构与代码轮廓，确认切题且无明显乱码、截断或硬伤即整合交付给用户。
   - 仅当出现空稿、报错、严重截断或完全跑题时重跑/换模型；若用户后续提出修改意见，沿用记录的 `session_id` / `threadId` 续跑即可。

## Windows 命令模板

调用前设置 UTF-8 无 BOM，并定位 Antigravity 原生插件目录：

```powershell
$ErrorActionPreference = 'Continue'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding
$plugin = Join-Path $env:USERPROFILE '.gemini/config/plugins/nagi-team'
```

### 1. Codex 子 Agent（`scripts/codex-dispatch.mjs`）

自动定位 `codex.exe`，内置 `--enable respect_system_proxy` 与 `approval_policy="never"`，支持 `--fallback` 与分层超时：

```powershell
# 只读分析 / 代码审查
node "$plugin/scripts/codex-dispatch.mjs" `
  --task ./task.md --model gpt-6.2-sol --fallback gpt-6.1-sol `
  --reasoning-effort medium --sandbox read-only `
  --first-seconds 45 --idle-seconds 90 --timeout-seconds 300 `
  --out-dir ./codex-01

# 动手改码
node "$plugin/scripts/codex-dispatch.mjs" `
  --task ./task.md --model gpt-6.2-astra --fallback gpt-6.2-sol `
  --reasoning-effort high --sandbox workspace-write --cwd ./repo `
  --out-dir ./codex-write-01
```

输出文件：`reply.txt`、`status.json`、`attempts.jsonl`、`events-<n>.jsonl`、`stderr-<n>.log`。续跑加 `--resume <threadId>`。

### 2. CodeBuddy 子 Agent（`scripts/codebuddy-text.cjs`）

```powershell
# 纯文本 + 空闲超时 + 自动回退
node "$plugin/scripts/codebuddy-text.cjs" `
  --task ./task.md --model hy4flash-free --fallback deepseek-v4.1-flash `
  --max-turns 1 --idle-seconds 60 --timeout-seconds 180 `
  --out-dir ./cb-01

# 隔离文件模式（提前准备 input/ 与 output/，日志目录分开）
node "$plugin/scripts/codebuddy-text.cjs" `
  --workspace-files --task ./task.md `
  --model deepseek-v4.1-flash --fallback mimo-v2.6-pro `
  --max-turns 8 --idle-seconds 90 --timeout-seconds 300 `
  --out-dir ./cb-files-01
```

输出文件：`result.json`、`stderr.log`、`status.json`（多候选时另写 `attempts.jsonl`）。续跑加 `--resume <session_id>`。

### 3. DSH Our Free Model 子 Agent（`scripts/ofm-dispatch.mjs`）

仅允许 26 条已确认可用的子模型；本机 OFM 网关（`127.0.0.1:8326`）离线时，已确认的 Kilo `:free` 路线自动直连 Kilo 公开网关：

```powershell
node "$plugin/scripts/ofm-dispatch.mjs" `
  --task ./task.md `
  --model 'our-free-model/meta/muse-ember-1.1:free' `
  --auto-kilo `
  --first-seconds 30 --extended-seconds 30 --idle-seconds 35 --attempt-seconds 120 `
  --out-dir ./ofm-01
```

输出文件：`reply.txt`、`status.json`、`attempts.jsonl`。清除冷却状态：`node "$plugin/scripts/ofm-dispatch.mjs" --reset-health`。

## 可复制到项目 `AGENTS.md`

```markdown
涉及多 Agent 派活时，由 Antigravity 主 Agent 调用 Nagi team，读取 `~/.agents/team.md` 选择子模型（Codex / CodeBuddy / 已确认可用的 DSH OFM）。
统一通过插件 `scripts/` 包装脚本后台无头调用，开启分层超时、共享熔断冷却与 `--fallback` 自动回退。
收稿采用弱验收：确认进程成功且产出非空后，主 Agent 大致浏览无明显硬伤即直接整合交付，不执行重型自我验收或默认强制复核。
```
