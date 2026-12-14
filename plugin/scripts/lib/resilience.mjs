import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const DEFAULT_RUNTIME_DIR = path.join(
  process.env.NAGI_RUNTIME_DIR || path.join(process.env.USERPROFILE || os.homedir(), '.agents', 'nagi-team-runtime'),
);

export const DEFAULT_HEALTH_PATH = path.join(DEFAULT_RUNTIME_DIR, 'health-state.json');

export function parseRetryAfterMs(raw, nowMs = Date.now()) {
  if (raw == null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return Math.min(Math.max(Math.round(Number(text) * 1000), 1000), 3600_000);
  }
  const dateMs = Date.parse(text);
  if (!Number.isNaN(dateMs) && dateMs > nowMs) {
    return Math.min(Math.max(dateMs - nowMs, 1000), 3600_000);
  }
  return undefined;
}

export function isCodexCatalogError(message) {
  return /\bmodel(?:_not_in_accessible_catalog|_not_found|-not-found)\b/i.test(message);
}

// Both the native fallback chain and the unified dispatcher must agree about
// replaying a rejected turn. Setup events and input billing alone aren't output.
export function hasCodexProgress(attempt, content = attempt.content) {
  if (content?.trim() || attempt.hasOutputOrTool || attempt.usage?.output_tokens > 0 ||
      attempt.outputTokens > 0 || attempt.realUsage?.outputTokens > 0) return true;
  if (!attempt.threadId) return false;
  if (isCodexCatalogError(attempt.errorCategory) || isCodexCatalogError(attempt.errorMessage)) return false;
  return attempt.firstEventMs != null || attempt.firstOutputMs != null || attempt.realUsage?.totalTokens > 0;
}

export function classifyFailure({
  http,
  upstreamHttp,
  errorCode,
  message = '',
  timedOut,
  transportCode,
  exitCode,
  hasContent = false,
} = {}) {
  const text = `${errorCode ?? ''} ${message ?? ''}`.toLowerCase();
  const status = upstreamHttp ?? http;

  if (timedOut) return 'timed-out';
  if (
    status === 402 ||
    /quota_exceeded|insufficient_balance|insufficient balance|usage limit|hit your usage limit|purchase more credits|credit.*exhausted|余额不足|额度/.test(text)
  ) {
    return 'quota-exceeded';
  }
  if (
    status === 429 ||
    /rate_limit|rate-limit|rate limit|too many requests|temporarily rate-limited|限流/.test(text)
  ) {
    return 'rate-limited';
  }
  if (
    status === 401 ||
    status === 403 ||
    /unauthorized|forbidden|invalid.?api.?key|not logged in|login required|authentication failed|unauthenticated|未登录|认证失败/.test(text)
  ) {
    return 'auth-failed';
  }
  if (
    /context.?length|maximum context|too many tokens|token limit|prompt is too long|input.*too (?:long|large)|max.?tokens|exceeds.*context|上下文过长|超出.*上下文/.test(text)
  ) {
    return 'context-length-exceeded';
  }
  if (
    /invalid.?json|json.?parse|schema.?error|malformed.?json|format.?error|unexpected token.*json|格式错误|无法解析/.test(text)
  ) {
    return 'format-error';
  }
  if (
    ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH'].includes(transportCode) ||
    /econnrefused|connect refused|无法连接到远程服务器/.test(text)
  ) {
    return 'gateway-down';
  }
  if (
    transportCode ||
    /transport|econnreset|etimedout|socket hang up|stream disconnected|fetch failed/.test(text)
  ) {
    return 'transport-error';
  }
  if (status && status >= 500) {
    return 'upstream-5xx';
  }
  if (!hasContent && (exitCode === 0 || status === 200)) {
    return 'empty-output';
  }
  return 'process-error';
}

export function loadHealth(statePath = DEFAULT_HEALTH_PATH) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.routes && typeof parsed.routes === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable file starts fresh.
  }
  return { version: 1, updatedAt: new Date().toISOString(), routes: {} };
}

function writeHealthUnlocked(state, statePath = DEFAULT_HEALTH_PATH) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmpPath, statePath);
  } catch {
    fs.copyFileSync(tmpPath, statePath);
    fs.rmSync(tmpPath, { force: true });
  }
}

export function saveHealth(state, statePath = DEFAULT_HEALTH_PATH) {
  withJsonFileLock(statePath, () => {
    writeHealthUnlocked(state, statePath);
  });
}

export function getRouteCooldown(state, routeKey, nowMs = Date.now()) {
  const entry = state?.routes?.[routeKey];
  if (!entry || !entry.cooldownUntil) {
    return { coolingDown: false, remainingSec: 0 };
  }
  const untilMs = Date.parse(entry.cooldownUntil);
  if (Number.isNaN(untilMs) || untilMs <= nowMs) {
    return { coolingDown: false, remainingSec: 0 };
  }
  return {
    coolingDown: true,
    untilIso: entry.cooldownUntil,
    reason: entry.lastCategory ?? 'unknown',
    remainingSec: Math.ceil((untilMs - nowMs) / 1000),
  };
}

export function computeRouteHealthScore(entry) {
  const outcomes = Array.isArray(entry?.recentOutcomes) ? entry.recentOutcomes : [];
  const sampleCount = outcomes.length;
  const successes = outcomes.filter((v) => v === 1).length;
  const successRatePct = sampleCount > 0 ? Math.round((successes / sampleCount) * 100) : null;
  const consecutiveFailures = entry?.consecutiveFailures || 0;
  const needsRecheck = Boolean(entry?.needsRecheck || consecutiveFailures >= 3);
  return { sampleCount, successes, successRatePct, consecutiveFailures, needsRecheck };
}

export function recordRouteSuccess(state, routeKey, nowMs = Date.now()) {
  state.routes ??= {};
  const prev = state.routes[routeKey] ?? {};
  const prevOutcomes = Array.isArray(prev.recentOutcomes) ? prev.recentOutcomes : [];
  const recentOutcomes = [1, ...prevOutcomes].slice(0, 10);
  const successes = recentOutcomes.filter((v) => v === 1).length;
  state.routes[routeKey] = {
    consecutiveFailures: 0,
    lastCategory: null,
    cooldownUntil: null,
    needsRecheck: false,
    recentOutcomes,
    successRatePct: Math.round((successes / recentOutcomes.length) * 100),
    lastSuccessAt: new Date(nowMs).toISOString(),
  };
}

export function recordRouteFailure(state, routeKey, { category, http, retryAfter, message, nowMs = Date.now() }) {
  // Account keys share the route state machine without cooling the underlying model.
  if (routeKey.startsWith('codebuddy:')) {
    const status = Number(http ?? category);
    if (status === 402) category = 'quota-exceeded';
    if (status === 429) category = 'rate-limited';
  }
  state.routes ??= {};
  const prev = state.routes[routeKey] ?? { consecutiveFailures: 0 };
  const failures = (prev.consecutiveFailures ?? 0) + 1;
  const prevOutcomes = Array.isArray(prev.recentOutcomes) ? prev.recentOutcomes : [];
  const recentOutcomes = [0, ...prevOutcomes].slice(0, 10);
  const successes = recentOutcomes.filter((v) => v === 1).length;

  let cooldownMs = 0;
  const retryAfterMs = parseRetryAfterMs(retryAfter, nowMs);
  if (retryAfterMs) {
    cooldownMs = retryAfterMs;
  } else if (category === 'quota-exceeded') {
    cooldownMs = 15 * 60 * 1000;
  } else if (category === 'rate-limited') {
    cooldownMs = Math.min(120_000 * 2 ** (failures - 1), 15 * 60 * 1000);
  } else if (category === 'auth-failed') {
    cooldownMs = 5 * 60 * 1000;
  } else if (category === 'timed-out' || category === 'transport-error' || category === 'upstream-5xx') {
    if (failures >= 2) {
      cooldownMs = Math.min(90_000 * 2 ** (failures - 2), 10 * 60 * 1000);
    }
  }

  const cooldownUntil = cooldownMs > 0 ? new Date(nowMs + cooldownMs).toISOString() : null;
  const needsRecheck = failures >= 3;
  state.routes[routeKey] = {
    consecutiveFailures: failures,
    lastCategory: category,
    lastMessage: message ? String(message).slice(0, 300) : undefined,
    lastFailureAt: new Date(nowMs).toISOString(),
    cooldownUntil,
    needsRecheck,
    recentOutcomes,
    successRatePct: Math.round((successes / recentOutcomes.length) * 100),
    lastSuccessAt: prev.lastSuccessAt ?? null,
  };
  return { cooldownMs, cooldownUntil, consecutiveFailures: failures, needsRecheck };
}

export function orderRoutesByHealth(routes, state, { ignoreCooldown = false, nowMs = Date.now() } = {}) {
  if (ignoreCooldown) {
    return { active: [...routes], demoted: [], skipped: [] };
  }
  const healthy = [];
  const demoted = [];
  const skipped = [];
  for (const route of routes) {
    const cd = getRouteCooldown(state, route, nowMs);
    if (cd.coolingDown) {
      skipped.push({ route, ...cd });
      continue;
    }
    const score = computeRouteHealthScore(state?.routes?.[route]);
    if (score.needsRecheck) {
      demoted.push(route);
    } else {
      healthy.push(route);
    }
  }
  // Demoted (needsRecheck >= 3 consecutive failures) routes are pushed to the tail behind healthy routes.
  const active = [...healthy, ...demoted];
  if (active.length === 0 && skipped.length > 0) {
    const sorted = [...skipped].sort((a, b) => a.remainingSec - b.remainingSec);
    return { active: [sorted[0].route], demoted: [], skipped: sorted.slice(1) };
  }
  return { active, demoted, skipped };
}

export function killProcessTree(pid, child) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const res = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5000,
    });
    if (res.status === 0) return true;
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
      return true;
    } catch {
      // Fall back to direct child kill.
    }
  }
  try {
    // Tracker-initiated cancellation has only the PID. taskkill can be unavailable
    // in restricted Windows sessions even when we can still stop our own child.
    return child ? child.kill('SIGKILL') : process.kill(pid, 'SIGKILL');
  } catch {
    return false;
  }
}

export function findCodexBinary(explicitPath) {
  if (explicitPath) {
    fs.accessSync(explicitPath, fs.constants.R_OK);
    return explicitPath;
  }
  if (process.env.NAGI_CODEX_BIN && fs.existsSync(process.env.NAGI_CODEX_BIN)) {
    return process.env.NAGI_CODEX_BIN;
  }
  // 1. On Windows, prefer Codex Desktop's native codex.exe (CODEX_CLI_PATH / WindowsApps)
  // over potentially stale npm .cmd shims in PATH.
  if (process.platform === 'win32') {
    const configPath = path.join(process.env.USERPROFILE || os.homedir(), '.codex', 'config.toml');
    try {
      const text = fs.readFileSync(configPath, 'utf8');
      const match = /^\s*CODEX_CLI_PATH[ \t]*=[ \t]*['"]([^'"\r\n]+)['"]/m.exec(text);
      if (match?.[1] && fs.existsSync(match[1])) return match[1];
    } catch {
      // Ignore missing config.
    }
    const winApps = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'WindowsApps');
    try {
      const dirs = [];
      for (const dir of fs.readdirSync(winApps)) {
        const match = /^OpenAI\.Codex_(\d+(?:\.\d+){0,3})(?:_|$)/i.exec(dir);
        if (match) dirs.push({ dir, version: match[1].split('.').map(Number) });
      }
      dirs.sort((a, b) => {
        for (let i = 0; i < 4; i++) {
          const diff = (b.version[i] ?? 0) - (a.version[i] ?? 0);
          if (diff) return diff;
        }
        return 0;
      });
      for (const { dir } of dirs) {
        const candidate = path.join(winApps, dir, 'app', 'resources', 'codex.exe');
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // WindowsApps may not be listable under restricted accounts; fall through.
    }
  }
  // 2. Check PATH via where.exe / which
  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  const found = spawnSync(locator, ['codex'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
  if (found.status === 0 && found.stdout) {
    const candidates = found.stdout.split(/\r?\n/).map((s) => s.trim()).filter((p) => p && fs.existsSync(p));
    if (process.platform === 'win32') {
      const preferred =
        candidates.find((p) => /\.exe$/i.test(p)) ||
        candidates.find((p) => /\.(cmd|bat)$/i.test(p));
      if (preferred) return preferred;
    } else if (candidates[0]) {
      return candidates[0];
    }
  }
  throw new Error('未找到 Codex CLI（可通过 --codex-bin 或 NAGI_CODEX_BIN 指定路径）');
}

function isLockPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function normalizeLockTarget(filePath) {
  const resolved = path.resolve(String(filePath));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getFileLocksDir(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'file-locks');
}

export function updateHealthLocked(healthPath = DEFAULT_HEALTH_PATH, mutator) {
  return withJsonFileLock(
    healthPath,
    () => {
      const current = loadHealth(healthPath);
      const result = mutator ? mutator(current) : current;
      writeHealthUnlocked(current, healthPath);
      return result;
    },
    { timeoutMs: 2500 },
  );
}

export function acquireFileLocks(
  filePaths = [],
  { ownerId = `pid-${process.pid}`, ownerRoute = 'subagent', runtimeDir = DEFAULT_RUNTIME_DIR } = {},
) {
  const byNorm = new Map();
  for (const p of filePaths || []) {
    if (!p) continue;
    const resolved = path.resolve(String(p));
    const norm = normalizeLockTarget(resolved);
    if (!byNorm.has(norm)) byNorm.set(norm, resolved);
  }
  const uniquePaths = [...byNorm.values()];
  if (uniquePaths.length === 0) {
    return { lockedPaths: [], release: () => {} };
  }
  const locksDir = getFileLocksDir(runtimeDir);
  fs.mkdirSync(locksDir, { recursive: true });
  const acquired = [];
  const ownerToken = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const sab = new Int32Array(new SharedArrayBuffer(4));

  const release = () => {
    for (const lockFile of acquired) {
      try {
        const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (cur?.ownerToken && cur.ownerToken !== ownerToken) continue;
      } catch {}
      try { fs.rmSync(lockFile, { force: true }); } catch {}
    }
    acquired.length = 0;
  };

  for (const target of uniquePaths) {
    const norm = normalizeLockTarget(target);
    const hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16);
    const lockFile = path.join(locksDir, `${hash}.lock.json`);
    const payload = JSON.stringify({
      lockKey: hash,
      filePath: target,
      ownerId,
      ownerRoute,
      ownerToken,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }, null, 2) + '\n';

    let created = false;
    for (let attempt = 0; attempt < 4 && !created; attempt++) {
      try {
        const fd = fs.openSync(lockFile, 'wx');
        fs.writeSync(fd, payload, 0, 'utf8');
        fs.closeSync(fd);
        acquired.push(lockFile);
        created = true;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          release();
          throw err;
        }
        // Check if existing lock holder is still alive; wait briefly if freshly created & being written
        let holder = null;
        let ageMs = 999999;
        try {
          const st = fs.statSync(lockFile);
          ageMs = Date.now() - st.mtimeMs;
          holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        } catch {
          // If file was just created < 300ms ago, wait briefly rather than deleting mid-write!
          if (ageMs < 300) {
            try { Atomics.wait(sab, 0, 0, 40); } catch {}
            continue;
          }
        }
        if (!holder || !isLockPidAlive(holder.pid)) {
          try { fs.rmSync(lockFile, { force: true }); } catch {}
          continue;
        }
        release();
        const conflictErr = new Error(
          `工作区文件锁冲突：${target} 正被 ${holder.ownerRoute || holder.ownerId} (PID ${holder.pid}) 写入锁定`,
        );
        conflictErr.code = 'NAGI_FILE_LOCKED';
        conflictErr.holder = holder;
        throw conflictErr;
      }
    }
    if (!created) {
      release();
      throw new Error(`无法获取工作区文件锁：${target}`);
    }
  }

  return { lockedPaths: uniquePaths, release };
}

export function listActiveFileLocks(runtimeDir = DEFAULT_RUNTIME_DIR) {
  const locksDir = getFileLocksDir(runtimeDir);
  if (!fs.existsSync(locksDir)) return [];
  const active = [];
  for (const name of fs.readdirSync(locksDir)) {
    if (!name.endsWith('.lock.json')) continue;
    const fp = path.join(locksDir, name);
    try {
      const st = fs.statSync(fp);
      const ageMs = Date.now() - st.mtimeMs;
      let holder = null;
      try {
        holder = JSON.parse(fs.readFileSync(fp, 'utf8'));
      } catch {
        // Skip brand-new lock files still being written (< 500ms) instead of deleting them!
        if (ageMs < 500) continue;
      }
      if (!holder || !isLockPidAlive(holder.pid)) {
        fs.rmSync(fp, { force: true });
        continue;
      }
      active.push(holder);
    } catch {
      // Ignore transient stat/unlink races
    }
  }
  return active;
}

/**
 * Lightweight spin-lock protecting read-modify-write on shared JSON runtime files
 * (usage-ledger.json, health-state.json, dispatch-traces.json) across concurrent subagents.
 */
export function withJsonFileLock(targetPath, fn, { timeoutMs = 2000, staleMs = 6000 } = {}) {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
  let acquired = false;
  const sab = new Int32Array(new SharedArrayBuffer(4));

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${token}\n`, 0, 'utf8');
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs > staleMs) {
          let holderPid = null;
          try {
            holderPid = Number(String(fs.readFileSync(lockPath, 'utf8')).split(':')[0]);
          } catch {}
          // P1: NEVER steal/delete a lock still held by a confirmed-alive PID!
          if (!holderPid || !isLockPidAlive(holderPid)) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        }
      } catch {}
      try {
        Atomics.wait(sab, 0, 0, 20);
      } catch {
        break;
      }
    }
  }

  if (!acquired) {
    const lockErr = new Error(`JSON 文件锁获取超时（${timeoutMs}ms）：${targetPath}`);
    lockErr.code = 'NAGI_JSON_LOCK_TIMEOUT';
    throw lockErr;
  }

  try {
    return fn();
  } finally {
    try {
      const cur = fs.readFileSync(lockPath, 'utf8').trim();
      if (cur === token) fs.rmSync(lockPath, { force: true });
    } catch {}
  }
}
