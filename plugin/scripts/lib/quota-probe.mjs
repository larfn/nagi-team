import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_HEALTH_PATH, getRouteCooldown, loadHealth } from './resilience.mjs';
import { DEFAULT_USAGE_LEDGER_PATH, loadUsageLedger } from './config-store.mjs';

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

export function probeCodexQuota({ health } = {}) {
  const sessionsDir = path.join(HOME, '.codex', 'sessions');
  const authPath = path.join(HOME, '.codex', 'auth.json');
  const authenticated = fs.existsSync(authPath);
  const files = listJsonlByMtime(sessionsDir, 10);

  let latestRateLimit = null;
  let latestRateLimitAt = null;
  let latestUsageError = null;
  let latestUsageErrorAt = null;
  let latestTotalTokens = 0;

  for (const { fp } of files) {
    let lines;
    try {
      const stat = fs.statSync(fp);
      // Read up to last 512 KB for speed.
      const readSize = Math.min(stat.size, 512 * 1024);
      const fd = fs.openSync(fp, 'r');
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      fs.closeSync(fd);
      lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    } catch {
      continue;
    }

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('rate_limits') && !line.includes('usage_limit_exceeded') && !line.includes('usage limit')) {
        continue;
      }
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = ev.timestamp ? Date.parse(ev.timestamp) : 0;
      const payload = ev.payload || {};
      if (payload.type === 'task_complete' && payload.error?.codex_error_info === 'usage_limit_exceeded') {
        if (!latestUsageErrorAt || ts > latestUsageErrorAt) {
          latestUsageError = payload.error.message;
          latestUsageErrorAt = ts;
        }
      }
      if (payload.type === 'token_count') {
        if (payload.info?.total_token_usage?.total_tokens && !latestTotalTokens) {
          latestTotalTokens = payload.info.total_token_usage.total_tokens;
        }
        const rl = payload.rate_limits;
        if (rl && (rl.primary || rl.secondary)) {
          if (!latestRateLimitAt || ts > latestRateLimitAt) {
            latestRateLimit = rl;
            latestRateLimitAt = ts;
          }
        }
      }
    }
  }

  const nowMs = Date.now();
  const primaryResetMs = latestRateLimit?.primary?.resets_at ? latestRateLimit.primary.resets_at * 1000 : null;
  const primaryWindowMs = (latestRateLimit?.primary?.window_minutes ?? 300) * 60 * 1000;
  const primaryWindowStartMs = primaryResetMs != null ? primaryResetMs - primaryWindowMs : null;
  const secondaryResetMs = latestRateLimit?.secondary?.resets_at ? latestRateLimit.secondary.resets_at * 1000 : null;

  const primaryExpired = primaryResetMs != null && primaryResetMs <= nowMs;
  const secondaryExpired = secondaryResetMs != null && secondaryResetMs <= nowMs;

  // A usage_limit_exceeded error only overrides rate_limits if it happened AFTER the latest valid
  // token_count snapshot AND inside the current (unexpired) 5h window.
  const hitLimitRecently =
    Boolean(latestUsageErrorAt) &&
    !primaryExpired &&
    latestUsageErrorAt > (latestRateLimitAt ?? 0) &&
    (primaryWindowStartMs == null || latestUsageErrorAt >= primaryWindowStartMs);

  let primaryUsedPercent = latestRateLimit?.primary?.used_percent ?? null;
  if (primaryExpired) primaryUsedPercent = 0;
  else if (hitLimitRecently) primaryUsedPercent = 100;

  let secondaryUsedPercent = latestRateLimit?.secondary?.used_percent ?? null;
  if (secondaryExpired) secondaryUsedPercent = 0;

  // Extract human-readable reset hint from error text if no numeric reset timestamp
  const resetHintMatch = latestUsageError ? /try again at ([^.]+)/i.exec(latestUsageError) : null;

  // Check if any codex route is currently cooling down in health-state.json
  const codexCooldowns = Object.entries(health?.routes || {})
    .filter(([k]) => k.startsWith('codex/'))
    .map(([route]) => ({ route, ...getRouteCooldown(health, route, nowMs) }))
    .filter((x) => x.coolingDown);

  return {
    channel: 'codex',
    authenticated,
    planType: latestRateLimit?.plan_type || 'plus',
    status: !authenticated
      ? 'unauthenticated'
      : primaryUsedPercent === 100
        ? 'exhausted'
        : codexCooldowns.length > 0
          ? 'cooling-down'
          : 'ready',
    primaryWindow: {
      label: '5 小时限额窗口',
      windowMinutes: latestRateLimit?.primary?.window_minutes ?? 300,
      usedPercent: primaryUsedPercent,
      remainingPercent: primaryUsedPercent != null ? Math.max(0, 100 - primaryUsedPercent) : null,
      resetsAt: primaryResetMs ? new Date(primaryResetMs).toISOString() : null,
      resetExpired: primaryExpired,
      resetHint: resetHintMatch?.[1] || null,
    },
    secondaryWindow: {
      label: '周限额窗口',
      windowMinutes: latestRateLimit?.secondary?.window_minutes ?? 10080,
      usedPercent: secondaryUsedPercent,
      remainingPercent: secondaryUsedPercent != null ? Math.max(0, 100 - secondaryUsedPercent) : null,
      resetsAt: secondaryResetMs ? new Date(secondaryResetMs).toISOString() : null,
      resetExpired: secondaryExpired,
    },
    credits: latestRateLimit?.credits || { has_credits: false, unlimited: false, balance: '0' },
    lastSnapshotAt: latestRateLimitAt ? new Date(latestRateLimitAt).toISOString() : null,
    lastLimitError: hitLimitRecently ? latestUsageError : null,
    latestSessionTokens: latestTotalTokens,
    activeCooldownCount: codexCooldowns.length,
    source: '~/.codex/sessions/*.jsonl',
  };
}

export function probeCodeBuddyQuota({ health, ledger } = {}) {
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

  return {
    channel: 'codebuddy',
    installed: cliInstalled,
    authenticated: cliInstalled && hasSessionDir,
    status: !cliInstalled ? 'missing' : cooldowns.length > 0 ? 'partial-cooldown' : 'ready',
    freeTierLabel: 'hy4flash-free (×0.00 零积分)',
    todayCalls: chLedger.todayDate === new Date().toISOString().slice(0, 10) ? chLedger.today || 0 : 0,
    totalCalls: chLedger.calls || 0,
    failedCalls: chLedger.failed || 0,
    freeCalls,
    paidCalls,
    inputTokens: chLedger.inputTokens || 0,
    outputTokens: chLedger.outputTokens || 0,
    estimatedCredits: chLedger.estimatedCredits || 0,
    lastCallAt: chLedger.lastAt || null,
    activeCooldownCount: cooldowns.length,
    note: '精确账户余额以 CodeBuddy/WorkBuddy 控制台为准，此处实时累计本机派单次数与估算积分',
    source: '~/.agents/nagi-team-runtime/usage-ledger.json',
  };
}

export async function probeOfmQuota({ health, ledger, activeProbe = false } = {}) {
  const statsPath = path.join(HOME, '.dsh', 'our-free-model', 'stats.json');
  const availPath = path.join(HOME, '.dsh', 'our-free-model', 'availability.json');
  const keyPath = path.join(HOME, '.dsh', 'openai-gateway', 'api-key');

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

  let gatewayOnline = null;
  let gatewayModelCount = 0;
  let gatewayCheckedAt = null;

  if (activeProbe && fs.existsSync(keyPath)) {
    gatewayCheckedAt = new Date().toISOString();
    try {
      const key = fs.readFileSync(keyPath, 'utf8').trim();
      const res = await fetch('http://127.0.0.1:8326/v1/models', {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const data = await res.json();
        gatewayOnline = true;
        gatewayModelCount = Array.isArray(data.data) ? data.data.length : 0;
      } else {
        gatewayOnline = false;
      }
    } catch {
      gatewayOnline = false;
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
    .filter(([k]) => k.startsWith('our-free-model/') || k.startsWith('minimax/'))
    .map(([route]) => ({ route, ...getRouteCooldown(health, route, nowMs) }))
    .filter((x) => x.coolingDown);

  const ledgerCalls =
    (ledger?.channels?.['ofm-kilo']?.calls || 0) +
    (ledger?.channels?.['ofm-eac']?.calls || 0) +
    (ledger?.channels?.['ofm-minimax']?.calls || 0) +
    (ledger?.channels?.ofm?.calls || 0);

  return {
    channel: 'ofm',
    confirmedTotal: 26,
    kiloConfirmed: 11,
    eacConfirmed: 13,
    minimaxConfirmed: 2,
    gatewayOnline,
    gatewayModelCount,
    gatewayCheckedAt,
    directKiloAvailable: true,
    status: gatewayOnline === true ? 'gateway-online' : gatewayOnline === false ? 'direct-kilo-fallback' : 'snapshot',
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
  healthPath = DEFAULT_HEALTH_PATH,
  ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
  activeProbe = false,
} = {}) {
  const health = loadHealth(healthPath);
  const ledger = loadUsageLedger(ledgerPath);
  const [codex, codebuddy, ofm] = await Promise.all([
    Promise.resolve(probeCodexQuota({ health })),
    Promise.resolve(probeCodeBuddyQuota({ health, ledger })),
    probeOfmQuota({ health, ledger, activeProbe }),
  ]);
  return {
    collectedAt: new Date().toISOString(),
    activeProbe,
    codex,
    codebuddy,
    ofm,
  };
}
