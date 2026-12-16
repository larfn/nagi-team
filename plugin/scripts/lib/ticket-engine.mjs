import fs from 'node:fs';
import path from 'node:path';
import { isFreeApiRoute } from './openai-compat-dispatch.mjs';
import { DEFAULT_RUNTIME_DIR } from './resilience.mjs';
import { estimatePromptMetrics } from './context-slicer.mjs';

const MAX_REF_CHARS = 24_000;
const MAX_TOTAL_REF_CHARS = 72_000;
export const ORCHESTRATION_TOKENS = 350;
const RETRY_ORCHESTRATION_TOKENS = 150;
export const CACHED_INPUT_WEIGHT = 0.1;

function isCredentialRef(file, runtimeDir) {
  const parts = file.split(/[\\/]/).map(part => part.split(':')[0].replace(/[. ]+$/, '').toLowerCase());
  if (parts.includes('.codebuddy') || parts.includes('cb-accounts')) return true;
  if (parts.some((part, i) => part === 'secrets' && parts[i - 1] === 'nagi-team-runtime')) return true;
  const relative = path.relative(path.resolve(runtimeDir, 'secrets'), file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

function isSensitiveRef(file) {
  return file.split(/[\\/]/).some((part) =>
    /^(?:\.env(?:\..*)?|auth\.json|credentials(?:\.json)?|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|id_(?:rsa|dsa|ecdsa|ed25519)|api-key|.*\.(?:pem|key|p12|pfx))$/i.test(part.split(':')[0].replace(/[. ]+$/, '')));
}

/**
 * Resolve inline `@file:path` or `@file:path#L10-L80` references and explicit `refs` list
 * locally inside Node so the main Agent never spends tokens copying large files into task cards.
 */
export function expandCompactTaskPrompt({
  prompt = '',
  goal = '',
  mode = 'ro',
  scope = [],
  format = '',
  refs = [],
  cwd = process.cwd(),
  allowSensitiveRefs = false,
  runtimeDir = DEFAULT_RUNTIME_DIR,
} = {}) {
  let body = String(prompt || '').trim();
  const headerLines = [];
  if (goal && !body.includes(goal)) headerLines.push(`目标: ${goal}`);
  if (mode === 'rw') headerLines.push('模式: 可写（仅改允许范围）');
  if (Array.isArray(scope) && scope.length > 0) headerLines.push(`允许范围: ${scope.join(', ')}`);
  if (format) headerLines.push(`输出格式: ${format}`);

  if (headerLines.length > 0) {
    body = `${headerLines.join('\n')}\n\n${body}`.trim();
  }

  const resolvedRefs = [];
  let totalInjectedChars = 0;

  const readRefSlice = (rawSpec) => {
    const spec = String(rawSpec || '').trim();
    if (!spec) return null;
    const match = /^(.+?)(?:#L(\d+)(?:-L?(\d+))?)?$/i.exec(spec);
    if (!match) return null;
    const rawPath = match[1].trim().replace(/^["']|["']$/g, '');
    const startLine = match[2] ? Math.max(1, Number(match[2])) : null;
    const endLine = match[3] ? Math.max(startLine || 1, Number(match[3])) : startLine;
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    let raw;
    try {
      if (isCredentialRef(absPath, runtimeDir) || (allowSensitiveRefs !== true && isSensitiveRef(absPath))) return null;
      const real = fs.realpathSync.native(absPath);
      if (isCredentialRef(real, runtimeDir) || (allowSensitiveRefs !== true && isSensitiveRef(real))) return null;
      if (!fs.statSync(real).isFile()) return null;
      raw = fs.readFileSync(real, 'utf8');
    } catch {
      return { spec, absPath, missing: true, text: '' };
    }
    let text = raw;
    if (startLine != null) {
      const lines = raw.split(/\r?\n/);
      text = lines.slice(startLine - 1, endLine).join('\n');
    }
    const remain = Math.max(0, MAX_TOTAL_REF_CHARS - totalInjectedChars);
    const cap = Math.min(MAX_REF_CHARS, remain);
    let truncated = false;
    if (text.length > cap) {
      text = `${text.slice(0, cap)}\n... [truncated ${text.length - cap} chars]`;
      truncated = true;
    }
    totalInjectedChars += text.length;
    return { spec, absPath, startLine, endLine, truncated, chars: text.length, text };
  };

  // 1. Expand inline `@file:<path>` or `@file:<path>#L1-L50` tokens
  body = body.replace(/@file:([^\s,;)）\]》>]+)/g, (full, spec) => {
    const info = readRefSlice(spec);
    if (!info || info.missing) return full;
    resolvedRefs.push(info);
    const label = info.startLine ? `${info.absPath}#L${info.startLine}-${info.endLine}` : info.absPath;
    return `\n\n--- 引用文件: ${label} ---\n${info.text}\n--- 引用结束 ---\n`;
  });

  // 2. Append explicit `--refs` list
  const extraBlocks = [];
  for (const spec of refs || []) {
    const info = readRefSlice(spec);
    if (!info || info.missing) continue;
    resolvedRefs.push(info);
    const label = info.startLine ? `${info.absPath}#L${info.startLine}-${info.endLine}` : info.absPath;
    extraBlocks.push(`--- 引用文件: ${label} ---\n${info.text}\n--- 引用结束 ---`);
  }
  if (extraBlocks.length > 0) {
    body = `${body}\n\n${extraBlocks.join('\n\n')}`;
  }

  return {
    text: body.trim(),
    resolvedRefs,
    injectedChars: totalInjectedChars,
  };
}

const SPECIALIST_TASK_IDS = new Set(['vision', 'long-doc', 'complex-code']);

/**
 * ROI Delegation Gate (Item #10):
 * Decides whether delegating to an external subagent is cost-effective vs Antigravity handling directly.
 * Always allows delegation when explicitly requested, facing a hard/specialist problem, or running parallel batches.
 */
export function evaluateDelegationRoi({
  prompt = '',
  taskId = null,
  explicitModel = null,
  forceDelegate = false,
  isHardProblem = false,
  isParallelBatch = false,
  attachments = [],
  refs = [],
  mode = 'ro',
  scope = [],
  roiThreshold = 'balanced',
  masterChannel = 'antigravity',
} = {}) {
  const masterName = masterChannel === 'codex'
    ? 'Codex'
    : masterChannel === 'opencode'
      ? 'OpenCode'
      : masterChannel === 'dsh'
        ? 'DSH / 免费池'
        : 'Antigravity';
  if (forceDelegate || explicitModel) {
    return { shouldDelegate: true, verdict: 'DELEGATE', reason: '用户显式指定下派/模型' };
  }
  if (isHardProblem) {
    return { shouldDelegate: true, verdict: 'DELEGATE', reason: '疑难问题/第二意见直通' };
  }
  if (isParallelBatch) {
    return { shouldDelegate: true, verdict: 'DELEGATE', reason: '并行批处理直通' };
  }
  if ((attachments && attachments.length > 0) || (taskId && SPECIALIST_TASK_IDS.has(taskId))) {
    return { shouldDelegate: true, verdict: 'DELEGATE', reason: '专长任务直通（视觉/长文档/复杂工程）' };
  }
  if (mode === 'rw' && Array.isArray(scope) && scope.length >= 2) {
    return { shouldDelegate: true, verdict: 'DELEGATE', reason: '多文件写任务适合隔离下派' };
  }

  const metrics = estimatePromptMetrics(prompt);
  const hasRefs = Array.isArray(refs) && refs.some((ref) => ref && typeof ref === 'object' && !ref.missing && !ref.blocked);
  // Orchestration fixed overhead: writing/packing card + CLI cold start + weak acceptance review (~350 tokens equivalent)
  const orchestrationOverheadTokens = ORCHESTRATION_TOKENS;
  // Estimate direct work size: prompt tokens + expected output tokens heuristic
  const bulkCue = /全量|批量|重构|重写|翻译|汇总|对比|分析|生成.*(?:CSS|HTML|测试|文档|脚本|表格)|多文件|完整代码/i.test(prompt);
  const estimatedOutputTokens = bulkCue ? 900 : hasRefs ? 600 : Math.max(120, Math.round(metrics.estimatedTokens * 1.4));
  const estimatedDirectTokens = metrics.estimatedTokens + estimatedOutputTokens;

  if (roiThreshold === 'aggressive') {
    const devCue = /读|查|文件|脚本|代码|测试|函数|接口|改|写|分析|总结|整理|翻译|对比/i.test(prompt);
    if (!hasRefs && !bulkCue && !devCue && metrics.chars < 35) {
      return {
        shouldDelegate: false,
        verdict: 'SELF_HANDLE',
        reason: `极短交互（${metrics.chars} 字），由 ${masterName} 直接回复`,
        estimatedOrchestrationTokens: orchestrationOverheadTokens,
        estimatedDirectTokens,
      };
    }
    return {
      shouldDelegate: true,
      verdict: 'DELEGATE',
      reason: `激进外包策略（保 ${masterName} 额度）：直接下派子代理`,
      estimatedOrchestrationTokens: orchestrationOverheadTokens,
      estimatedDirectTokens,
    };
  }

  if (roiThreshold === 'coarse') {
    if (!hasRefs && !bulkCue && metrics.chars < 15) {
      return {
        shouldDelegate: false,
        verdict: 'SELF_HANDLE',
        reason: `极短消息（${metrics.chars} 字），由 ${masterName} 直接处理`,
        estimatedOrchestrationTokens: orchestrationOverheadTokens,
        estimatedDirectTokens,
      };
    }
    return {
      shouldDelegate: true,
      verdict: 'DELEGATE',
      reason: `粗粒度反向外包（${masterName} 主控）：整包下派避免拆碎`,
      estimatedOrchestrationTokens: orchestrationOverheadTokens,
      estimatedDirectTokens,
    };
  }

  if (!hasRefs && !bulkCue && metrics.chars < 160 && estimatedDirectTokens < orchestrationOverheadTokens * 1.15) {
    return {
      shouldDelegate: false,
      verdict: 'SELF_HANDLE',
      reason: `任务体量极小（${metrics.chars} 字，估算直接完成 ~${estimatedDirectTokens} tok < 下派编排开销 ~${orchestrationOverheadTokens} tok），建议 ${masterName} 直接完成`,
      estimatedOrchestrationTokens: orchestrationOverheadTokens,
      estimatedDirectTokens,
    };
  }

  return {
    shouldDelegate: true,
    verdict: 'DELEGATE',
    reason: `估算收益大于编排成本（工作量 ~${estimatedDirectTokens} tok vs 编排 ~${orchestrationOverheadTokens} tok）`,
    estimatedOrchestrationTokens: orchestrationOverheadTokens,
    estimatedDirectTokens,
  };
}

const roundCredits = (value) => Number(value.toFixed(4));
const roundPct = (value) => Number(value.toFixed(2));
const tokens = (value) => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

function createEmptyWasteByChannel() {
  return {
    codex: { calls: 0, tokens: 0, quotaDeltaPct: 0 },
    codebuddy: { calls: 0, tokens: 0, credits: 0 },
    free: { calls: 0, tokens: 0 },
    account: { calls: 0, tokens: 0 },
  };
}

export function formatChannelWasteSummary(wastedByChannel) {
  if (!wastedByChannel || typeof wastedByChannel !== 'object') return '';
  const parts = [];
  const cx = wastedByChannel.codex;
  if (cx && (cx.calls > 0 || cx.quotaDeltaPct > 0)) {
    const pctPart = cx.quotaDeltaPct > 0 ? ` 5h -${roundPct(cx.quotaDeltaPct)}%` : '';
    parts.push(`Codex${pctPart} (${cx.calls}次)`);
  }
  const cb = wastedByChannel.codebuddy;
  if (cb && (cb.calls > 0 || cb.credits > 0)) {
    parts.push(`CB ${roundCredits(cb.credits)}积分 (${cb.calls}次)`);
  }
  const fr = wastedByChannel.free;
  if (fr && fr.calls > 0) {
    parts.push(`免费池 ${fr.calls}次(仅耗时)`);
  }
  const ac = wastedByChannel.account;
  if (ac && ac.calls > 0) {
    parts.push(`MiniMax账号 ${ac.calls}次`);
  }
  return parts.join(' · ');
}

function attemptCost(attempt) {
  const { channel, route, free, multiplier, realUsage } = attempt;
  const input = tokens(realUsage?.inputTokens ?? attempt.inputTokens);
  const rawCached = tokens(realUsage?.cachedInputTokens ?? attempt.cachedInputTokens);
  const cachedInput = input > 0 ? Math.min(input, rawCached) : rawCached;
  const uncachedInput = Math.max(0, input - cachedInput);
  const output = tokens(realUsage?.outputTokens ?? attempt.outputTokens);
  const total = tokens(realUsage?.totalTokens) || input + output;
  // Strip repeated cached prompt inflation when estimating equivalent Antigravity work volume.
  const effectiveTotal = total > 0
    ? (uncachedInput + Math.round(cachedInput * CACHED_INPUT_WEIGHT) + output)
    : 0;
  const actual = realUsage?.actualCredits ?? attempt.actualCredits;
  const delta = realUsage?.primaryQuotaDeltaPct ?? attempt.primaryQuotaDeltaPct;
  const quotaDeltaPct = Number.isFinite(delta) ? Math.max(0, Number(delta)) : 0;
  let billingType = 'unknown';
  let costChannel = 'unknown';
  let credits = 0;
  let label = '费用未知';
  if (channel === 'codex' || route?.startsWith('codex/')) {
    billingType = 'subscription';
    costChannel = 'codex';
    label = Number.isFinite(delta) ? `Codex 订阅 (5h -${delta}%)` : 'Codex 订阅';
  } else if (channel === 'ofm-minimax' || route?.startsWith('minimax/')) {
    billingType = 'account';
    costChannel = 'account';
    label = 'MiniMax 账号';
  } else if (channel === 'free-api' || route?.startsWith('free-api/')) {
    billingType = costChannel = isFreeApiRoute(route) ? 'free' : 'account';
    label = billingType === 'free' ? '免费 ¥0' : '第三方API·费用自理';
  } else if (free === true ||
             channel === 'ofm-kilo' || channel === 'ofm-eac' || route === 'codebuddy/hy4flash-free') {
    billingType = 'free';
    costChannel = 'free';
    label = '免费 ¥0';
  } else if (Number.isFinite(actual)) {
    billingType = 'credits';
    costChannel = 'codebuddy';
    credits = actual;
    label = `${credits} 积分`;
  } else if (Number.isFinite(multiplier) && multiplier > 0) {
    billingType = 'credits';
    costChannel = 'codebuddy';
    credits = roundCredits(multiplier * total / 10_000);
    label = total ? `×${multiplier} (~${credits} 积分)` : `×${multiplier} (用量未知)`;
  }
  return {
    input,
    cachedInput,
    uncachedInput,
    output,
    total,
    effectiveTotal,
    billingType,
    costChannel,
    credits,
    quotaDeltaPct,
    label,
  };
}

// 逐次按渠道分账计费。只用成功那次的去水分有效工作量估算 AG 收益；子代理失败损耗按渠道单独记账，不与 AG 净省混扣。
export function computeRunSavings(options = {}) {
  const { route = '', ok = false, attempts = [], inputChars = 0, outputChars = 0 } = options;
  const costs = (attempts.length ? attempts : [options]).map(attemptCost);
  const last = costs.at(-1);
  const failed = ok ? costs.slice(0, -1) : costs;
  const sum = (rows, key) => rows.reduce((acc, row) => acc + row[key], 0);
  const labels = (rows) => rows.map((row) => row.label).join(' + ');

  const rawFailedTokens = sum(failed, 'total');
  const fallbackWastedTokens = !ok && rawFailedTokens === 0 ? tokens(options.wastedTokens) : 0;
  const wastedTokens = rawFailedTokens || fallbackWastedTokens;
  const wastedCredits = roundCredits(sum(failed, 'credits'));
  const wastedQuotaPct = roundPct(sum(failed, 'quotaDeltaPct'));
  const wastedByChannel = createEmptyWasteByChannel();
  for (let i = 0; i < failed.length; i++) {
    const row = failed[i];
    const rowTokens = row.total || (i === 0 ? fallbackWastedTokens : 0);
    if (row.costChannel === 'codex') {
      wastedByChannel.codex.calls += 1;
      wastedByChannel.codex.tokens += rowTokens;
      wastedByChannel.codex.quotaDeltaPct = roundPct(wastedByChannel.codex.quotaDeltaPct + row.quotaDeltaPct);
    } else if (row.costChannel === 'codebuddy') {
      wastedByChannel.codebuddy.calls += 1;
      wastedByChannel.codebuddy.tokens += rowTokens;
      wastedByChannel.codebuddy.credits = roundCredits(wastedByChannel.codebuddy.credits + row.credits);
    } else if (row.costChannel === 'free') {
      wastedByChannel.free.calls += 1;
      wastedByChannel.free.tokens += rowTokens;
    } else if (row.costChannel === 'account') {
      wastedByChannel.account.calls += 1;
      wastedByChannel.account.tokens += rowTokens;
    }
  }

  const billingType = last.billingType;
  const subagentTokens = sum(costs, 'total');
  const cachedInputTokens = sum(costs, 'cachedInput');
  const uncachedInputTokens = sum(costs, 'uncachedInput');
  // 无计量时仅估算成功交付的等价工作量，不把字符估算写成实际消耗。
  const estimatedOutput = last.total ? last.output : Math.ceil(Math.max(0, outputChars) / 2.2);
  const effectiveWorkTokens = ok
    ? last.effectiveTotal || (
        estimatePromptMetrics('a'.repeat(Math.max(0, inputChars))).estimatedTokens + estimatedOutput
      )
    : 0;
  const savedAgTokens = Math.round(effectiveWorkTokens * 1.15);
  // 主 Agent 实际承担的编排开销：首轮 350 tok，每次失败接力额外 150 tok；子代理自身损耗按渠道独立记账。
  const orchestrationCostTokens = ok
    ? ORCHESTRATION_TOKENS + failed.length * RETRY_ORCHESTRATION_TOKENS
    : ORCHESTRATION_TOKENS + Math.max(0, failed.length - 1) * RETRY_ORCHESTRATION_TOKENS;
  const netSavedAgTokens = ok ? Math.max(0, savedAgTokens - orchestrationCostTokens) : 0;
  const agOrchestrationLossTokens = ok ? 0 : orchestrationCostTokens;
  const savedAgTurns = netSavedAgTokens > 0 ? Math.max(1, Math.min(6, Math.ceil(estimatedOutput / 650))) : 0;
  const wastedChannelSummary = formatChannelWasteSummary(wastedByChannel);

  return {
    route,
    billingType,
    isFree: costs.every((row) => row.billingType === 'free'),
    subagentTokens,
    inputTokens: sum(costs, 'input'),
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens: sum(costs, 'output'),
    effectiveWorkTokens,
    subagentCredits: roundCredits(sum(costs, 'credits')),
    subagentQuotaDeltaPct: roundPct(sum(costs, 'quotaDeltaPct')),
    subagentCostLabel: labels(costs),
    wastedTokens,
    wastedCredits,
    wastedQuotaPct,
    wastedByChannel,
    wastedChannelSummary,
    wastedLabel: labels(failed),
    savedAgTokens,
    netSavedAgTokens,
    orchestrationCostTokens,
    agOrchestrationLossTokens,
    savedAgTurns,
    savedAgCreditsEquiv: Number((netSavedAgTokens / 10_000).toFixed(3)),
  };
}

/**
 * Strip CodeBuddy's bloated conversation history / system-reminder / reasoning arrays
 * and extract ONLY the clean final assistant text into `answer.md` (Hidden Issue A).
 */
export function extractCleanCodeBuddyAnswer(resultJsonPath, answerOutPath = null) {
  if (!resultJsonPath || !fs.existsSync(resultJsonPath)) return { text: '', usage: null, answerPath: null };
  const raw = fs.readFileSync(resultJsonPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Also support NDJSON stream-json logs by parsing line-by-line
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{'));
    const objs = [];
    for (const l of lines) {
      try { objs.push(JSON.parse(l)); } catch {}
    }
    if (objs.length === 0) return { text: raw.trim(), usage: null, answerPath: null };
    parsed = objs;
  }

  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const resultEntry = [...entries].reverse().find((e) => e?.type === 'result');
  let text = '';
  if (typeof resultEntry?.result === 'string' && resultEntry.result.trim()) {
    text = resultEntry.result.trim();
  } else {
    const assistantMsg = [...entries].reverse().find((e) => e?.type === 'message' && e?.role === 'assistant');
    if (assistantMsg && Array.isArray(assistantMsg.content)) {
      text = assistantMsg.content
        .filter((c) => c && (c.type === 'output_text' || c.type === 'text' || typeof c.text === 'string'))
        .map((c) => c.text || '')
        .join('\n')
        .trim();
    }
  }

  const usage = resultEntry?.usage
    ? {
        inputTokens: resultEntry.usage.input_tokens || 0,
        outputTokens: resultEntry.usage.output_tokens || 0,
      }
    : null;

  let writtenPath = null;
  if (answerOutPath && text) {
    fs.mkdirSync(path.dirname(answerOutPath), { recursive: true });
    fs.writeFileSync(answerOutPath, `${text}\n`, 'utf8');
    writtenPath = answerOutPath;
  }

  return { text, usage, answerPath: writtenPath };
}

/**
 * Fixed lightweight delivery ticket format — Nagi Ticket v1 (Item #11).
 * Machine-parseable & human-scannable under weak acceptance (no heavy SHA-256 contracts).
 */
export function formatDeliveryTicket({
  ticketId = `T-${Date.now().toString(36).toUpperCase()}`,
  status = 'OK', // 'OK' | 'PARTIAL' | 'FAIL' | 'SELF_HANDLE'
  hitRoute = null,
  durationMs = 0,
  fallbackCount = 0,
  savings = null,
  touchedFiles = [],
  answerPath = null,
  summary = '',
  risks = '无',
  attempts = [],
  threadId = null,
} = {}) {
  const sec = (Number(durationMs || 0) / 1000).toFixed(1);
  const cleanSummary = String(summary || '')
    .replace(/\r?\n+/g, ' ')
    .trim()
    .slice(0, 260) || (status === 'OK' ? '已完成交付，详见正文输出' : '未返回有效内容');
  const outputs = [];
  if (Array.isArray(touchedFiles) && touchedFiles.length > 0) {
    outputs.push(`修改文件: ${touchedFiles.slice(0, 8).join(', ')}${touchedFiles.length > 8 ? ` 等${touchedFiles.length}个` : ''}`);
  }
  if (answerPath) outputs.push(`正文: ${answerPath}`);
  const outputStr = outputs.length > 0 ? outputs.join(' ｜ ') : '无文件改动';

  let usageLine = '-';
  if (savings && status === 'OK') {
    const cacheNote = savings.cachedInputTokens > 0 ? `，含缓存 ${savings.cachedInputTokens} 已10%折算` : '';
    usageLine = `子代理 ${savings.subagentCostLabel} (${savings.subagentTokens} tok${cacheNote}) ｜ 净省 AG ${savings.netSavedAgTokens} tok (~${savings.savedAgTurns} 轮)`;
    if (fallbackCount || savings.wastedTokens || savings.wastedChannelSummary) {
      const wasteDesc = savings.wastedChannelSummary || `${savings.wastedTokens} tok`;
      usageLine += `，含子代理重试损耗 ${wasteDesc}`;
    }
  } else if (savings && (status === 'FAIL' || status === 'PARTIAL')) {
    const wasteDesc = savings.wastedChannelSummary || savings.wastedLabel || savings.subagentCostLabel;
    const agLoss = savings.agOrchestrationLossTokens ?? ORCHESTRATION_TOKENS;
    usageLine = `⚠️ 子代理损耗 ${wasteDesc} (${savings.wastedTokens} tok) ｜ AG 编排损耗 ${agLoss} tok（净省 0）`;
  }
  const resumeId = threadId || attempts.at(-1)?.threadId;
  if (resumeId && (status === 'FAIL' || status === 'PARTIAL')) {
    risks = [risks !== '无' && risks, `可用 --resume ${resumeId} 续接`].filter(Boolean).join('，');
  }

  const ticket = {
    schema: 'nagi-ticket/v1',
    ticketId,
    status,
    route: hitRoute || 'none',
    durationSec: Number(sec),
    fallbackCount,
    usage: savings || null,
    outputs: { touchedFiles, answerPath },
    summary: cleanSummary,
    risks: risks || '无',
    attemptsCount: attempts.length,
  };

  const markdown = [
    `[NAGI-TICKET v1 · ${ticketId}]`,
    `- 状态: ${status}`,
    `- 路线: ${hitRoute || '无'} (${sec}s${fallbackCount > 0 ? `，自动接力 ${fallbackCount} 次` : ''})`,
    `- 用量: ${usageLine}`,
    `- 产出: ${outputStr}`,
    `- 摘要: ${cleanSummary}`,
    `- 风险: ${risks || '无'}`,
  ].join('\n');

  return { ticket, markdown };
}
