import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_TEAM_MD_PATH,
  DEFAULT_USAGE_LEDGER_PATH,
  TIMEOUT_PRESETS,
  evaluateQuotaPolicy,
  createDefaultCodexPolicy,
  isModelActive,
  isSameOriginAsMaster,
  resolveTaskBudgetMode,
  loadConfig,
  loadUsageLedger,
  recordUsageEvent,
  mutateConfigLocked,
  saveConfig,
} from './lib/config-store.mjs';
import {
  DEFAULT_HEALTH_PATH,
  DEFAULT_RUNTIME_DIR,
  getRouteCooldown,
  hasCodexProgress,
  loadHealth,
  orderRoutesByHealth,
  recordRouteFailure,
  recordRouteSuccess,
  updateHealthLocked,
  withJsonFileLock,
} from './lib/resilience.mjs';
import {
  createActiveRun,
  deriveTaskLabel,
  listActiveRuns,
  loadDispatchTraces,
  recordDispatchTrace,
} from './lib/run-tracker.mjs';
import {
  createDefaultRoutingPolicy,
  filterRoutesByStickyAvoidance,
  matchTaskRouteHint,
} from './lib/route-learning.mjs';
import {
  computeRunSavings,
  evaluateDelegationRoi,
  expandCompactTaskPrompt,
  extractCleanCodeBuddyAnswer,
  formatDeliveryTicket,
} from './lib/ticket-engine.mjs';

import { collectAllQuotas } from './lib/quota-probe.mjs';
import { dispatchOpenAiCompat } from './lib/openai-compat-dispatch.mjs';
import { redactText, restoreText, shouldRedactChannel } from './lib/redactor.mjs';
import { snapshotScopedFiles, snapshotDirectoryState, assessWriteChanges, withTextOnlyNotice } from './lib/task-envelope.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function spawnNodeAsync(args, { cwd, env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const baseEnv = env || process.env;
    const alreadySub = baseEnv.NAGI_IS_SUBAGENT === '1';
    const prevDepth = Math.max(0, Number.parseInt(baseEnv.NAGI_SUBAGENT_DEPTH || '0', 10) || 0);
    const subagentDepth = alreadySub ? Math.max(1, prevDepth) : prevDepth + 1;
    const child = spawn(process.execPath, args, {
      cwd: cwd || process.cwd(),
      env: {
        ...baseEnv,
        NAGI_IS_SUBAGENT: '1',
        NAGI_SUBAGENT_DEPTH: String(subagentDepth),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      if (stdout.length < 12000) stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      if (stderr.length < 12000) stderr += c.slice(0, 12000 - stderr.length);
    });
    child.on('error', (err) => {
      resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr, durationMs: Date.now() - started });
    });
  });
}

function readAttemptStatus(attemptDir, res) {
  try {
    const status = JSON.parse(fs.readFileSync(path.join(attemptDir, 'status.json'), 'utf8'));
    if (status?.state || status?.errorCategory) return status;
  } catch {}
  if (!res.exitCode) return {};
  // Skip Node's source location, code excerpt and stack frames for uncaught errors.
  const lines = res.stderr.split(/\r?\n/).map((s) => s.trim()).filter((s) =>
    s && !/^(?:at |node:|file:\/\/|Node\.js |throw |\^+|\[Nagi )|:\d+(?::\d+)?$/.test(s));
  const message = lines.find((s) => /^\w*Error(?: \[.*?\])?:/.test(s)) || lines[0] || '';
  const preflight = [2, 4, 5].includes(res.exitCode) ||
    /SyntaxError|ERR_INVALID_PACKAGE_CONFIG|Cannot find package|invalid (?:package|bin)|package\.json.*\bbin\b|JSON\.parse/i.test(message) ||
    /ENOENT|EACCES|EPERM|EEXIST|ENOTDIR|MODULE_NOT_FOUND|ERR_PARSE_ARGS|Cannot find module|Unknown option|必填参数|--allow-scope|文件派单需要|日志目录|未找到 Codex CLI|无法读取团队配置|任务卡为空|等待时间须|单尝试上限|网关.*未启动|无法安全传递/i.test(message);
  return {
    errorCategory: res.exitCode === 124 ? 'timed-out' : res.exitCode === 130 ? 'cancelled'
      : preflight ? 'preflight-error' : 'process-error',
    errorMessage: message,
  };
}

function detectChannelForRoute(routeId) {
  if (routeId.startsWith('free-api/')) return 'free-api';
  if (routeId.startsWith('codex/')) return 'codex';
  if (routeId.startsWith('codebuddy/')) return 'codebuddy';
  if (routeId.startsWith('minimax/')) return 'ofm-minimax';
  if (routeId.startsWith('our-free-model/')) return 'ofm';
  return 'ofm';
}

export function ofmAttemptUsage(status) {
  return {
    inputTokens: status.usage?.inputTokens || 0,
    cachedInputTokens: status.usage?.cachedInputTokens ?? 0,
    outputTokens: status.usage?.outputTokens || 0,
  };
}

async function defaultExecuteSingleRoute({
  routeId,
  provider,
  signal,
  promptText,
  taskFilePath,
  attemptDir,
  mode,
  scope,
  timeouts,
  reasoningEffort,
  serviceTier,
  maxExtensions,
  resumeThreadId,
  healthPath,
  taskType,
  cwd,
  env,
}) {
  const channel = detectChannelForRoute(routeId);
  if (channel !== 'codebuddy') {
    fs.mkdirSync(attemptDir, { recursive: true });
  } else {
    fs.mkdirSync(path.dirname(attemptDir), { recursive: true });
  }
  const to = timeouts || TIMEOUT_PRESETS.coding;
  const startedMs = Date.now();

  if (channel === 'free-api') {
    const result = await dispatchOpenAiCompat({
      provider, modelId: provider.modelId, prompt: promptText, signal,
      timeoutMs: Math.min(45000, to.totalSeconds * 1000 || 45000),
    });
    return {
      ...result, model: provider.modelId, realUsage: result.usage, durationMs: Date.now() - startedMs,
      state: result.ok ? 'completed' : result.errorCategory === 'timeout' ? 'timed-out' : 'failed',
    };
  }

  if (channel === 'codex') {
    const model = routeId.slice('codex/'.length);
    const args = [
      path.join(__dirname, 'codex-dispatch.mjs'),
      '--task', taskFilePath,
      '--model', model,
      '--sandbox', mode === 'rw' ? 'workspace-write' : 'read-only',
      '--reasoning-effort', reasoningEffort || 'high',
      '--service-tier', serviceTier || 'default',
      '--first-seconds', String(to.firstSeconds || 120),
      '--idle-seconds', String(to.idleSeconds || 300),
      '--timeout-seconds', String(to.totalSeconds || 900),
      '--max-extensions', String(Number.isInteger(maxExtensions) ? maxExtensions : 5),
      '--no-restore',
      '--out-dir', attemptDir,
      '--ignore-config',
      '--ignore-cooldown',
    ];
    if (cwd) args.push('--cwd', cwd);
    if (taskType) args.push('--task-type', taskType);
    if (resumeThreadId) args.push('--resume', String(resumeThreadId));
    for (const f of scope || []) args.push('--lock-file', f);
    args.push('--health-file', path.resolve(healthPath));
    const res = await spawnNodeAsync(args, { cwd, env });
    const status = readAttemptStatus(attemptDir, res);
    let content = '';
    for (const name of ['reply.txt', 'reply-1.txt']) {
      try { content = fs.readFileSync(path.join(attemptDir, name), 'utf8').trim(); } catch {}
      if (content) break;
    }
    const ok = res.exitCode === 0 && status.state === 'completed' && Boolean(content);
    return {
      ok,
      route: routeId,
      channel: 'codex',
      model,
      exitCode: res.exitCode,
      state: status.state || 'failed',
      errorCategory: status.state === 'completed' && !content ? 'result-contract-error'
        : ok ? null : (status.errorCategory || (res.exitCode === 124 ? 'timed-out' : res.exitCode === 130 ? 'cancelled' : 'process-error')),
      threadId: status.threadId || null,
      turnStartedMs: status.turnStartedMs ?? null,
      hasOutputOrTool: status.hasOutputOrTool,
      errorMessage: status.errorMessage,
      firstEventMs: status.firstEventMs ?? null,
      relayBlocked: status.relayBlocked || null,
      writeChangeStatus: status.writeChangeStatus || null,
      realUsage: status.realUsage || null,
      durationMs: status.durationMs || res.durationMs || Date.now() - startedMs,
      firstOutputMs: status.firstOutputMs ?? status.firstEventMs ?? null,
      content,
      touchedFiles: status.touchedFiles || [],
      inputTokens: status.realUsage?.inputTokens ?? status.usage?.input_tokens ?? 0,
      cachedInputTokens: status.realUsage?.cachedInputTokens ?? status.usage?.cached_input_tokens ?? 0,
      outputTokens: status.realUsage?.outputTokens ?? status.usage?.output_tokens ?? 0,
      graceExtended: Boolean(status.graceExtended),
    };
  }

  if (channel === 'codebuddy') {
    const model = routeId.slice('codebuddy/'.length);
    const override = env.NAGI_CB_MAX_TURNS?.trim();
    const maxTurns = /^[1-9]\d*$/.test(override) && Number.isSafeInteger(Number(override))
      ? override : mode === 'rw' ? '24' : '2';
    const args = [
      path.join(__dirname, 'codebuddy-text.cjs'),
      '--task', taskFilePath,
      '--model', model,
      '--stream',
      '--no-restore',
      '--max-turns', maxTurns,
      '--idle-seconds', String(to.idleSeconds || 90),
      '--timeout-seconds', String(to.totalSeconds || 300),
      '--out-dir', attemptDir,
      '--ignore-config',
      '--ignore-cooldown',
    ];
    args.push('--health-file', path.resolve(healthPath));
    if (mode === 'rw') {
      // An unscoped staged task must keep input read-only even via the unified entry.
      const staged = !scope?.length && ['input', 'output'].every((name) =>
        fs.lstatSync(path.join(cwd, name), { throwIfNoEntry: false })?.isDirectory());
      args.push(staged ? '--workspace-files' : '--workspace-rw');
      for (const f of scope || []) args.push('--allow-scope', f);
    }
    if (taskType) args.push('--task-type', taskType);
    for (const f of scope || []) args.push('--lock-file', f);
    const res = await spawnNodeAsync(args, { cwd, env });
    const status = readAttemptStatus(attemptDir, res);
    const clean = extractCleanCodeBuddyAnswer(path.join(attemptDir, 'result.json'), path.join(attemptDir, 'answer.md'));
    const ok = res.exitCode === 0 && status.state === 'exited' && Boolean(status.hasFinalResult && clean.text);
    return {
      ok,
      route: routeId,
      channel: 'codebuddy',
      errorMessage: status.errorMessage,
      model,
      exitCode: res.exitCode,
      state: status.state || (ok ? 'completed' : 'failed'),
      errorCategory: ok ? null : (status.errorCategory || (res.exitCode === 124 ? 'timed-out' : res.exitCode === 130 ? 'cancelled' : 'process-error')),
      durationMs: res.durationMs || Date.now() - startedMs,
      firstOutputMs: status.firstOutputMs ?? null,
      content: clean.text,
      touchedFiles: status.touchedFiles || [],
      inputTokens: status.inputTokens ?? clean.usage?.inputTokens ?? 0,
      cachedInputTokens: status.cachedInputTokens ?? 0,
      outputTokens: status.outputTokens ?? clean.usage?.outputTokens ?? 0,
      actualCredits: status.actualCredits ?? null,
      writeChangeStatus: status.writeChangeStatus || null,
      graceExtended: Boolean(status.graceExtended),
    };
  }

  // OFM / MiniMax route
  const args = [
    path.join(__dirname, 'ofm-dispatch.mjs'),
    '--task', taskFilePath,
    '--model', routeId,
    '--first-seconds', String(to.firstSeconds || 30),
    '--idle-seconds', String(to.idleSeconds || 45),
    '--attempt-seconds', String(to.totalSeconds || 180),
    '--health-file', path.resolve(healthPath),
    '--no-restore',
    '--out-dir', attemptDir,
    '--ignore-config',
    '--ignore-cooldown',
  ];
  if (taskType) args.push('--task-type', taskType);
  const res = await spawnNodeAsync(args, { cwd, env });
  const status = readAttemptStatus(attemptDir, res);
  const replyPath = path.join(attemptDir, status.state === 'partial' ? `reply-${status.attemptCount || 1}.txt` : 'reply.txt');
  const content = fs.existsSync(replyPath) ? fs.readFileSync(replyPath, 'utf8').trim() : '';
  const ok = res.exitCode === 0 && status.state === 'completed' && Boolean(content);
  return {
    ok,
    route: routeId,
    channel: detectChannelForRoute(routeId),
    errorMessage: status.errorMessage,
    model: routeId.replace(/^our-free-model\//, ''),
    exitCode: res.exitCode,
    state: status.state || (ok ? 'completed' : 'failed'),
    errorCategory: ok ? null : (status.errorCategory || (res.exitCode === 124 ? 'timed-out' : res.exitCode === 130 ? 'cancelled' : 'process-error')),
    durationMs: status.durationMs || res.durationMs || Date.now() - startedMs,
    firstOutputMs: status.firstTextMs ?? status.firstModelOutputMs ?? null,
    content,
    touchedFiles: [],
    ...ofmAttemptUsage(status),
    graceExtended: Boolean(status.graceExtended),
  };
}

export function finalizeDrainIfIdle({
  configPath = DEFAULT_CONFIG_PATH,
  teamMdPath = DEFAULT_TEAM_MD_PATH,
  runtimeDir = DEFAULT_RUNTIME_DIR,
} = {}) {
  try {
    let finalized = false;
    mutateConfigLocked(
      (cfg) => {
        if (!cfg?.draining) return false;
        const remaining = listActiveRuns(runtimeDir);
        if (remaining.length > 0) return false;
        cfg.enabled = false;
        cfg.draining = false;
        finalized = true;
        return cfg;
      },
      { configPath, teamMdPath, syncMarkdown: true },
    );
    return finalized;
  } catch {
    return false;
  }
}

/**
 * Unified Cross-Channel Dispatcher (Items #3, #4, #5, #6, #7, #9, #10, #11)
 */
export function resolveResumeContext(resumeFromRunId, runtimeDir = DEFAULT_RUNTIME_DIR) {
  const id = String(resumeFromRunId || '').trim();
  if (!id || !/^[A-Za-z0-9._-]{3,80}$/.test(id) || id.includes('..')) {
    throw new Error(`无效的 resumeFromRunId：${resumeFromRunId}`);
  }
  const traces = loadDispatchTraces(runtimeDir, 50);
  const trace = traces.find((t) => t.runId === id) || null;
  const runDir = trace?.outDir || path.join(runtimeDir, 'runs', id);

  let threadId = trace?.threadId || null;
  let route = null;
  if (!threadId && Array.isArray(trace?.attempts)) {
    const withThread = [...trace.attempts].reverse().find((a) => a?.threadId);
    if (withThread) {
      threadId = withThread.threadId;
      route = withThread.route || null;
    }
  }
  if (!route && Array.isArray(trace?.attempts) && trace.attempts.length > 0) {
    route = trace.attempts.at(-1)?.route || null;
  }
  if (!route && trace?.hitRoute && trace.hitRoute !== 'none') {
    route = trace.hitRoute;
  }

  // Fallback: inspect persisted ticket.json and attempt-*/status.json on disk
  if (fs.existsSync(runDir)) {
    if (!threadId || !route) {
      try {
        const dirs = fs
          .readdirSync(runDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^attempt-\d+$/.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => Number(b.slice(8)) - Number(a.slice(8)));
        for (const d of dirs) {
          const sp = path.join(runDir, d, 'status.json');
          if (!fs.existsSync(sp)) continue;
          try {
            const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
            if (!threadId && st?.threadId) threadId = st.threadId;
            if (!route && st?.route) route = st.route;
            if (!route && st?.model && st?.channel) route = `${st.channel}/${st.model}`;
            if (threadId && route) break;
          } catch {}
        }
      } catch {}
    }
    if (!route) {
      try {
        const tp = path.join(runDir, 'ticket.json');
        if (fs.existsSync(tp)) {
          const tk = JSON.parse(fs.readFileSync(tp, 'utf8'));
          if (tk?.route && tk.route !== 'none') route = tk.route;
        }
      } catch {}
    }
  }

  if (!trace && !fs.existsSync(runDir)) {
    throw new Error(`未找到历史任务记录：${id}`);
  }

  let partialAnswer = '';
  const answerFile = path.join(runDir, 'answer.md');
  if (fs.existsSync(answerFile)) {
    try {
      partialAnswer = fs.readFileSync(answerFile, 'utf8').trim().slice(0, 4000);
    } catch {}
  }

  const isCodexNative = Boolean(threadId && (!route || String(route).startsWith('codex/')));
  return {
    runId: id,
    runDir,
    threadId: isCodexNative ? threadId : null,
    route: route || null,
    taskLabel: trace?.taskLabel || null,
    matchedTaskId: trace?.matchedTaskId || null,
    partialAnswer,
    isCodexNative,
  };
}

export async function runUnifiedDispatch({
  prompt = '',
  taskPath = null,
  goal = '',
  taskType = null,
  model = null,
  routes: explicitRoutes = null,
  mode = 'ro',
  scope = [],
  format = '',
  refs = [],
  attachments = [],
  label = null,
  outDir = null,
  cwd = process.cwd(),
  runId: requestedRunId = null,
  parentCancelPath = null,
  signal,
  injectedUpstreamContext = '',
  postExpandTransform = null,
  resumeFromRunId = null,
  force = false,
  allowPolicyOverride = false,
  allowSensitiveRefs = false,
  isHardProblem = false,
  isParallelBatch = false,
  maxRelays = 4,
  configPath = DEFAULT_CONFIG_PATH,
  teamMdPath = DEFAULT_TEAM_MD_PATH,
  healthPath = DEFAULT_HEALTH_PATH,
  ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
  runtimeDir = DEFAULT_RUNTIME_DIR,
  runnerOverride = null,
} = {}) {
  const config = loadConfig(configPath);
  if (process.env.NAGI_IS_SUBAGENT === '1' && config.selfBlock !== false) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL',
      summary: '检测到子代理进程（NAGI_IS_SUBAGENT=1），已触发防递归隔离拦截，禁止嵌套派单',
      risks: '同源递归已阻断',
    });
    return { ok: false, verdict: 'RECURSION_BLOCKED', exitCode: 4, reason: '防递归隔离已拦截', ticket, ticketMarkdown: markdown };
  }
  if (!config.enabled) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL',
      summary: '多 Agent 协作总开关已关闭，请由 Antigravity 独立完成',
      risks: '总开关关闭',
    });
    return { ok: false, verdict: 'BLOCKED', exitCode: 4, reason: '总开关已关闭', ticket, ticketMarkdown: markdown };
  }
  if (config.draining) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL',
      summary: 'Nagi Team 正处于优雅停机阶段（等待现有子任务收尾），暂停接收新派单',
      risks: '优雅停机中',
    });
    return { ok: false, verdict: 'BLOCKED', exitCode: 4, reason: '优雅停机中', ticket, ticketMarkdown: markdown };
  }

  let resumeCtx = null;
  if (resumeFromRunId) {
    resumeCtx = resolveResumeContext(resumeFromRunId, runtimeDir);
    if (!model && resumeCtx.isCodexNative && resumeCtx.route) {
      model = resumeCtx.route;
    }
    if (!taskType && resumeCtx.matchedTaskId) {
      taskType = resumeCtx.matchedTaskId;
    }
    if (!label && resumeCtx.taskLabel) {
      label = `续跑: ${resumeCtx.taskLabel}`;
    }
    force = true;
  }

  let rawPrompt = String(prompt || '').trim();
  if (!rawPrompt && taskPath) {
    rawPrompt = fs.readFileSync(taskPath, 'utf8').trim();
  }
  if (!rawPrompt && resumeCtx) {
    rawPrompt = resumeCtx.isCodexNative
      ? '请基于上次中断前的进展继续完成剩余任务，直接给出最终结果，不要重复已完成的工作。'
      : '请基于以下上次中断前的阶段性输出继续完成剩余任务。';
  }
  if (!rawPrompt) {
    throw new Error('必须提供 prompt、taskPath 或 resumeFromRunId');
  }

  // 1. Expand compact task card & local @file references (Item #4)
  // P0-02: Only expand user's raw prompt; upstream DAG context is appended AFTER expansion
  // as pure literal text so untrusted upstream outputs can NEVER trigger @file: reads.
  const expanded = expandCompactTaskPrompt({
    prompt: rawPrompt,
    goal,
    mode,
    scope,
    format,
    refs,
    allowSensitiveRefs,
    runtimeDir,
    cwd,
  });
  const transformedExpandedText =
    typeof postExpandTransform === 'function' ? String(postExpandTransform(expanded.text)) : expanded.text;
  const resumeCarryOver =
    resumeCtx && !resumeCtx.isCodexNative && resumeCtx.partialAnswer
      ? `## 上次中断前已有阶段输出（来源 ${resumeCtx.runId}）\n\n${resumeCtx.partialAnswer}`
      : '';
  const prefixContext = [injectedUpstreamContext, resumeCarryOver]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join('\n\n---\n\n');
  const combinedExpandedText = prefixContext
    ? `${prefixContext}\n\n---\n\n${transformedExpandedText}`
    : transformedExpandedText;

  // 2. Auto-detect task category via Route Hints (Item #3)
  const routingPolicy = { ...createDefaultRoutingPolicy(), ...(config.routingPolicy || {}) };
  let matchedTask = taskType ? (config.tasks || []).find((t) => t.id === taskType) || null : null;
  let hintMatch = null;
  if (!matchedTask && routingPolicy.enableRouteHints) {
    hintMatch = matchTaskRouteHint({ prompt: rawPrompt, files: [...(scope || []), ...(refs || [])], attachments }, config);
    if (hintMatch?.taskId) {
      matchedTask = (config.tasks || []).find((t) => t.id === hintMatch.taskId) || null;
    }
  }
  const resolvedTask = matchedTask || config.tasks.find((t) => t.id === 'standard-code') || config.tasks[0] || null;
  const effectiveTaskId = resolvedTask?.id || null;

  // 3. ROI Delegation Gate (Item #10)
  const roi = evaluateDelegationRoi({
    prompt: rawPrompt,
    taskId: effectiveTaskId,
    explicitModel: model || (explicitRoutes && explicitRoutes[0]) || null,
    forceDelegate: force,
    isHardProblem,
    isParallelBatch,
    attachments,
    refs: expanded.resolvedRefs,
    mode,
    scope,
    roiThreshold: config.roiThreshold || 'balanced',
    masterChannel: config.masterChannel || 'antigravity',
  });
  if (!roi.shouldDelegate) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'SELF_HANDLE',
      summary: roi.reason,
      risks: '无（按 ROI 策略交由当前主控直接完成更省时省 Token）',
    });
    return {
      ok: true,
      verdict: 'SELF_HANDLE',
      exitCode: 0,
      roi,
      ticket,
      ticketMarkdown: markdown,
    };
  }

  // 4. Resolve full multi-channel candidate chain (Item #9)
  const health = loadHealth(healthPath);
  const ledger = loadUsageLedger(ledgerPath);
  const quotas = await collectAllQuotas({ config, runtimeDir, healthPath, ledgerPath, activeProbe: false });
  const quotaState = evaluateQuotaPolicy(config, { ledger, quotas });
  const { effectiveMode: budgetMode } = resolveTaskBudgetMode(config, resolvedTask, { quotaState });
  const hasRoutes = Array.isArray(explicitRoutes) && explicitRoutes.length > 0;
  const requested = hasRoutes ? explicitRoutes : [model, ...(resolvedTask?.chain || [])].filter(Boolean);
  const overridden = [];
  let candidateChain = [...new Set(requested)].filter((routeId) => {
    if (routeId.startsWith('free-api/') && (mode !== 'ro' || !config.models.some(m => m.id === routeId))) return false;
    const policy = isModelActive(config, routeId, { budgetMode, allowUnknown: false });
    if (policy.active) return true;
    if (allowPolicyOverride !== true) return false;
    overridden.push(`${routeId}（${policy.reason}）`);
    return true;
  });
  // 显式指定的主模型被策略拒绝时，不擅自改派其他模型。
  if (!hasRoutes && model && !candidateChain.includes(model)) candidateChain = [];

  // Filter rw mode: OFM models are text-only; keep Codex/CodeBuddy ahead or skip OFM if rw requires file edits
  if (mode === 'rw') {
    const writable = candidateChain.filter((r) => r.startsWith('codex/') || r.startsWith('codebuddy/'));
    candidateChain = writable;
  }

  // Demote same-origin subagent routes when masterChannel != antigravity (unless user explicitly requested a model/routes)
  if (!model && !hasRoutes && config.masterChannel && config.masterChannel !== 'antigravity') {
    const modelMap = new Map((config.models || []).map((m) => [m.id, m]));
    const nonSame = candidateChain.filter((r) => !isSameOriginAsMaster(config.masterChannel, r, modelMap.get(r)));
    const same = candidateChain.filter((r) => isSameOriginAsMaster(config.masterChannel, r, modelMap.get(r)));
    candidateChain = [...nonSame, ...same];
  }

  // The general sorter revives the earliest cooling route. Never revive direct HTTP routes.
  candidateChain = candidateChain.filter(id => !id.startsWith('free-api/') || !getRouteCooldown(health, id).coolingDown);
  const ordered = orderRoutesByHealth(candidateChain, health);
  candidateChain = ordered.active;

  let stickySkipped = [];
  if (routingPolicy.enableStickyAvoidance && candidateChain.length > 0) {
    const stickyRes = filterRoutesByStickyAvoidance(candidateChain, {
      taskScope: effectiveTaskId,
      policy: routingPolicy,
      filePath: path.join(runtimeDir, 'session-avoidance.json'),
    });
    candidateChain = stickyRes.active;
    stickySkipped = stickyRes.avoided.map((a) => a.route);
  }

  const attemptLimit = Math.min(candidateChain.length, Math.max(1, maxRelays));
  if (candidateChain.length === 0) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL',
      summary: '当前策略下无可用子模型（全部停用或冷却中），建议由 Antigravity 独立执行',
      risks: '无可用候选路线',
    });
    return { ok: false, verdict: 'NO_ROUTE', exitCode: 4, ticket, ticketMarkdown: markdown };
  }

  const normRefSpec = (spec) => {
    const raw = String(spec || '').trim();
    const m = /^(.+?)(#L\d+(?:-L?\d+)?)?$/i.exec(raw);
    if (!m) return raw;
    const resolved = path.resolve(cwd, m[1].trim());
    const normPath = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    return `${normPath}${m[2] ? m[2].toLowerCase() : ''}`;
  };
  const normRefs = [...new Set([...(refs || []), ...expanded.resolvedRefs.map((r) => r.absPath ? (r.startLine ? `${r.absPath}#L${r.startLine}-${r.endLine}` : r.absPath) : r.spec)].map(normRefSpec))].sort().join(',');
  const normScope = [...new Set((scope || []).map((s) => {
    const r = path.resolve(cwd, s);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  }))].sort().join(',');
  const taskFingerprint = crypto.createHash('sha1')
    .update([mode, process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd), rawPrompt, normScope, normRefs].join('|')).digest('hex');
  const policy = config.redactionPolicy;
  const doRedact = candidateChain.some((route) => shouldRedactChannel(policy, detectChannelForRoute(route)));
  const redact = (text) => doRedact ? redactText(text, policy) : { text, count: 0, map: {} };
  const redaction = redact(combinedExpandedText);
  const taskLabel = deriveTaskLabel(redact(goal || rawPrompt).text, label && redact(label).text);
  const runStartedAt = new Date().toISOString();
  const runStartMs = Date.now();
  const runId = requestedRunId || `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const finalOutDir = path.resolve(outDir || path.join(runtimeDir, 'runs', runId));
  // P1-06: Re-check parent batch cancellation AFTER async quota fetch and BEFORE registering activeRun
  const parentCancelled = () => signal?.aborted || (parentCancelPath && fs.existsSync(parentCancelPath));
  if (parentCancelled()) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL',
      summary: '所属 DAG 批次已取消，子任务未启动',
      risks: '批次已取消',
    });
    return { ok: false, verdict: 'CANCELLED', exitCode: 130, runId, outDir: finalOutDir, ticket, ticketMarkdown: markdown };
  }
  // 同一临界区完成查重和登记，避免两个进程同时通过检查。
  const activeRun = withJsonFileLock(path.join(runtimeDir, 'dispatch-registration'), () => {
    if (listActiveRuns(runtimeDir).some((run) => run.taskFingerprint === taskFingerprint)) return null;
    return createActiveRun({
      outDir: finalOutDir,
      runId,
      taskFingerprint,
      channel: 'unified',
      route: candidateChain[0],
      model: candidateChain[0],
      taskLabel,
      phase: `路由就绪 (${attemptLimit} 级接力)`,
      totalCandidates: attemptLimit,
    }, runtimeDir);
  });
  if (!activeRun) {
    const { ticket, markdown } = formatDeliveryTicket({
      status: 'FAIL', summary: '相同任务正在运行，已拒绝重复派发', risks: '请等待现有任务结束',
    });
    return { ok: false, verdict: 'DUPLICATE_IN_FLIGHT', exitCode: 4, ticket, ticketMarkdown: markdown };
  }
  const materializedTaskPath = path.join(finalOutDir, 'task.md');
  const attempts = [];
  const blockedChannels = new Set();
  let winner = null;
  let lastAttempt = null;
  let partialReason = '';
  const executor = runnerOverride || defaultExecuteSingleRoute;
  const timeouts = resolvedTask?.timeouts || TIMEOUT_PRESETS[resolvedTask?.timeoutPreset] || TIMEOUT_PRESETS.coding;
  const cp = { ...createDefaultCodexPolicy(), ...config.codexPolicy };
  const subagentDepth = Math.max(0, Number.parseInt(process.env.NAGI_SUBAGENT_DEPTH || '0', 10) || 0) + 1;
  const env = {
    ...process.env,
    NAGI_IS_SUBAGENT: '1',
    NAGI_SUBAGENT_DEPTH: String(subagentDepth),
    NAGI_PARENT_RUN_ID: activeRun.runId,
    NAGI_RUNTIME_DIR: path.resolve(runtimeDir),
    NAGI_TEAM_CONFIG_PATH: path.resolve(configPath),
    NAGI_USAGE_LEDGER_PATH: path.resolve(ledgerPath),
  };

  try {
    fs.mkdirSync(finalOutDir, { recursive: true });
    fs.writeFileSync(materializedTaskPath, `${redaction.text}\n`, 'utf8');
    for (let i = 0; i < candidateChain.length && attempts.length < attemptLimit; i++) {
      if (parentCancelled() || activeRun.isCancelled()) {
        lastAttempt = { ok: false, route: candidateChain[i], state: 'cancelled', errorCategory: 'cancelled', durationMs: 0, content: '' };
        break;
      }
      const routeId = candidateChain[i];
      const meta = config.models.find((m) => m.id === routeId);
      const channel = meta?.channel || detectChannelForRoute(routeId);
      if (blockedChannels.has(channel)) continue;
      // P1: Re-verify live config & Drain state before EVERY attempt (including i === 0 after async quota fetch)
      let provider;
      if (fs.existsSync(configPath)) {
        const liveCfg = loadConfig(configPath);
        if (!liveCfg.enabled || liveCfg.draining) {
          lastAttempt = { ok: false, route: routeId, state: 'cancelled', errorCategory: liveCfg.draining ? 'draining' : 'cancelled', durationMs: 0, content: '' };
          break;
        }
        if (allowPolicyOverride !== true) {
          const liveAct = isModelActive(liveCfg, routeId, { budgetMode, allowUnknown: false });
          if (!liveAct.active) continue;
        }
        provider = liveCfg.freeApiProviders.find(p => p.enabled && `free-api/${p.id}/${p.modelId}` === routeId);
      }
      const direct = channel === 'free-api';
      if (direct && (!provider || getRouteCooldown(loadHealth(healthPath), routeId).coolingDown)) continue;
      const index = attempts.length + 1;
      activeRun.update({
        channel: detectChannelForRoute(routeId),
        route: routeId,
        model: routeId.replace(/^(?:codex|codebuddy|our-free-model)\//, ''),
        attemptIndex: index,
        totalCandidates: attemptLimit,
        phase: index === 1 ? '执行中' : `自动接力 #${index}`,
      });

      const attemptDir = path.join(finalOutDir, `attempt-${index}`);
      const codex = routeId.startsWith('codex/');
      const textOnly = mode === 'ro' && !codex;
      const promptText = textOnly ? withTextOnlyNotice(redaction.text) : redaction.text;
      const taskFilePath = textOnly ? path.join(finalOutDir, 'task-text.md') : materializedTaskPath;
      if (textOnly) fs.writeFileSync(taskFilePath, `${promptText}\n`, 'utf8');
      const beforeScope = mode === 'rw' ? snapshotScopedFiles(scope, cwd) : null;
      const beforeDir = mode === 'rw' ? snapshotDirectoryState(cwd, 1200, attemptDir) : null;
      let res;
      const controller = direct ? new AbortController() : null;
      const requestSignal = direct && signal ? AbortSignal.any([controller.signal, signal]) : controller?.signal;
      const poll = direct ? setInterval(() => {
        if (parentCancelled() || activeRun.isCancelled()) controller.abort();
      }, 100) : null;
      try {
        res = await executor({
          signal: requestSignal,
          routeId,
          provider,
          taskFilePath,
          promptText,
          attemptDir,
          mode,
          scope,
          timeouts: codex ? { firstSeconds: cp.firstSeconds, idleSeconds: cp.idleSeconds, totalSeconds: cp.totalSeconds } : timeouts,
          reasoningEffort: codex ? cp.reasoningEffort : undefined,
          serviceTier: codex ? (cp.fastMode === true ? 'fast' : 'default') : undefined,
          maxExtensions: codex ? (Number.isInteger(Number(cp.maxExtensions)) ? Number(cp.maxExtensions) : 5) : undefined,
          resumeThreadId: codex && i === 0 && resumeCtx?.isCodexNative ? resumeCtx.threadId : undefined,
          healthPath,
          taskType: effectiveTaskId,
          cwd,
          env,
        });
      } catch (error) {
        if (runnerOverride && !requestSignal?.aborted) throw error;
        res = { ok: false, state: 'failed', errorCategory: 'execution-error', errorMessage: error.message, writeChangeStatus: 'unknown' };
      } finally {
        if (poll) clearInterval(poll);
      }

      if (direct && (requestSignal.aborted || parentCancelled() || activeRun.isCancelled() || res.errorCategory === 'cancelled')) {
        res = { ok: false, state: 'cancelled', errorCategory: 'cancelled', content: '', durationMs: res.durationMs };
      }
      res = { ...res, route: routeId, channel: meta?.channel || res.channel || detectChannelForRoute(routeId) };
      if (direct && res.state !== 'cancelled') {
        // Unlike the CLI wrappers, the direct HTTP transport has no child process to post usage.
        const categories = { rate_limit: 'rate-limited', auth: 'auth-failed', quota: 'quota-exceeded',
          upstream_error: 'upstream-5xx', timeout: 'timed-out' };
        updateHealthLocked(healthPath, health => res.ok ? recordRouteSuccess(health, routeId)
          : recordRouteFailure(health, routeId, { category: categories[res.errorCategory] || res.errorCategory, retryAfter: res.retryAfter }));
        recordUsageEvent({
          route: routeId, channel, model: provider.modelId, ok: res.ok, durationMs: res.durationMs,
          inputTokens: res.realUsage?.inputTokens ?? res.inputTokens, outputTokens: res.realUsage?.outputTokens ?? res.outputTokens,
          billingType: meta.free ? 'free' : 'account', errorCategory: res.errorCategory,
        }, ledgerPath);
      }
      if (codex && res.state === 'completed' && !res.content?.trim()) {
        res.ok = false;
        res.errorCategory = 'result-contract-error';
      }
      if (mode === 'rw') {
        const afterScope = snapshotScopedFiles(scope, cwd);
        const afterDir = snapshotDirectoryState(cwd, 1200, attemptDir);
        const assessment = assessWriteChanges({ beforeScope, afterScope, beforeDir, afterDir });
        const touched = [...new Set([...assessment.touchedFiles, ...(res.touchedFiles || [])])];
        const uncertain = assessment.status !== 'unchanged' || (res.writeChangeStatus != null && res.writeChangeStatus !== 'unchanged')
          || [...beforeScope.values(), ...afterScope.values()].includes('UNREADABLE');
        res.touchedFiles = touched;
        res.writeChangeStatus = touched.length || res.writeChangeStatus === 'changed' ? 'changed' : uncertain ? 'unknown' : 'unchanged';
        // P0-B: Only block relay & downgrade to PARTIAL when the attempt FAILED/TIMED-OUT after touching or uncertainly touching files!
        if (!res.ok && res.writeChangeStatus !== 'unchanged') {
          partialReason = res.writeChangeStatus === 'changed' ? '检测到文件改动，已停止接力以免覆盖' : '无法确认文件是否修改，已停止接力以免覆盖';
        }
      }
      if (
        codex &&
        !res.ok &&
        (res.relayBlocked || hasCodexProgress(res))
      ) {
        partialReason = [partialReason, 'Codex 已开始执行，已阻止从头重跑'].filter(Boolean).join('，');
      }
      if (partialReason) res.state = 'partial';
      lastAttempt = res;
      attempts.push({
        index,
        route: routeId,
        model: res.model || routeId,
        channel: res.channel,
        free: meta?.free === true,
        multiplier: meta?.multiplier ?? null,
        inputTokens: res.realUsage?.inputTokens ?? res.inputTokens ?? 0,
        cachedInputTokens: res.realUsage?.cachedInputTokens ?? res.cachedInputTokens ?? 0,
        outputTokens: res.realUsage?.outputTokens ?? res.outputTokens ?? 0,
        primaryQuotaDeltaPct: res.realUsage?.primaryQuotaDeltaPct ?? res.primaryQuotaDeltaPct ?? null,
        actualCredits: res.actualCredits ?? null,
        realUsage: res.realUsage || null,
        firstEventMs: res.firstEventMs ?? null,
        threadId: res.threadId || null,
        relayBlocked: res.relayBlocked || null,
        writeChangeStatus: res.writeChangeStatus || null,
        state: res.state || (res.ok ? 'completed' : 'failed'),
        ok: Boolean(res.ok),
        errorCategory: res.errorCategory || null,
        errorMessage: res.errorMessage ? redactText(String(res.errorMessage)).text.slice(0, 400) : undefined,
        durationMs: res.durationMs || 0,
        firstOutputMs: res.firstOutputMs ?? null,
        graceExtended: Boolean(res.graceExtended),
      });

      if (res.ok) {
        winner = res;
        break;
      }
      if (res.errorCategory === 'preflight-error') blockedChannels.add(channel);
      if (res.state === 'cancelled' || res.errorCategory === 'cancelled') {
        break;
      }
      if (partialReason || res.errorCategory === 'result-contract-error' || res.errorCategory === 'execution-error') break;
    }
  } finally {
    activeRun.cleanup();
    // Auto-complete graceful drain if this was the last running sub-task (Item #7)
    finalizeDrainIfIdle({ configPath, teamMdPath, runtimeDir });
  }

  const totalDurationMs = Date.now() - runStartMs;
  const answerPath = path.join(finalOutDir, 'answer.md');
  const partial = !winner && Boolean(partialReason || lastAttempt?.state === 'partial');
  const finalContent = winner?.content || (partial && lastAttempt?.content) || '';
  if (finalContent) {
    fs.writeFileSync(answerPath, `${finalContent}\n`, 'utf8');
  }

  const hitRoute = winner?.route || lastAttempt?.route || candidateChain[0];
  const savings = computeRunSavings({
    route: hitRoute,
    attempts,
    inputChars: redaction.text.length,
    outputChars: finalContent.length,
    ok: Boolean(winner),
  });

  const fallbackCount = Math.max(0, attempts.length - 1);
  const summaryLine = winner
    ? finalContent.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ')
    : [partialReason || `执行未完成（${lastAttempt?.errorCategory || lastAttempt?.state || 'unknown'}），已尝试 ${attempts.length} 次`,
      attempts.at(-1)?.errorMessage].filter(Boolean).join('，');
  const risks = attempts.filter((a) => !a.ok && a.errorMessage).map((a) => `${a.route}：${a.errorMessage}`);
  if (resumeCtx) {
    risks.push(
      resumeCtx.isCodexNative
        ? `已从 ${resumeCtx.runId} 断点续跑（Codex thread ${resumeCtx.threadId}）`
        : `已附带 ${resumeCtx.runId} 上次阶段输出继续执行`,
    );
  }
  if (overridden.length) risks.push(`已显式启用 allowPolicyOverride，跳过策略限制：${overridden.join('、')}`);
  if (!winner) risks.push(partialReason || '请由 Antigravity 接手检查');
  else if (fallbackCount) risks.push(`自动接力 ${fallbackCount} 次后命中 ${hitRoute}`);
  const { ticket, markdown } = formatDeliveryTicket({
    status: winner ? 'OK' : partial ? 'PARTIAL' : 'FAIL',
    hitRoute,
    durationMs: totalDurationMs,
    fallbackCount,
    savings,
    touchedFiles: winner?.touchedFiles || lastAttempt?.touchedFiles || [],
    answerPath: finalContent ? answerPath : null,
    summary: summaryLine,
    risks: risks.join('。') || '无',
    threadId: lastAttempt?.threadId,
    attempts,
  });

  fs.writeFileSync(path.join(finalOutDir, 'ticket.json'), `${JSON.stringify(ticket, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(finalOutDir, 'ticket.md'), `${markdown}\n`, 'utf8');

  recordDispatchTrace(
    {
      runId: activeRun.runId,
      outDir: finalOutDir,
      startedAt: runStartedAt,
      finishedAt: new Date().toISOString(),
      channel: winner?.channel || 'unified',
      taskLabel,
      state: winner ? 'completed' : lastAttempt?.state || 'failed',
      ok: Boolean(winner),
      durationMs: totalDurationMs,
      firstOutputMs: winner?.firstOutputMs ?? null,
      inputChars: redaction.text.length,
      redactedCount: redaction.count,
      redactedCategories: redaction.categories,
      outputChars: finalContent.length,
      hitRoute: winner ? hitRoute : null,
      errorCategory: winner ? null : lastAttempt?.errorCategory || 'failed',
      touchedFileCount: lastAttempt?.touchedFiles?.length || 0,
      touchedFiles: lastAttempt?.touchedFiles || [],
      matchedTaskId: effectiveTaskId,
      threadId: lastAttempt?.threadId || null,
      resumedFromRunId: resumeCtx?.runId || null,
      stickySkippedRoutes: stickySkipped,
      graceExtended: attempts.some((a) => a.graceExtended),
      savings,
      ticket,
      attempts,
    },
    runtimeDir,
  );

  return {
    ok: Boolean(winner),
    verdict: winner ? 'COMPLETED' : partial ? 'PARTIAL' : lastAttempt?.state === 'cancelled' ? 'CANCELLED' : 'FAILED',
    threadId: lastAttempt?.threadId || null,
    exitCode: winner ? 0 : lastAttempt?.state === 'cancelled' ? 130 : lastAttempt?.exitCode || 1,
    runId: activeRun.runId,
    outDir: finalOutDir,
    answerPath: finalContent ? answerPath : null,
    redactedContent: finalContent,
    content: redaction.count && policy.restoreOnReturn ? restoreText(finalContent, redaction.map) : finalContent,
    matchedTaskId: effectiveTaskId,
    savings,
    attempts,
    ticket,
    ticketMarkdown: markdown,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      prompt: { type: 'string' },
      goal: { type: 'string' },
      'task-type': { type: 'string' },
      model: { type: 'string' },
      mode: { type: 'string', default: 'ro' },
      scope: { type: 'string', multiple: true, default: [] },
      refs: { type: 'string', multiple: true, default: [] },
      format: { type: 'string' },
      label: { type: 'string' },
      'out-dir': { type: 'string' },
      'resume-from': { type: 'string' },
      force: { type: 'boolean', default: false },
      'allow-policy-override': { type: 'boolean', default: false },
      'allow-sensitive-refs': { type: 'boolean', default: false },
      hard: { type: 'boolean', default: false },
      parallel: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const res = await runUnifiedDispatch({
    taskPath: values.task,
    prompt: values.prompt,
    goal: values.goal,
    taskType: values['task-type'],
    model: values.model,
    mode: values.mode === 'rw' ? 'rw' : 'ro',
    scope: values.scope,
    refs: values.refs,
    format: values.format,
    label: values.label,
    outDir: values['out-dir'],
    resumeFromRunId: values['resume-from'] || null,
    force: values.force,
    allowPolicyOverride: values['allow-policy-override'],
    allowSensitiveRefs: values['allow-sensitive-refs'],
    isHardProblem: values.hard,
    isParallelBatch: values.parallel,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${res.ticketMarkdown}\n`);
  }
  process.exitCode = res.exitCode;
}

const isEntrypoint = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exitCode = 1;
  });
}
