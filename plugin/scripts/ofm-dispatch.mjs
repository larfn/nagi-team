import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import {
  DEFAULT_HEALTH_PATH,
  classifyFailure,
  loadHealth,
  orderRoutesByHealth,
  recordRouteFailure,
  recordRouteSuccess,
  updateHealthLocked,
  withJsonFileLock,
} from './lib/resilience.mjs';
import {
  DEFAULT_CONFIG_PATH,
  evaluateQuotaPolicy,
  isModelActive,
  loadConfig,
  loadUsageLedger,
  recordUsageEvent,
  resolveTaskBudgetMode,
} from './lib/config-store.mjs';
import {
  createActiveRun,
  deriveTaskLabel,
  recordDispatchTrace,
} from './lib/run-tracker.mjs';
import {
  createDefaultRedactionPolicy,
  redactText,
  restoreText,
  shouldRedactChannel,
} from './lib/redactor.mjs';
import {
  applyContextPolicy,
  createDefaultContextPolicy,
} from './lib/context-slicer.mjs';
import {
  createDefaultRoutingPolicy,
  filterRoutesByStickyAvoidance,
  matchTaskRouteHint,
  recordStickyOutcome,
} from './lib/route-learning.mjs';
import { createGracefulTimer } from './lib/grace-timeout.mjs';
import { computeRunSavings } from './lib/ticket-engine.mjs';

export const LOCAL_OFM_BASE = 'http://127.0.0.1:8326/v1';
export const DIRECT_KILO_BASE = 'https://ai-gateway.kilo.ai/api/v1';

// Strictly verified usable DSH Our Free Model routes (2026-12-11 probe).
// Excluded: 429 rate-limited (gemma-4-31b-it, lfm-3-1.7b), 402 quota-blocked (minimax/MiniMax-M4),
// unusable general prompt (ising-calibration-1.5-31b), unverified OpenCode catalog & combo routes.
export const CONFIRMED_KILO_IDS = [
  'meta/muse-ember-1.1:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'reflection/beam-contributor',
  'stealth/glyph-cluster',
  'recursive/flint-v1.1:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'kilo-auto/free',
  'openrouter/free',
  'scaledown/toolcall:free',
];

export const CONFIRMED_EAC_IDS = [
  'poolside/laguna-xs-2.1',
  'minimaxai/minimax-m3.1-flash',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'mistralai/mistral-large-4-1t-a52b',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
  'stepfun-ai/step-5-preview',
  'nvidia/nemotron-3.5-bolt-e4b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/riva-translate-4b-instruct-v2',
  'thinkingmachines/inkling-2-small',
  'moonshotai/kimi-k3.1-pro',
  'nvidia/llama-3.1-nemotron-safety-guard-8b-v3',
];

export const CONFIRMED_MINIMAX_IDS = [
  'minimax/MiniMax-M3.1-Flash',
  'minimax/MiniMax-M3',
];

export const CONFIRMED_OFM_ROUTES = new Set([
  ...CONFIRMED_KILO_IDS.map((id) => `our-free-model/${id}`),
  ...CONFIRMED_EAC_IDS.map((id) => `our-free-model/${id}`),
  ...CONFIRMED_MINIMAX_IDS,
]);

export const CONFIRMED_KILO_SET = new Set(CONFIRMED_KILO_IDS);

const DEFAULT_KILO_FALLBACKS = [
  'meta/muse-ember-1.1:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
];

export function stripOfmPrefix(route) {
  return route.startsWith('our-free-model/') ? route.slice('our-free-model/'.length) : route;
}

export function isConfirmedKiloRoute(route, extraKiloSet = null) {
  const bare = stripOfmPrefix(route);
  return CONFIRMED_KILO_SET.has(bare) || Boolean(extraKiloSet?.has(bare));
}

function getDynamicConfirmedRoutes(cfg) {
  const extraRoutes = new Set(CONFIRMED_OFM_ROUTES);
  const extraKilo = new Set(CONFIRMED_KILO_SET);
  for (const m of cfg?.models || []) {
    if (m.channel === 'ofm-kilo' || m.channel === 'ofm-eac' || m.channel === 'ofm-minimax') {
      extraRoutes.add(m.id);
      if (m.channel === 'ofm-kilo') extraKilo.add(stripOfmPrefix(m.id));
    }
  }
  return { extraRoutes, extraKilo };
}

export async function requestModel({
  endpoint,
  headers = {},
  route,
  wireModel,
  channel = 'local-ofm-gateway',
  prompt,
  firstMs,
  idleMs,
  totalMs,
  activeRun = null,
}) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const controller = new AbortController();
  let timedOut;
  let cancelled = false;
  const makeSoftGuard = (softMs, stage) => {
    const graceMs = Math.min(20_000, Math.max(120, Math.round(softMs * 0.35)));
    return createGracefulTimer({
      softMs,
      graceMs,
      maxExtensions: 2,
      onEnterGrace: ({ graceMs: gMs }) => {
        activeRun?.update({ phase: `超时复核中 (+${Math.max(1, Math.round(gMs / 1000))}s)` });
      },
      onExtend: () => {
        observed.graceExtended = true;
        activeRun?.update({ phase: '流式活跃·已续期' });
      },
      onHardTimeout: () => {
        timedOut = stage;
        controller.abort();
      },
    });
  };
  let progressGuard = makeSoftGuard(firstMs, 'first-model-output');
  let switchedToIdle = false;
  const total = setTimeout(() => { timedOut = 'total-attempt'; controller.abort(); }, totalMs);
  const cancelPoll = activeRun
    ? setInterval(() => {
        if (activeRun.isCancelled()) {
          cancelled = true;
          controller.abort();
        }
      }, 250)
    : null;
  const observed = { startedAt, channel, route, firstMs, idleMs, totalMs, models: [], providers: [] };
  const models = new Set();
  const providers = new Set();
  let content = '';
  let gatewayError;
  let errorMessage = '';

  let streamChars = 0;
  let lastTelemetry = 0;
  function flushTelemetry(exact) {
    const now = Date.now();
    if (!exact && now - lastTelemetry < 1500) return;
    lastTelemetry = now;
    activeRun?.update({ liveUsage: observed.usage ?? { outputTokens: Math.round(streamChars / 4) } });
  }

  function receive(frame) {
    if (frame.model) models.add(frame.model);
    if (frame.provider) providers.add(frame.provider);
    observed.responseId ??= frame.id;
    if (frame.usage && typeof frame.usage === 'object') {
      observed.usage = {
        inputTokens: Number(frame.usage.prompt_tokens ?? frame.usage.input_tokens ?? observed.usage?.inputTokens ?? 0),
        cachedInputTokens: Number(frame.usage.prompt_tokens_details?.cached_tokens ?? frame.usage.cached_input_tokens ?? observed.usage?.cachedInputTokens ?? 0),
        outputTokens: Number(frame.usage.completion_tokens ?? frame.usage.output_tokens ?? observed.usage?.outputTokens ?? 0),
      };
    }
    if (frame.usage) flushTelemetry(true);
    if (frame.error) gatewayError = frame.error;
    for (const choice of frame.choices ?? []) {
      const delta = choice.delta ?? choice.message ?? {};
      if (choice.finish_reason) observed.finishReason = choice.finish_reason;
      const reasoning = delta.reasoning ?? delta.reasoning_content;
      if (!reasoning?.length && !delta.content?.length && !delta.tool_calls?.length) continue;
      streamChars += (reasoning?.length || 0) + (delta.content?.length || 0);
      if (!observed.usage) flushTelemetry(false);
      observed.firstModelOutputMs ??= elapsed();
      if (!switchedToIdle) {
        progressGuard.stop();
        progressGuard = makeSoftGuard(idleMs, 'model-output-idle');
        switchedToIdle = true;
      } else {
        progressGuard.touch();
      }
      if (delta.content?.length) {
        if (observed.firstTextMs == null) {
          observed.firstTextMs = elapsed();
          activeRun?.update({ phase: '流式生成中' });
        }
        content += delta.content;
      }
      if (delta.tool_calls?.length) observed.returnedToolCall = true;
    }
  }

  try {
    const doPost = (includeUsage) =>
      fetch(`${endpoint}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify({
          model: wireModel ?? route,
          messages: [{ role: 'user', content: prompt }],
          stream: true,
          ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
        }),
        signal: controller.signal,
      });
    let response = await doPost(true);
    if (response.status === 400) {
      const peek = await response.text();
      if (/stream_options|include_usage|unknown field|extra_forbidden/i.test(peek)) {
        progressGuard.touch();
        response = await doPost(false);
      } else {
        // Reconstruct synthetic response object for error parsing below
        response = new Response(peek, { status: 400, headers: response.headers });
      }
    }
    observed.http = response.status;
    observed.headersMs = elapsed();
    observed.requestId = response.headers.get('x-request-id') ?? undefined;
    observed.retryAfter = response.headers.get('retry-after') ?? undefined;
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      const body = await response.text();
      errorMessage = body.slice(0, 400);
      try {
        receive(JSON.parse(body));
      } catch {
        observed.protocolError = 'unrecognized-response';
      }
    } else {
      let carry = '';
      function parseLine(line) {
        const trimmed = line.trim();
        if (trimmed.startsWith(':')) {
          if (progressGuard.getState().phase === 'watching') {
            progressGuard.touch();
            if (observed.firstTextMs == null) activeRun?.update({ phase: '云端推理中' });
          }
          return;
        }
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') {
          observed.done = true;
          return;
        }
        try {
          const frame = JSON.parse(data);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('invalid-frame');
          receive(frame);
        } catch {
          observed.protocolError = 'invalid-frame';
        }
      }
      stream: for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
        observed.firstByteMs ??= elapsed();
        carry += part;
        const lines = carry.split('\n');
        carry = lines.pop();
        for (const line of lines) {
          parseLine(line);
          if (observed.done) break stream;
        }
      }
      if (!observed.done && carry.trim()) parseLine(carry);
    }
    if (gatewayError) {
      const detail = String(gatewayError.message ?? '');
      errorMessage = detail;
      observed.errorCode = String(gatewayError.code ?? gatewayError.type ?? 'gateway-error');
      observed.upstreamHttp = Number(/\bHTTP\s+([45]\d{2})\b/i.exec(detail)?.[1]) || undefined;
      observed.upstreamRequestId = /"request_id"\s*:\s*"([\w-]+)"/.exec(detail)?.[1];
      observed.retryAfter ??= gatewayError.retry_after ?? gatewayError.retryAfter ?? undefined;
    }
    if (observed.protocolError === 'invalid-frame') observed.state = content.trim() ? 'partial' : 'protocol-error';
    else if (!response.ok || gatewayError) observed.state = content.trim() ? 'partial' : 'rejected';
    else if (!content.trim()) observed.state = 'empty';
    else if (observed.finishReason === 'length' || (!observed.done && !observed.finishReason)) observed.state = 'partial';
    else observed.state = 'completed';
  } catch (error) {
    observed.state = cancelled ? 'cancelled' : content.trim() ? 'partial' : timedOut ? 'timed-out' : 'transport-error';
    observed.timeoutStage = timedOut;
    observed.transportCode = error.cause?.code ?? error.code;
    errorMessage = error.cause?.message ?? error.message ?? '';
  } finally {
    progressGuard.stop();
    if (!observed.usage && streamChars) flushTelemetry(true);
    clearTimeout(total);
    if (cancelPoll) clearInterval(cancelPoll);
  }

  if (observed.state !== 'completed') {
    observed.errorCategory = cancelled
      ? 'cancelled'
      : observed.protocolError === 'invalid-frame' ? 'protocol-error' : classifyFailure({
          http: observed.http,
          upstreamHttp: observed.upstreamHttp,
          errorCode: observed.errorCode,
          message: errorMessage,
          timedOut: Boolean(timedOut),
          transportCode: observed.transportCode,
          hasContent: Boolean(content.trim()),
        });
  }
  observed.durationMs = elapsed();
  observed.lastObservedStage =
    observed.state === 'completed'
      ? 'complete'
      : observed.state === 'rejected'
        ? 'rejected'
        : observed.firstTextMs != null
          ? 'text'
          : observed.firstModelOutputMs != null
            ? 'model-output'
            : observed.firstByteMs != null
              ? 'body-bytes'
              : observed.headersMs != null
                ? 'response-headers'
                : 'awaiting-headers';
  observed.models = [...models];
  observed.providers = [...providers];
  return { observed, content };
}

// 兼容旧版 updateHealthLocked 在已持锁时调用同样加锁的 saveHealth。
// 仅在进入回调后发生二次取锁超时才切换，重新获取锁并读取最新数据。
let nestedHealthLock = false;
function commitHealth(healthPath, mutate) {
  if (!nestedHealthLock) {
    let entered = false;
    try {
      return updateHealthLocked(healthPath, (current) => {
        entered = true;
        return mutate(current);
      });
    } catch (error) {
      if (!entered || error.code !== 'NAGI_JSON_LOCK_TIMEOUT') throw error;
      nestedHealthLock = true;
    }
  }
  return withJsonFileLock(healthPath, () => {
    const current = loadHealth(healthPath);
    const result = mutate(current);
    current.updatedAt = new Date().toISOString();
    const tmp = `${healthPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, healthPath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return result;
  }, { timeoutMs: 2500 });
}

export async function dispatch({
  routes,
  endpoint,
  headers = {},
  directKiloEndpoint = DIRECT_KILO_BASE,
  allowDirectKiloFallback = false,
  forceDirectKilo = false,
  prompt,
  firstMs,
  idleMs,
  totalMs,
  extraKiloSet = null,
  healthPath,
  ignoreCooldown = false,
  checkLiveConfig = null,
  activeRun = null,
  onAttempt = () => {},
}) {
  const health = healthPath ? loadHealth(healthPath) : null;
  const ordered = health
    ? orderRoutesByHealth(routes, health, { ignoreCooldown })
    : { active: [...routes], skipped: [] };
  const activeRoutes = ordered.active;
  let gatewayDown = Boolean(forceDirectKilo);

  for (let i = 0; i < activeRoutes.length; i++) {
    const route = activeRoutes[i];
    if (typeof checkLiveConfig === 'function') {
      const liveCfg = checkLiveConfig();
      if (liveCfg && (!liveCfg.enabled || liveCfg.draining)) {
        return {
          observed: {
            startedAt: new Date().toISOString(),
            channel: 'ofm',
            route,
            state: 'cancelled',
            errorCategory: liveCfg.draining ? 'draining' : 'cancelled',
            durationMs: 0,
          },
          content: '',
        };
      }
      if (liveCfg && !isModelActive(liveCfg, route).active) continue;
    }
    const run = async (useDirect) => {
      const targetEndpoint = useDirect ? directKiloEndpoint : endpoint;
      const targetHeaders = useDirect ? {} : headers;
      const wireModel = useDirect ? stripOfmPrefix(route) : route;
      const channel = useDirect ? 'direct-kilo' : 'local-ofm-gateway';
      activeRun?.update({
        route,
        model: stripOfmPrefix(route),
        channel,
        attemptIndex: i + 1,
        phase: i > 0 ? `切换备选 #${i + 1}` : '等待首输出',
      });
      const attempt = await requestModel({
        endpoint: targetEndpoint,
        headers: targetHeaders,
        route,
        wireModel,
        channel,
        prompt,
        firstMs,
        idleMs,
        totalMs,
        activeRun,
      });
      const row = attempt.observed;
      if (healthPath && row.errorCategory !== 'gateway-down' && row.state !== 'cancelled') {
        try {
          const cd = commitHealth(healthPath, (current) => row.state === 'completed'
            ? recordRouteSuccess(current, route)
            : recordRouteFailure(current, route, {
                category: row.errorCategory ?? 'transport-error',
                retryAfter: row.retryAfter,
                message: row.errorCode,
              }));
          if (cd?.cooldownUntil) row.cooldownUntil = cd.cooldownUntil;
        } catch (error) {
          row.healthUpdateError = error.code || 'health-write-error';
        }
      }
      onAttempt(attempt);
      return attempt;
    };

    const isFinal = ({ observed: row, content }) =>
      row.state === 'completed' ||
      row.state === 'cancelled' ||
      Boolean(content.trim()) ||
      row.returnedToolCall ||
      [401, 403].includes(row.http) ||
      (row.transportCode === 'ECONNREFUSED' && !allowDirectKiloFallback);

    let useDirect = gatewayDown && isConfirmedKiloRoute(route, extraKiloSet);
    if (gatewayDown && !useDirect) {
      // Non-Kilo route cannot run without the local OFM gateway; skip to next route if any.
      if (i < activeRoutes.length - 1) continue;
    }

    let attempt = await run(useDirect);
    if (!useDirect && attempt.observed.errorCategory === 'gateway-down' && allowDirectKiloFallback) {
      gatewayDown = true;
      if (isConfirmedKiloRoute(route, extraKiloSet)) {
        attempt = await run(true);
      }
    }
    if (isFinal(attempt)) return attempt;

    if (i === activeRoutes.length - 1) return attempt;
  }
}

async function probeLocalGateway(endpoint, headers) {
  try {
    const catalog = await fetch(`${endpoint}/models`, {
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!catalog.ok) return { online: false, status: catalog.status, ids: new Set() };
    const data = await catalog.json();
    return { online: true, status: catalog.status, ids: new Set((data.data ?? []).map(({ id }) => id)) };
  } catch (err) {
    return { online: false, error: err.cause?.code ?? err.message, ids: new Set() };
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      model: { type: 'string' },
      'out-dir': { type: 'string' },
      fallback: { type: 'string', multiple: true, default: [] },
      'first-seconds': { type: 'string', default: '30' },
      'extended-seconds': { type: 'string', default: '30' },
      'idle-seconds': { type: 'string', default: '35' },
      'attempt-seconds': { type: 'string', default: '120' },
      'auto-kilo': { type: 'boolean', default: false },
      'direct-kilo': { type: 'boolean', default: false },
      'health-file': { type: 'string' },
      'ignore-cooldown': { type: 'boolean', default: false },
      'ignore-config': { type: 'boolean', default: false },
      'reset-health': { type: 'boolean', default: false },
      'no-redact': { type: 'boolean', default: false },
      'no-restore': { type: 'boolean', default: false },
      'no-slice': { type: 'boolean', default: false },
      'task-type': { type: 'string' },
      label: { type: 'string' },
    },
  });

  const healthPath = values['health-file'] || DEFAULT_HEALTH_PATH;
  if (values['reset-health']) {
    fs.rmSync(healthPath, { force: true });
    if (!values.task && !values.model) {
      console.log(JSON.stringify({ reset: true, healthPath }));
      return;
    }
  }

  const { task, model, 'out-dir': outDir } = values;
  const durations = ['first-seconds', 'extended-seconds', 'idle-seconds', 'attempt-seconds'].map((k) => Number(values[k]));
  if (!task || !model || !outDir || durations.some((v) => !Number.isInteger(v) || v < 1 || v > 600)) {
    throw new Error('需要 --task、--model、--out-dir，等待时间须在 1 到 600 秒之间');
  }
  const [firstMs, , idleMs, totalMs] = durations.map((s) => s * 1000);
  if (totalMs < Math.max(firstMs, idleMs)) {
    throw new Error('单尝试上限须覆盖各等待窗口');
  }

  const activeCfg = fs.existsSync(DEFAULT_CONFIG_PATH) ? loadConfig(DEFAULT_CONFIG_PATH) : null;
  const { extraRoutes, extraKilo } = getDynamicConfirmedRoutes(activeCfg);

  const normalizeRoute = (id) => (extraKilo.has(id) ? `our-free-model/${id}` : id);
  const extra = values['auto-kilo'] ? DEFAULT_KILO_FALLBACKS.map((id) => `our-free-model/${id}`) : [];
  let routes = [...new Set([model, ...values.fallback, ...extra].map(normalizeRoute))];

  if (routes.length > 4) {
    throw new Error('最多允许 1 条主路线与 3 条备用路线');
  }
  const unconfirmed = routes.filter((id) => !extraRoutes.has(id));
  if (unconfirmed.length > 0) {
    throw new Error(`拒绝未确认可用的 OFM 路线：${unconfirmed.join(', ')}（仅允许已验证的 Kilo/EAC/MiniMax 路线）`);
  }
  if (!values['ignore-config'] && activeCfg) {
    const cfg = activeCfg;
    if (!cfg.enabled || cfg.draining) {
      console.error(cfg.draining ? 'Nagi Team 正处于优雅停机中（Drain），暂停接收新 OFM 派单。' : '多 Agent 协作总开关已关闭（~/.agents/team-config.json），已取消 OFM 派单。');
      process.exit(4);
    }
    const taskObj = values['task-type'] ? cfg.tasks?.find((t) => t.id === values['task-type']) : null;
    const qState = evaluateQuotaPolicy(cfg, { ledger: loadUsageLedger() });
    const resolved = taskObj ? resolveTaskBudgetMode(cfg, taskObj, { quotaState: qState }) : { effectiveMode: cfg.budgetMode };
    const allowed = routes.filter((id) => isModelActive(cfg, id, { budgetMode: resolved.effectiveMode }).active);
    if (allowed.length === 0) {
      console.error(`所选 OFM 子模型或渠道已在当前策略（${resolved.effectiveMode}）中关闭：${routes.join(', ')}`);
      process.exit(4);
    }
    routes = allowed;
  }

  const keyPath = path.join(process.env.USERPROFILE || os.homedir(), '.dsh', 'openai-gateway', 'api-key');
  let headers = {};
  let gateway = { online: false, ids: new Set() };
  if (!values['direct-kilo'] && fs.existsSync(keyPath)) {
    const key = fs.readFileSync(keyPath, 'utf8').trim();
    headers = { authorization: `Bearer ${key}` };
    gateway = await probeLocalGateway(LOCAL_OFM_BASE, headers);
  }

  let forceDirectKilo = Boolean(values['direct-kilo']);
  if (!gateway.online) {
    const kiloRoutes = routes.filter((id) => isConfirmedKiloRoute(id, extraKilo));
    if (kiloRoutes.length === 0) {
      throw new Error(`本机 OFM 网关 (${LOCAL_OFM_BASE}) 未启动，且所选路线不包含可直连的 Kilo 免费模型`);
    }
    forceDirectKilo = true;
  } else {
    const missing = routes.filter((id) => !gateway.ids.has(id) && !isConfirmedKiloRoute(id, extraKilo));
    if (missing.length > 0) {
      throw new Error(`本机 OFM 网关当前目录未暴露以下路线：${missing.join(', ')}`);
    }
  }

  const rawPrompt = fs.readFileSync(task, 'utf8');
  if (!rawPrompt.trim()) throw new Error('任务卡为空');
  const routingPolicy = { ...createDefaultRoutingPolicy(), ...(activeCfg?.routingPolicy || {}) };
  const hintMatch = !values['task-type'] && routingPolicy.enableRouteHints && activeCfg
    ? matchTaskRouteHint({ prompt: rawPrompt }, activeCfg)
    : null;
  const effectiveTaskScope = values['task-type'] || hintMatch?.taskId || 'general';

  let stickyAvoided = [];
  if (!values['ignore-cooldown'] && routingPolicy.enableStickyAvoidance) {
    const stickyRes = filterRoutesByStickyAvoidance(routes, {
      taskScope: effectiveTaskScope,
      policy: routingPolicy,
    });
    routes = stickyRes.active;
    stickyAvoided = stickyRes.avoided;
    if (stickyAvoided.length > 0) {
      console.error(`[Nagi Sticky] 同会话已自动跳过避坑路线: ${stickyAvoided.map((a) => `${a.route}(${a.category})`).join(', ')}`);
    }
  }

  const rPolicy = { ...createDefaultRedactionPolicy(), ...(activeCfg?.redactionPolicy || {}) };
  const doRedact = !values['no-redact'] && shouldRedactChannel(rPolicy, forceDirectKilo ? 'ofm-kilo' : 'ofm');
  const redaction = doRedact ? redactText(rawPrompt, { redactPii: rPolicy.redactPii }) : { text: rawPrompt, count: 0, categories: {}, map: {} };

  const cPolicy = { ...createDefaultContextPolicy(), ...(activeCfg?.contextPolicy || {}) };
  const ofmEscalate =
    !forceDirectKilo && gateway.online && gateway.ids.has('our-free-model/moonshotai/kimi-k3.1-pro')
      ? 'our-free-model/moonshotai/kimi-k3.1-pro'
      : !forceDirectKilo && gateway.online && gateway.ids.has('our-free-model/mistralai/mistral-large-4-1t-a52b')
        ? 'our-free-model/mistralai/mistral-large-4-1t-a52b'
        : null;
  const ctxRes = values['no-slice']
    ? { action: 'pass', prompt: redaction.text, routes, metrics: { chars: redaction.text.length }, warning: null }
    : applyContextPolicy({ prompt: redaction.text, routes, policy: cPolicy, fallbackEscalateRoute: process.env.NAGI_PARENT_RUN_ID ? null : ofmEscalate });
  if (ctxRes.warning) console.error(`[Nagi Context] ${ctxRes.warning}`);
  routes = ctxRes.routes;
  const prompt = ctxRes.prompt;
  fs.mkdirSync(outDir, { recursive: true });

  const attempts = [];
  const taskLabel = deriveTaskLabel(prompt, values.label);
  const runStartedAt = new Date().toISOString();
  const runStartMs = performance.now();
  const activeRun = createActiveRun({
    channel: forceDirectKilo ? 'direct-kilo' : 'local-ofm-gateway',
    route: routes[0],
    model: stripOfmPrefix(routes[0]),
    taskLabel,
    phase: '等待首输出',
    outDir,
    attemptIndex: 1,
    totalCandidates: routes.length,
  });

  if (process.env.NAGI_PARENT_RUN_ID) activeRun.update({ parentRunId: process.env.NAGI_PARENT_RUN_ID });
  let final;
  try {
    final = await dispatch({
      routes,
      endpoint: LOCAL_OFM_BASE,
      headers,
      allowDirectKiloFallback: true,
      forceDirectKilo,
      prompt,
      firstMs,
      idleMs,
      totalMs,
      extraKiloSet: extraKilo,
      healthPath,
      ignoreCooldown: values['ignore-cooldown'],
      checkLiveConfig: !values['ignore-config'] && fs.existsSync(DEFAULT_CONFIG_PATH) ? () => loadConfig(DEFAULT_CONFIG_PATH) : null,
      activeRun,
      onAttempt({ observed, content }) {
        attempts.push(observed);
        fs.appendFileSync(path.join(outDir, 'attempts.jsonl'), `${JSON.stringify(observed)}\n`);
        if (content.trim()) {
          fs.writeFileSync(path.join(outDir, `reply-${attempts.length}.txt`), content, 'utf8');
        }
        const ch = observed.route.startsWith('minimax/')
          ? 'ofm-minimax'
          : isConfirmedKiloRoute(observed.route)
            ? 'ofm-kilo'
            : 'ofm-eac';
        const savings = computeRunSavings({
          channel: ch,
          route: observed.route,
          free: ch !== 'ofm-minimax',
          multiplier: 0,
          inputTokens: observed.usage?.inputTokens || 0,
          cachedInputTokens: observed.usage?.cachedInputTokens ?? 0,
          outputTokens: observed.usage?.outputTokens || 0,
          inputChars: prompt.length,
          outputChars: (content || '').length,
          ok: observed.state === 'completed',
        });
        observed.savings = savings;
        recordUsageEvent({
          channel: ch,
          route: observed.route,
          model: stripOfmPrefix(observed.route),
          ok: observed.state === 'completed',
          durationMs: observed.durationMs,
          firstOutputMs: observed.firstTextMs ?? observed.firstModelOutputMs ?? null,
          inputTokens: savings.inputTokens,
          outputTokens: savings.outputTokens,
          savedAgTokens: savings.netSavedAgTokens,
          billingType: savings.billingType,
          wastedTokens: savings.wastedTokens,
          wastedCredits: savings.wastedCredits,
          agOrchestrationLossTokens: savings.agOrchestrationLossTokens,
          attemptUid: `${activeRun.runId}:${attempts.length}`,
          savedAgTurns: savings.savedAgTurns,
          savedAgCreditsEquiv: savings.savedAgCreditsEquiv,
          subagentCostLabel: savings.subagentCostLabel,
          errorCategory: observed.errorCategory || null,
        });
        recordStickyOutcome({
          route: observed.route,
          taskScope: effectiveTaskScope,
          category: observed.errorCategory || null,
          ok: observed.state === 'completed',
          message: observed.errorCode || '',
          policy: routingPolicy,
        });
      },
    });
  } finally {
    activeRun.cleanup();
  }

  recordDispatchTrace({
    runId: activeRun.runId,
    startedAt: runStartedAt,
    finishedAt: new Date().toISOString(),
    channel: final.observed.channel || 'ofm',
    taskLabel,
    state: final.observed.state,
    ok: final.observed.state === 'completed',
    durationMs: Math.round(performance.now() - runStartMs),
    firstOutputMs: final.observed.firstTextMs ?? final.observed.firstModelOutputMs ?? null,
    inputChars: prompt.length,
    outputChars: (final.content || '').length,
    hitRoute: final.observed.route,
    errorCategory: final.observed.errorCategory || null,
    redactedCount: redaction.count,
    redactedCategories: redaction.count > 0 ? redaction.categories : null,
    contextAction: ctxRes.action !== 'pass' ? ctxRes.action : null,
    originalChars: rawPrompt.length,
    matchedTaskId: effectiveTaskScope !== 'general' ? effectiveTaskScope : null,
    stickySkippedRoutes: stickyAvoided.map((a) => a.route),
    attempts: attempts.map((a, idx) => ({
      index: idx + 1,
      route: a.route,
      model: stripOfmPrefix(a.route),
      cachedInputTokens: a.usage?.cachedInputTokens ?? 0,
      state: a.state,
      ok: a.state === 'completed',
      errorCategory: a.errorCategory || null,
      durationMs: a.durationMs,
      firstOutputMs: a.firstTextMs ?? a.firstModelOutputMs ?? null,
    })),
  });

  fs.writeFileSync(
    path.join(outDir, 'status.json'),
    `${JSON.stringify({
      ...final.observed,
      attemptCount: attempts.length,
      redactedCount: redaction.count || undefined,
      redactedCategories: redaction.count > 0 ? redaction.categories : undefined,
      contextAction: ctxRes.action !== 'pass' ? ctxRes.action : undefined,
      estimatedTokens: ctxRes.metrics?.estimatedTokens,
      matchedTaskId: effectiveTaskScope !== 'general' ? effectiveTaskScope : undefined,
      stickySkippedRoutes: stickyAvoided.length > 0 ? stickyAvoided.map((a) => a.route) : undefined,
    }, null, 2)}\n`,
  );
  if (final.observed.state === 'completed') {
    const finalContent =
      redaction.count > 0 && rPolicy.restoreOnReturn && !values['no-restore']
        ? restoreText(final.content, redaction.map)
        : final.content;
    fs.writeFileSync(path.join(outDir, 'reply.txt'), finalContent, 'utf8');
  } else {
    process.exitCode =
      final.observed.timeoutStage || final.observed.state === 'timed-out'
        ? 124
        : final.observed.state === 'cancelled'
          ? 130
          : final.observed.errorCategory === 'auth-failed'
            ? 3
            : 1;
  }
  console.log(JSON.stringify({
    state: final.observed.state,
    channel: final.observed.channel,
    route: final.observed.route,
    errorCategory: final.observed.errorCategory,
    attempts: attempts.length,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error) => {
    console.error(error.cause?.code ?? error.message);
    process.exitCode = 1;
  });
}
