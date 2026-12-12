# Our Free Model 模型连通性与 MiniMax 诊断

测试时间为 2026 年 12 月 11 日约 20:00–20:06（北京时间）。只用合成短任务。测试覆盖 **30 条 OFM 路线，27 条收到有效响应，2 条限流，1 条余额不足**。有效响应包含工具专用和分类等特定格式。以下为本次连接快照。

Kilo 使用本机 OFM 3.0.1 的原生 Kilo 适配器，并与 Kilo 当前公开零价目录核对。EAC 和 MiniMax Code 使用已授权的本机 OFM 账号网关。表中耗时为单次完整响应；统计包含收到的流和等待时间。首轮截止 45 秒，两条 Kilo 超时及一条 EAC 超时用 90 秒单独复测。 [OFM 渠道说明](https://github.com/Ebony-Vinyl/dsh-our-free-model#模型从哪里来) · [Kilo 实时目录](https://ai-gateway.kilo.ai/api/v1/models)

## Kilo 免费池

| 请求模型 | 连通性 | 耗时与证据 |
| --- | --- | --- |
| `meta/muse-ember-1.1:free` | 可连接 | 1.45 秒，返回请求模型 |
| `nvidia/nemotron-3.5-super-vl:free` | 可连接 | 0.97 秒，本次为文字测试 |
| `nvidia/nemotron-3.5-lightning:free` | 可连接 | 2.85 秒 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 可连接 | 1.66 秒，本次为文字测试 |
| `recursive/flint-v1.1:free` | 可连接 | 28.56 秒 |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | 延长后可连接 | 首轮 45 秒无可见帧，复测 45.49 秒完成，首正文 45.41 秒 |
| `scaledown/toolcall:free` | 可连接，工具专用 | 44.35 秒，正确返回 `record_probe` 工具选择 |
| `reflection/beam-contributor` | 可连接 | 1.38 秒 |
| `stealth/glyph-cluster` | 可连接 | 1.59 秒 |
| `kilo-auto/free` | 可连接，动态路由 | 6.33 秒，Kilo 回包 `nvidia/nemotron-3-ultra-550b-a55b:free` |
| `openrouter/free` | 可连接，动态路由 | 44.22 秒，Kilo 回包 `nvidia/nemotron-3.5-lightning:free` |
| `google/gemma-4-31b-it:free` | 限流 | 0.54 秒收到 `429` |
| `liquid/lfm-3-1.7b:free` | 限流 | 首轮 45 秒超时，延长后等待 38.42 秒收到 `429` |

## EAC 已授权模型

本机网关命令中的模型 ID 加 `our-free-model/` 前缀。网关回包的模型字段可核对路由，底层实际推理实例需要上游追踪。

| 模型 | 连通性 | 耗时与证据 |
| --- | --- | --- |
| `poolside/laguna-xs-2.1` | 可连接 | 0.63 秒 |
| `minimaxai/minimax-m3.1-flash` | 可连接 | 批测 1.20 秒，独立复测 13.03 秒 |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 可连接 | 1.61 秒 |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 可连接 | 1.72 秒，本次为文字测试 |
| `nvidia/llama-3.1-nemotron-safety-guard-8b-v3` | 可连接，分类专用 | 2.21 秒，返回安全分类 JSON |
| `mistralai/mistral-large-4-1t-a52b` | 可连接 | 2.95 秒 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 可连接 | 4.04 秒，本次为文字测试 |
| `stepfun-ai/step-5-preview` | 可连接 | 5.99 秒 |
| `nvidia/nemotron-3.5-bolt-e4b` | 可连接 | 6.63 秒 |
| `nvidia/nemotron-3-ultra-550b-a55b` | 可连接 | 8.16 秒 |
| `nvidia/riva-translate-4b-instruct-v2` | 可连接 | 10.44 秒 |
| `thinkingmachines/inkling-2-small` | 可连接 | 10.71 秒 |
| `moonshotai/kimi-k3.1-pro` | 可连接 | 18.23 秒 |
| `nvidia/ising-calibration-1.5-31b` | 延长后可连接，校准专用 | 首轮 45 秒内无响应头；复测 59.58 秒完成，首正文 58.42 秒，泛用短句未通过 |

## MiniMax Code 账号路线

| 模型 | 连通性 | 证据与故障位置 |
| --- | --- | --- |
| `minimax/MiniMax-M4` | 额度阻塞 | 本机网关外层 HTTP `200`，流内报 MiniMax `402 insufficient_balance_error (1008)`，且附上游请求 ID。首次约 1.17 秒收到拒绝，未取得推理正文。 |
| `minimax/MiniMax-M3.1-Flash` | 可连接 | 2.93 秒，正常结束，网关模型标签与请求一致。作为 M4 的显式备用复测成功。 |
| `minimax/MiniMax-M3` | 可连接 | 1.22 秒，正常结束，网关模型标签与请求一致。 |

M4 复测中的上游请求 ID 为 `076b1a2525d6cf6636b311282436bd01`。错误证据可定位到 MiniMax 的额度检查，无法证明任何模型已进入推理。M3 和 M3.1 Flash 已确认 OFM 路由返回正文；实际执行权重未获得独立供应商侧确认。EAC 的 `minimaxai/minimax-m3.1-flash` 与 MiniMax Code 账号路线要分别诊断。

OpenCode 免费目录及引用它的 `combo:recommended-free` 本轮保留为目录记录。官方限制免费对话的使用范围。其他 OFM 账号及聚合渠道的模型按各自订阅和计费使用。本轮账号探针集中在工单待确认的 MiniMax Code 三条路线。 [OpenCode 免费模型条款](https://opencode.ai/docs/console/models/#endpoints)

## Nagi 派单恢复规则

启用本机 OFM 账号网关后，用 `ofm-dispatch.mjs` 执行纯文本任务。`~/.agents/team.md` 列出逐模型状态及可用的备用顺序。普通文字任务等待首个有效模型输出 30 秒后直接换模型，命令同时写 `--first-seconds 30 --extended-seconds 30`。需要慢模型时可把首输出窗口调到 60–75 秒，也可以先用 30 秒，再以 75 秒的窗口延长重试一次。已有思考或正文后，进度间隔默认 35 秒，单次总上限默认 120 秒。日志区分响应头、首个正文流字节和有效模型输出。SSE 心跳和空帧不延长进度时钟。

`429`、`402`、空回复或未取得正文的流中断，可以按任务预先允许的顺序换备用模型。`429` 的 `Retry-After` 随尝试日志保存，下一次派单据此决定何时恢复该路线。`402` 直接跳到已允许的备用路线。本机网关拒绝认证或未监听时先检查网关本身。已取得部分正文时保留现有输出，由主 Agent 按权限制定续跑方式。独立复核继续检查实际回包的家族，动态路由及同家族别名不能充当独立复核。

安装后的 `1.0.3` 也完成了一次真实换路测试。Nemotron Lightning 经本机网关收到 `TRANSPORT` 流内错误，显式备用 Muse Ember 随后取得完整正文。Nemotron Lightning 在原生 Kilo 适配器下此前已通过，说明可用性和故障结论应连同调用链路以及时间记录。
