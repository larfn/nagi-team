# DSH、Our Free Model 与 CodeBuddy 模型和消费倍率

核对日期为 2026 年 12 月 11 日，时间使用北京时间。CodeBuddy 候选取本机 CLI 2.190.0。积分倍率取本机 WorkBuddy 产品配置中的 `credits` 字段。Our Free Model 使用 3.0.1 桌面缓存和项目隔离网关两份目录。

## DSH 官方 DeepSeek API

DSH 的 `deepseek-official` 路线使用 DeepSeek API Key。下表单位是人民币元 / 百万 Token。Flash 是本机 DSH 无头模式的默认模型。

|模型|CLI 模型 ID|高峰缓存命中|高峰缓存未命中|高峰输出|空闲缓存命中|空闲缓存未命中|空闲输出|
|-|-|-:|-:|-:|-:|-:|-:|
|DeepSeek V4.1 Flash|`deepseek-flash`|0.04|2|8|0.02|1|4|
|DeepSeek V4 Pro|`deepseek-v4-pro`|0.30|9|27|0.15|4.5|13.5|

同量 Token 下，以 Flash 为 1，Pro 的缓存命中输入为 7.5 倍、未命中输入为 4.5 倍、输出为 3.375 倍。北京时间工作日 09:00–12:00、14:00–18:00 为高峰，中国法定节假日按空闲时段。旧的 `deepseek-v4-flash` 和 `deepseek-v4-flash-vision-exp` 按 `deepseek-flash` 路由和计价。桌面登录的 `deepseek-account` 模型目录由账户服务返回，余额及赠送额度以该账户为准。

[DeepSeek 官方价格表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [DSH 模型配置](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers.html)

## CodeBuddy 内置聊天模型

本机 CLI 声明可选 17 个模型，以下倍率全部匹配本机产品配置快照 2026-12-10 21:40:08。这是积分面板倍率，单次实际扣减还取决于输入、输出、推理和缓存用量。

|模型|CLI 模型 ID|积分倍率|
|-|-|-:|
|Hy4 flash|`hy4flash-free`|×0.00|
|Hy4 flash|`hy4flash`|×0.03|
|GLM-5.3-Flash|`glm-5.3-flash`|×0.08|
|MiniMax-M3.1-Flash|`minimax-m3.1-flash`|×0.08|
|Space-Bunny|`space-bunny`|×0.08|
|DeepSeek-V4.1-Flash|`deepseek-v4.1-flash`|×0.11|
|Xiaomi MiMo-V2.6-Pro|`mimo-v2.6-pro`|×0.13|
|Hy4|`hy4std`|×0.29|
|Step-5|`step-5`|×0.33|
|MiniMax-M4|`minimax-m4`|×0.35|
|DeepSeek-V4-Pro|`deepseek-v4-pro`|×0.51|
|GLM-5.3|`glm-5.3`|×0.69|
|GLM-5.4|`glm-5.4`|×0.69|
|Kimi-K2.8-Preview|`kimi-k2.8-preview`|×0.77|
|GLM-5.2|`glm-5.2`|×0.79|
|Kimi-K3.1-Pro|`kimi-k3.1-pro`|×0.97|
|Kimi-K3|`kimi-k3-1`|×1.62|

同一快照还记录了 WorkBuddy 界面的模式倍率 快速 ×0.15、均衡 ×0.50、极致 ×1.00。这些模式拥有独立 ID，表中单模型倍率可用于核对显式指定的 `--model`。

[WorkBuddy 模型面板](https://www.codebuddy.cn/docs/workbuddyapp/features/Model) · [WorkBuddy 积分计量说明](https://www.codebuddy.cn/docs/workbuddy/Credits) · [CodeBuddy CLI 参数](https://www.codebuddy.cn/docs/cli/reference)

## DSH 插件 Our Free Model 3.0.1

桌面缓存于 2026-12-10 22:29:44 更新，含 OpenCode 目录 12 个、Kilo 13 个和 EAC 14 个。隔离网关实时枚举到 34 项。下面逐项注明目录来源。出现在目录中表示可枚举，实际调用仍取决于上游、授权及可用额度。

|渠道|模型 ID|消费口径|出现位置|
|-|-|-|-|
|OpenCode 免费目录|`big-pickle`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`mimo-v2.6-flash-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存、隔离网关|
|OpenCode 免费目录|`deepseek-v4.1-flash-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存、隔离网关|
|OpenCode 免费目录|`iceman-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`nemotron-3.5-super-vl-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存、隔离网关|
|OpenCode 免费目录|`jev-1.13-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`nemotron-3.5-lightning-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存、隔离网关|
|OpenCode 免费目录|`hy4-flash-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`seaglass-alpha-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`subq-savant-1.4-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`muse-ember-1.1-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|OpenCode 免费目录|`flint-v1.1-free`|免费资格按 OpenCode 官方客户端规则|桌面缓存|
|Kilo|`kilo-auto/free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`meta/muse-ember-1.1:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`recursive/flint-v1.1:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`scaledown/toolcall:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`liquid/lfm-3-1.7b:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`nvidia/nemotron-3.5-super-vl:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`nvidia/nemotron-3.5-lightning:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`nvidia/nemotron-3-ultra-550b-a55b:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`google/gemma-4-31b-it:free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`openrouter/free`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`reflection/beam-contributor`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|Kilo|`stealth/glyph-cluster`|公开目录输入和输出均为 0|桌面缓存、隔离网关|
|EAC|`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/llama-3.1-nemotron-safety-guard-8b-v3`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`mistralai/mistral-large-4-1t-a52b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/nemotron-3.5-bolt-e4b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/nemotron-3-ultra-550b-a55b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/nemotron-3.5-lightning-30b-a3b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/ising-calibration-1.5-31b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`thinkingmachines/inkling-2-small`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`minimaxai/minimax-m3.1-flash`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`poolside/laguna-xs-2.1`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/nemotron-3.5-super-vl-120b-a12b`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`moonshotai/kimi-k3.1-pro`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`stepfun-ai/step-5-preview`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|EAC|`nvidia/riva-translate-4b-instruct-v2`|项目说明为授权后免费使用，未公开逐模型倍率|桌面缓存、隔离网关|
|OpenCode 免费目录|`glm-5.3-flash-free`|免费资格按 OpenCode 官方客户端规则|隔离网关|
|OpenCode 免费目录|`flint-40b-free`|免费资格按 OpenCode 官方客户端规则|隔离网关|
|组合路由|`combo:recommended-free`|随实际接单的子模型|隔离网关|

Kilo 目录中的 13 项已逐个与其官方实时目录核对，均标记 `isFree=true` 且输入、输出价格为 0。账号渠道和聚合渠道按对应账号及提供方计量，可用模型随授权变化。OpenCode 官方说明允许在 OpenCode 中使用其免费聊天模型，插件缓存只用于核对模型名。

[OFM 渠道说明](https://github.com/Ebony-Vinyl/dsh-our-free-model/blob/main/README.md#模型从哪里来) · [Kilo 实时目录](https://ai-gateway.kilo.ai/api/v1/models) · [Kilo 计费](https://kilo.ai/docs/gateway/usage-and-billing#free-and-byok-requests) · [OpenCode 免费模型范围](https://opencode.ai/docs/console/models/#endpoints)

