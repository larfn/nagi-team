# Windows（PowerShell）无头派活与容错说明

Windows 下不要照抄 bash 的 `</dev/null` 和 `command -v`。以下按 Windows PowerShell 5.1 与 PowerShell 7 实测整理。

## 1. 编码与工具检测

- PowerShell 没有 `command -v`，改用 `Get-Command <命令> -ErrorAction SilentlyContinue`（不要直接用 `where`，它是 `Where-Object` 别名；系统命令写 `where.exe`）。
- 调用前统一设 UTF-8 无 BOM，避免中文乱码：
  ```powershell
  $ErrorActionPreference = 'Continue'
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = $OutputEncoding
  ```

## 2. 优先使用插件包装脚本（统一超时与熔断）

插件路径（Antigravity 主控默认）：
```powershell
$plugin = Join-Path $env:USERPROFILE '.gemini/config/plugins/nagi-team'
```

所有脚本共用 `~/.agents/nagi-team-runtime/health-state.json` 记录冷却/熔断状态（`429` 限流、`402`/额度耗尽、连续超时自动冷却），并在超时或取消时调用 `taskkill.exe /PID <pid> /T /F` 清理整棵进程树。

### Codex 子代理（`scripts/codex-dispatch.mjs`）

- 自动按 `NAGI_CODEX_BIN` → `PATH` → `WindowsApps/OpenAI.Codex_*/app/resources/codex.exe` → `~/.codex/config.toml` 查找 `codex.exe`。
- 自动附加 `--ignore-user-config --skip-git-repo-check --enable respect_system_proxy -c 'approval_policy="never"' -c 'windows.sandbox="unelevated"' --json`，避免忽略用户配置后丢失系统代理而长时间超时，也避免交互式审批阻塞。
- 实时解析 JSONL，支持 `--first-seconds`（默认 45s）、`--idle-seconds`（默认 90s）、`--timeout-seconds`（默认 300s）以及 `--fallback` 自动换模型；检测到 `usage limit` / 额度耗尽时立即标记账户级冷却并退出，不浪费重试时间。

```powershell
node "$plugin/scripts/codex-dispatch.mjs" `
  --task ./task.md `
  --model gpt-6.2-sol `
  --fallback gpt-6.1-sol `
  --reasoning-effort medium `
  --sandbox read-only `
  --out-dir ./codex-attempt-01
```

### CodeBuddy 子代理（`scripts/codebuddy-text.cjs`）

- 通过 stdin 直接传入 UTF-8 任务卡，绕开 `codebuddy.cmd` 垫片截断多行参数与吞掉 `--tools=` 的问题。
- 支持 `--fallback <model>`（可重复最多 3 次）、`--idle-seconds <N>`（无输出卡死检测）与 `--timeout-seconds <N>`（总时长上限）。
- 需读写文件时加 `--workspace-files`，任务目录下准备 `input/`（只读）和 `output/`（可写），日志目录 `--out-dir` 与两者分开。

```powershell
# 纯文本 + 自动回退
node "$plugin/scripts/codebuddy-text.cjs" `
  --task ./task.md `
  --model hy4flash-free `
  --fallback deepseek-v4.1-flash `
  --idle-seconds 60 --timeout-seconds 180 `
  --out-dir ./cb-attempt-01

# 隔离文件模式
node "$plugin/scripts/codebuddy-text.cjs" `
  --workspace-files --task ./task.md `
  --model deepseek-v4.1-flash --fallback mimo-v2.6-pro `
  --max-turns 8 --idle-seconds 90 --timeout-seconds 300 `
  --out-dir ./cb-files-01
```

### DSH Our Free Model 子代理（`scripts/ofm-dispatch.mjs`）

- 仅允许已确认可用的 Kilo（11）、EAC（13）和 MiniMax Code（2）子模型，拒绝未验证或已知限流/缺额路线。
- 若本机 OFM 网关（`http://127.0.0.1:8326/v1`）未启动，已确认的 Kilo `:free` 路线自动切换直连 `https://ai-gateway.kilo.ai/api/v1`，无需手动重启 DSH 桌面端。
- 支持 `--first-seconds 30 --extended-seconds 30 --idle-seconds 35 --attempt-seconds 120`、`--auto-kilo`、`--direct-kilo`、`--ignore-cooldown`、`--reset-health`。

```powershell
node "$plugin/scripts/ofm-dispatch.mjs" `
  --task ./task.md `
  --model 'our-free-model/meta/muse-ember-1.1:free' `
  --fallback 'our-free-model/nvidia/nemotron-3.5-lightning:free' `
  --fallback 'our-free-model/nvidia/nemotron-3.5-super-vl:free' `
  --out-dir ./ofm-attempt-01
```

## 3. 统一退出码约定

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功（产出完整，进入弱验收大致浏览） |
| `124` | 超时（首输出 / 空闲卡死 / 总时长上限，已清理子进程树） |
| `130` | 收到中断/取消信号 |
| `2` | 调用参数错误 |
| `3` | 认证/权限失败（需重新登录或检查 Key） |
| `1` | 全部候选路线执行失败、被限流或额度耗尽（详见 `status.json` 与 `attempts.jsonl`） |
