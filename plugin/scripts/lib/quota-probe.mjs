import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_HEALTH_PATH, DEFAULT_RUNTIME_DIR, getRouteCooldown, loadHealth } from './resilience.mjs';
import { DEFAULT_CONFIG_PATH, DEFAULT_USAGE_LEDGER_PATH, computeCalibratedCodeBuddyBalance, createDefaultConfig, loadConfig, loadUsageLedger } from './config-store.mjs';
import { listAccounts } from './cb-account-pool.mjs';
import { probeFreeApiProviders } from './openai-compat-dispatch.mjs';
import { CODEX_SESSIONS_DIR, readCodexQuotaEvents, readLiveCodexQuota, resolveCodexWindows } from './codex-usage.mjs';

const HOME = process.env.USERPROFILE || os.homedir();

function listJsonlByMtime(rootDir, maxFiles = 12) {
  const results = [];
  function walk(dir, depth = 0) {
    if (depth > 4 || !fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fp = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fp, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        try {
          results.push({ fp, mtimeMs: fs.statSync(fp).mtimeMs });
        } catch {
          // Skip unreadable.
        }
      }
    }
  }
  walk(rootDir);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

export function probeCodexQuota({ health, sessionsDir = CODEX_SESSIONS_DIR, runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  health ??= loadHealth(path.join(runtimeDir, 'health-state.json'));
  const live = readLiveCodexQuota(runtimeDir);
  const eventTime = Date.parse(live?.updatedAt);
  let latest = live;
  let limitError = live?.limitError;

  // A rollout can be flushed later than its event timestamp. Only inspect newer files.
  for (const { fp, mtimeMs } of listJsonlByMtime(sessionsDir, 10)) {
    const coveredUntil = fp === live?.sourceFile ? live.sourceMtimeMs ?? eventTime : eventTime;
    if (mtimeMs <= coveredUntil) continue;
    const events = readCodexQuotaEvents(fp, 512 * 1024);
    if (events.limitError && (!limitError || events.limitError.at > limitError.at)) limitError = events.limitError;
    if (events.snapshot && (!latest || Date.parse(events.snapshot.updatedAt) > Date.parse(latest.updatedAt))) {
      latest = events.snapshot;
    }
  }
  return describeCodexQuota(latest, health, Boolean(live && latest === live), limitError);
}

export function describeCodexQuota(latest, health, isLive = true, limitError = latest?.limitError) {
  const authenticated = fs.existsSync(path.join(HOME, '.codex', 'auth.json'));
  const nowMs = Date.now();
  const { primaryWindow, secondaryWindow, lastLimitError } = resolveCodexWindows(latest, limitError, nowMs);

  // Check if any codex route is currently cooling down in health-state.json
  const codexCooldowns = Object.entries(health?.routes || {})
    .filter(([k]) => k.startsWith('codex/'))
    .map(([route]) => ({ route, ...getRouteCooldown(health, route, nowMs) }))
    .filter((x) => x.coolingDown);

  return {
    channel: 'codex',
    authenticated,
    planType: latest?.planType || 'plus',
    status: !authenticated
      ? 'unauthenticated'
      : primaryWindow.usedPercent === 100
        ? 'exhausted'
        : codexCooldowns.length > 0
          ? 'cooling-down'
          : 'ready',
    primaryWindow: { label: '5 小时限额窗口', ...primaryWindow },
    secondaryWindow: { label: '周限额窗口', ...secondaryWindow },
    credits: latest?.credits || { has_credits: false, unlimited: false, balance: '0' },
    lastSnapshotAt: latest?.updatedAt ?? null,
    lastLimitError,
    latestSessionTokens: latest?.latestSessionTokens ?? 0,
    activeCooldownCount: codexCooldowns.length,
    source: isLive ? 'codex-live-quota.json' : '~/.codex/sessions/*.jsonl',
  };
}

export function probeAntigravityQuota({
  config,
  health,
  ledger,
  runtimeDir = DEFAULT_RUNTIME_DIR,
  agDir = process.env.NAGI_AG_DIR || path.join(HOME, '.gemini', 'antigravity'),
} = {}) {
  health ??= loadHealth(path.join(runtimeDir, 'health-state.json'));
  ledger ??= loadUsageLedger(runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_USAGE_LEDGER_PATH : path.join(runtimeDir, 'usage-ledger.json'));
  // Only inspect installation metadata. Never open AG state or enumerate sessions.
  let installed = false;
  try {
    installed = fs.existsSync(path.join(agDir, 'antigravity_state.pbtxt')) ||
      fs.statSync(agDir, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch { /* Treat inaccessible directories as offline. */ }

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const activeCooldownCount = Object.keys(health?.routes || {}).filter(route =>
    route.startsWith('antigravity/') && getRouteCooldown(health, route, now).coolingDown).length;
  const [status, statusLabel] = !installed ? ['offline', '未检测到本机 AG']
    : activeCooldownCount ? ['cooling-down', '冷却中'] : ['ready', '本机就绪'];

  const count = value => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const safeAdd = (a, b) => {
    const sum = a + b;
    return Number.isFinite(sum) ? sum : Number.MAX_SAFE_INTEGER;
  };
  const tokens = row => safeAdd(count(row?.inputTokens), count(row?.outputTokens)) || count(row?.totalTokens);
  const channel = ledger?.channels?.antigravity || {};
  const recent = Array.isArray(ledger?.recent) ? ledger.recent : [];
  const rows = recent.filter(row => row?.channel === 'antigravity');
  const todayRows = rows.filter(row => String(row.at).slice(0, 10) === today);
  const rowsTotalTokens = rows.reduce((sum, row) => safeAdd(sum, tokens(row)), 0);
  const todayRowTokens = todayRows.reduce((sum, row) => safeAdd(sum, tokens(row)), 0);
  // Aggregates include the bounded recent list. Never add the two together.
  const current = channel.todayDate === today;
  const todayCalls = Math.max(todayRows.length, current ? count(channel.today) : 0);
  const totalCalls = Math.max(todayCalls, rows.length, count(channel.calls));
  const hasDailyTotal = current && Number.isFinite(channel.todayTokens) && channel.todayTokens >= 0;
  const dailyConflict = hasDailyTotal && todayRowTokens > channel.todayTokens;
  const totalTokens = Math.max(tokens(channel), hasDailyTotal ? channel.todayTokens : 0, rowsTotalTokens);
  const todayTokens = hasDailyTotal
    ? Math.max(channel.todayTokens, todayRowTokens)
    : todayCalls > 0 && todayCalls === totalCalls ? totalTokens : todayRowTokens;
  const todayTokensPartial = dailyConflict || (!hasDailyTotal && todayCalls < totalCalls && todayRows.length < todayCalls);
  const remainingPercent = [
    ledger?.agCalibration?.remainingPercent, config?.channels?.antigravity?.remainingPercent,
    config?.quotaPolicy?.agRemainingPct,
  ].find(value => Number.isFinite(value) && value >= 0 && value <= 100) ?? null;

  return {
    channel: 'antigravity', installed, status, statusLabel, activeCooldownCount,
    todayCalls, totalCalls, todayTokens, totalTokens, todayTokensPartial,
    todaySavedAgTokens: count(ledger?.dailySavedAgTokens?.[today] ?? ledger?.todaySavedAgTokens),
    todaySavedAgTurns: count(ledger?.dailySavedAgTurns?.[today] ?? ledger?.todaySavedAgTurns),
    remainingPercent,
    note: '本机 Antigravity 安装状态 + Nagi 账本统计' +
      (todayTokensPartial ? '（今日 Token 仅含近期明细）' : ''),
  };
}

export function probeCodeBuddyQuota({ health, ledger, slotId, runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  health ??= loadHealth(path.join(runtimeDir, 'health-state.json'));
  ledger ??= loadUsageLedger(runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_USAGE_LEDGER_PATH : path.join(runtimeDir, 'usage-ledger.json'));
  // P1-07: Isolate corrupted cb-accounts/pool.json so it marks CodeBuddy unavailable without crashing Codex/OFM dispatch.
  let accounts = [];
  let poolError = null;
  try {
    accounts = listAccounts({ runtimeDir, health, ledger });
  } catch (err) {
    poolError = err?.message || String(err);
  }
  const activeSlot = accounts.find((account) => account.active)?.id ?? null;
  // P1-03: Primary balance always tracks activeSlot when managed accounts exist; avoid slot mismatch on main card.
  const effectiveSlot = accounts.length > 0 ? activeSlot ?? accounts[0].id : slotId ?? 'default';
  const calibration = computeCalibratedCodeBuddyBalance(ledger, { slotId: effectiveSlot });
  const cbDir = path.join(HOME, '.codebuddy');
  const cliInstalled = fs.existsSync(
    path.join(HOME, '.agents', 'nagi-team-runtime', 'codebuddy', 'node_modules', '@tencent-ai', 'codebuddy-code'),
  );
  const hasSessionDir = fs.existsSync(cbDir);
  const chLedger = ledger?.channels?.codebuddy || { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, estimatedCredits: 0, today: 0 };

  let freeCalls = 0;
  let paidCalls = 0;
  for (const [route, stat] of Object.entries(ledger?.models || {})) {
    if (!route.startsWith('codebuddy/')) continue;
    if (route === 'codebuddy/hy4flash-free') freeCalls += stat.calls || 0;
    else paidCalls += stat.calls || 0;
  }

  const nowMs = Date.now();
  const cooldowns = Object.entries(health?.routes || {})
    .filter(([k]) => k.startsWith('codebuddy/'))
    .map(([route]) => ({ route, ...getRouteCooldown(health, route, nowMs) }))
    .filter((x) => x.coolingDown);

  const coolingSlots = accounts.filter((account) => account.coolingDown).length;
  return {
    channel: 'codebuddy',
    accounts,
    activeSlot,
    poolError,
    installed: cliInstalled,
    authenticated: !poolError && cliInstalled && (hasSessionDir || accounts.length > 0),
    status: poolError
      ? 'pool-error'
      : !cliInstalled
        ? 'missing'
        : coolingSlots && coolingSlots === accounts.length
          ? 'cooling-down'
          : cooldowns.length || coolingSlots
            ? 'partial-cooldown'
            : 'ready',
    freeTierLabel: 'hy4flash-free (×0.00 零积分)',
    todayCalls: chLedger.todayDate === new Date().toISOString().slice(0, 10) ? chLedger.today || 0 : 0,
    totalCalls: chLedger.calls || 0,
    failedCalls: chLedger.failed || 0,
    freeCalls,
    paidCalls,
    inputTokens: chLedger.inputTokens || 0,
    outputTokens: chLedger.outputTokens || 0,
    estimatedCredits: chLedger.estimatedCredits || 0,
    calibration,
    remainingCredits: calibration.calibrated ? calibration.estimatedRemaining : null,
    lastCallAt: chLedger.lastAt || null,
    activeCooldownCount: cooldowns.length + coolingSlots,
    note: '精确账户余额以 CodeBuddy/WorkBuddy 控制台为准，此处实时累计本机派单次数与估算积分',
    source: '~/.agents/nagi-team-runtime/usage-ledger.json',
  };
}

const ofmChannels = new Map(createDefaultConfig().models
  .filter(m => m.channel.startsWith('ofm-')).map(m => [m.id, m.channel]));
const countOfm = channel => [...ofmChannels.values()].filter(ch => ch === channel).length;

export async function probeOfmQuota({
  health, ledger, activeProbe = false, homeDir = HOME, directKiloAvailable = true,
} = {}) {
  const gatewayPort = 8326;
  const kiloConfirmed = countOfm('ofm-kilo');
  const statsPath = path.join(homeDir, '.dsh', 'our-free-model', 'stats.json');
  const availPath = path.join(homeDir, '.dsh', 'our-free-model', 'availability.json');
  const keyPath = path.join(homeDir, '.dsh', 'openai-gateway', 'api-key');

  let stats = { requests: 0, failedRequests: 0, todayTotalTokens: 0 };
  try {
    if (fs.existsSync(statsPath)) {
      const s = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
      const todayKey = new Date().toISOString().slice(0, 10);
      stats = {
        requests: s.requests || 0,
        failedRequests: s.failedRequests || 0,
        todayTotalTokens: s.days?.[todayKey]?.total || 0,
      };
    }
  } catch {
    // Ignore parse error.
  }

  let gatewayOnline = activeProbe ? false : null;
  let gatewayConfigured = fs.existsSync(keyPath);
  let gatewayModelCount = 0;
  const gatewayCheckedAt = activeProbe ? new Date().toISOString() : null;

  if (activeProbe && gatewayConfigured) {
    let key = '';
    try { key = fs.readFileSync(keyPath, 'utf8').trim(); } catch { /* No usable key. */ }
    gatewayConfigured = Boolean(key);
    if (gatewayConfigured) {
      try {
        const res = await fetch('http://127.0.0.1:' + gatewayPort + '/v1/models', {
          headers: { authorization: 'Bearer ' + key }, redirect: 'error',
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          const { data } = await res.json();
          gatewayModelCount = Array.isArray(data) ? data.length : 0;
          gatewayOnline = gatewayModelCount > 0;
        } else {
          await res.body?.cancel();
        }
      } catch { /* A failed probe leaves the gateway offline. */ }
    }
  }

  let availTimestamp = null;
  try {
    if (fs.existsSync(availPath)) {
      const a = JSON.parse(fs.readFileSync(availPath, 'utf8'));
      if (a.at) availTimestamp = new Date(a.at).toISOString();
    }
  } catch {
    // Ignore.
  }

  const nowMs = Date.now();
  const ofmCooldowns = Object.entries(health?.routes || {})
    .filter(([k]) => ofmChannels.has(k))
    .map(([route]) => ({ route, ...getRouteCooldown(health, route, nowMs) }))
    .filter((x) => x.coolingDown);

  const ledgerCalls =
    (ledger?.channels?.['ofm-kilo']?.calls || 0) +
    (ledger?.channels?.['ofm-eac']?.calls || 0) +
    (ledger?.channels?.['ofm-minimax']?.calls || 0) +
    (ledger?.channels?.ofm?.calls || 0);

  const kiloCooling = ofmCooldowns.filter(({ route }) => ofmChannels.get(route) === 'ofm-kilo').length;
  const availableKiloCount = directKiloAvailable || gatewayOnline ? kiloConfirmed - kiloCooling : 0;
  const readyCount = gatewayOnline || (gatewayOnline === null && directKiloAvailable)
    ? ofmChannels.size - ofmCooldowns.length : availableKiloCount;
  const [status, statusLabel] = gatewayOnline === true ? ['gateway-online', '网关在线（全通道）']
    : !availableKiloCount ? ['gateway-offline', '网关离线']
    : gatewayOnline === false ? ['direct-kilo-fallback', '网关离线 · Kilo 直连可用']
    : ['snapshot', '待探测 · Kilo 直连可用'];
  const statusHint = status === 'direct-kilo-fallback'
    ? `本机 ${gatewayPort} DSH/OpenCode 网关不可用，EAC/MiniMax 暂不可用；${availableKiloCount} 条 Kilo 免费路线仍可直连使用`
    : statusLabel;
  return {
    channel: 'ofm',
    confirmedTotal: ofmChannels.size,
    kiloConfirmed, availableKiloCount, readyCount,
    eacConfirmed: countOfm('ofm-eac'),
    minimaxConfirmed: countOfm('ofm-minimax'),
    gatewayConfigured,
    gatewayOnline,
    gatewayPort,
    gatewayModelCount,
    gatewayCheckedAt,
    directKiloAvailable: directKiloAvailable && availableKiloCount > 0,
    status, statusLabel, statusHint,
    dshStatsRequests: stats.requests,
    dshStatsFailed: stats.failedRequests,
    dshTodayTokens: stats.todayTotalTokens,
    nagiDispatchCalls: ledgerCalls,
    availabilityAt: availTimestamp,
    activeCooldownCount: ofmCooldowns.length,
    cooldownRoutes: ofmCooldowns,
    source: '~/.dsh/our-free-model/stats.json + health-state.json',
  };
}

export async function collectAllQuotas({
  configPath = DEFAULT_CONFIG_PATH,
  config = fs.existsSync(configPath) ? loadConfig(configPath) : undefined,
  env = process.env,
  agDir = env?.NAGI_AG_DIR,
  runtimeDir = DEFAULT_RUNTIME_DIR,
  healthPath = runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_HEALTH_PATH : path.join(runtimeDir, 'health-state.json'),
  ledgerPath = runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_USAGE_LEDGER_PATH : path.join(runtimeDir, 'usage-ledger.json'),
  cbSlotId,
  activeProbe = false,
} = {}) {
  const health = loadHealth(healthPath);
  const ledger = loadUsageLedger(ledgerPath);
  // An active gateway probe may take seconds. Sample Codex after it so an
  // older dashboard response cannot overwrite a newer watcher update.
  const ofm = await probeOfmQuota({ health, ledger, activeProbe });
  const codex = probeCodexQuota({ health, runtimeDir });
  const codebuddy = probeCodeBuddyQuota({ health, ledger, runtimeDir, slotId: cbSlotId });
  const providers = probeFreeApiProviders(config, env);
  return {
    collectedAt: new Date().toISOString(),
    activeProbe,
    codex,
    codebuddy,
    antigravity: probeAntigravityQuota({ config, health, ledger, runtimeDir, agDir }),
    freeApi: {
      configuredCount: providers.filter(p => p.configured).length,
      enabledCount: providers.filter(p => p.enabled).length,
      providers,
    },
    ofm,
  };
}
