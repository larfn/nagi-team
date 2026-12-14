import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_RUNTIME_DIR, withJsonFileLock } from './resilience.mjs';

const HOME = process.env.USERPROFILE || os.homedir();
export const CODEX_SESSIONS_DIR = process.env.NAGI_CODEX_SESSIONS_DIR || path.join(HOME, '.codex', 'sessions');

function codexQuotaWindow(raw, defaultMinutes) {
  const resetMs = Number(raw?.resets_at) * 1000;
  const resetsAt = resetMs > 0 && resetMs <= 8.64e15 ? new Date(resetMs).toISOString() : null;
  const usedPercent = Number.isFinite(raw?.used_percent) ? raw.used_percent : null;
  return {
    windowMinutes: raw?.window_minutes ?? defaultMinutes,
    usedPercent,
    remainingPercent: usedPercent == null ? null : Math.max(0, 100 - usedPercent),
    resetsAt,
  };
}

// Apply resets at display time too: a live file can outlast either window.
export function resolveCodexWindows(snapshot, limitError = snapshot?.limitError, nowMs = Date.now()) {
  const primaryWindow = { ...codexQuotaWindow(null, 300), ...snapshot?.primaryWindow };
  const secondaryWindow = { ...codexQuotaWindow(null, 10080), ...snapshot?.secondaryWindow };
  for (const window of [primaryWindow, secondaryWindow]) {
    window.resetExpired = Date.parse(window.resetsAt) <= nowMs;
    if (window.resetExpired) window.usedPercent = 0;
    window.remainingPercent = window.usedPercent == null ? null : Math.max(0, 100 - window.usedPercent);
  }
  // Only an error inside this 5h window and newer than the token event overrides it.
  const start = Date.parse(primaryWindow.resetsAt) - primaryWindow.windowMinutes * 60000;
  const hit = !primaryWindow.resetExpired && limitError?.at > (Date.parse(snapshot?.updatedAt) || 0) &&
    (!Number.isFinite(start) || limitError.at >= start);
  if (hit) {
    primaryWindow.usedPercent = 100;
    primaryWindow.remainingPercent = 0;
  }
  primaryWindow.resetHint = /try again at ([^.]+)/i.exec(limitError?.message || '')?.[1] || null;
  return { primaryWindow, secondaryWindow, lastLimitError: hit ? limitError.message : null };
}

// Keep errors from error-only rollouts available to the fallback quota scan.
export function readCodexQuotaEvents(filePath, tailBytes) {
  let fd;
  let limitError = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size, mtimeMs } = fs.fstatSync(fd);
    const length = Math.min(size, tailBytes);
    if (!Number.isSafeInteger(length) || length <= 0) return {};
    const buf = Buffer.alloc(length);
    const count = fs.readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8', 0, count).split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('rate_limits') && !lines[i].includes('usage_limit_exceeded')) continue;
      let ev;
      try {
        ev = JSON.parse(lines[i]);
      } catch {
        continue; // Truncated first line or a write still in progress.
      }
      const p = ev?.payload;
      const ts = Date.parse(ev?.timestamp);
      if (!Number.isFinite(ts)) continue;
      if (p?.type === 'task_complete' && p.error?.codex_error_info === 'usage_limit_exceeded') {
        limitError ??= { at: ts, message: p.error.message };
      }
      const rl = p?.rate_limits;
      if (p?.type !== 'token_count' || !rl) continue;
      if (!Number.isFinite(rl.primary?.used_percent) && !Number.isFinite(rl.secondary?.used_percent)) continue;
      const snapshot = {
        updatedAt: new Date(ts).toISOString(),
        sourceFile: filePath,
        sourceMtimeMs: mtimeMs,
        primaryWindow: codexQuotaWindow(rl.primary, 300),
        secondaryWindow: codexQuotaWindow(rl.secondary, 10080),
        planType: rl.plan_type || 'plus',
        credits: rl.credits ?? null,
        latestSessionTokens: p.info?.total_token_usage?.total_tokens ?? 0,
        limitError,
      };
      return { snapshot, limitError };
    }
  } catch {
    // Rollouts may be moved or removed between notification and read.
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  return { limitError };
}

export function readLatestCodexRateLimitTail(filePath, tailBytes = 8192) {
  return readCodexQuotaEvents(filePath, tailBytes).snapshot ?? null;
}

export function readLiveCodexQuota(runtimeDir = DEFAULT_RUNTIME_DIR) {
  try {
    const live = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'codex-live-quota.json'), 'utf8'));
    if (!Number.isFinite(Date.parse(live?.updatedAt))) return null;
    const windows = [live.primaryWindow, live.secondaryWindow];
    if (windows.some((w) => w?.usedPercent != null && !Number.isFinite(w.usedPercent))) return null;
    if (windows.some((w) => Number.isFinite(w?.usedPercent))) return live;
  } catch {}
  return null;
}

export function startCodexSessionWatcher({
  sessionsDir = CODEX_SESSIONS_DIR, runtimeDir = DEFAULT_RUNTIME_DIR, debounceMs = 500, onUpdate,
} = {}) {
  const output = path.join(runtimeDir, 'codex-live-quota.json');
  const watchers = [];
  const pending = new Set();
  const isRollout = (name) => /^rollout-[^/\\]*\.jsonl$/i.test(name);
  let dayDir, yesterdayDir, timer, maxWaitTimer, retryTimer, midnight;
  let stopped = false;

  function newer(a, b) {
    return Date.parse(a.updatedAt) > Date.parse(b.updatedAt) ||
      (a.updatedAt === b.updatedAt && a.sourceMtimeMs > b.sourceMtimeMs);
  }

  function publish(files, { retryOnLockBusy = true } = {}) {
    let next = null;
    let latestErr = null;
    for (const fp of files) {
      const { snapshot, limitError } = readCodexQuotaEvents(fp, 8192);
      if (snapshot && (!next || newer(snapshot, next))) next = snapshot;
      if (limitError && (!latestErr || limitError.at > latestErr.at)) latestErr = limitError;
    }
    if (!next && !latestErr) return null;
    try {
      let changed = false;
      const snapshot = withJsonFileLock(output, () => {
        const prev = readLiveCodexQuota(runtimeDir);
        let candidate = next;
        // P1-02: Merge error-only usage_limit_exceeded events into latest snapshot instead of dropping them.
        if (!candidate && latestErr && prev) {
          candidate = { ...prev, limitError: latestErr };
        } else if (candidate && latestErr && (!candidate.limitError || latestErr.at > candidate.limitError.at)) {
          candidate = { ...candidate, limitError: latestErr };
        }
        if (!candidate) return prev;
        Object.assign(candidate, resolveCodexWindows(candidate));
        if (prev && next && newer(prev, candidate) && (!latestErr || latestErr.at <= (prev.limitError?.at ?? 0))) {
          return prev;
        }
        if (JSON.stringify(prev) === JSON.stringify(candidate)) return prev;
        const tmp = `${output}.${process.pid}.tmp`;
        try {
          fs.writeFileSync(tmp, `${JSON.stringify(candidate, null, 2)}\n`, 'utf8');
          fs.renameSync(tmp, output);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        changed = true;
        return candidate;
      }, { timeoutMs: 500 });
      if (changed && snapshot) onUpdate?.(snapshot);
      return snapshot;
    } catch {
      // P2-01: Bounded background retry when lock contention briefly blocks live snapshot write.
      if (retryOnLockBusy && !stopped) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!stopped) publish(files, { retryOnLockBusy: false });
        }, 300);
        retryTimer.unref();
      }
      return null; // Telemetry must not interrupt the MCP server.
    }
  }

  function collectActiveRollouts() {
    const files = [];
    for (const dir of [dayDir, yesterdayDir]) {
      if (!dir) continue;
      try {
        for (const name of fs.readdirSync(dir)) {
          if (isRollout(name)) files.push(path.join(dir, name));
        }
      } catch {}
    }
    return files;
  }

  function refreshNow() {
    if (stopped) return null;
    clearTimeout(timer);
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
    pending.clear();
    attach();
    try {
      return publish(collectActiveRollouts());
    } catch {
      return null;
    }
  }

  function flushPending() {
    clearTimeout(timer);
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
    if (pending.has(null)) return refreshNow();
    const files = [...pending];
    pending.clear();
    if (files.length) publish(files);
  }

  function schedule(file) {
    pending.add(file);
    clearTimeout(timer);
    timer = setTimeout(flushPending, debounceMs);
    timer.unref();
    // P2-01: Cap continuous-write debounce starvation with a bounded maxWait timer.
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(flushPending, Math.max(debounceMs * 4, 2000));
      maxWaitTimer.unref();
    }
  }

  function attach() {
    for (const watcher of watchers.splice(0)) watcher.close();
    clearTimeout(midnight);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    dayDir = path.resolve(sessionsDir, String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    yesterdayDir = path.resolve(sessionsDir, String(yest.getFullYear()), pad(yest.getMonth() + 1), pad(yest.getDate()));
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    midnight = setTimeout(refreshNow, tomorrow - now);
    midnight.unref();

    // Watch parents too: the next day (or the entire sessions tree) may not exist yet.
    let root = path.resolve(sessionsDir);
    while (!fs.existsSync(root) && path.dirname(root) !== root) root = path.dirname(root);
    for (let dir = dayDir; ; dir = path.dirname(dir)) {
      const child = path.relative(dir, dayDir).split(path.sep)[0];
      try {
        const watcher = fs.watch(dir, { persistent: false }, (event, name) => {
          if (stopped) return;
          if (!name || (child && name === child && event === 'rename')) schedule(null);
          else if (!child && isRollout(name)) schedule(path.join(dir, name));
        });
        watcher.on('error', () => { if (!stopped) schedule(null); });
        watchers.push(watcher);
      } catch {}
      if (dir === root || path.dirname(dir) === dir) break;
    }

    // P1-02: Also watch yesterday's session directory so sessions spanning local midnight stay synced.
    if (yesterdayDir !== dayDir && fs.existsSync(yesterdayDir)) {
      try {
        const yWatcher = fs.watch(yesterdayDir, { persistent: false }, (_event, name) => {
          if (stopped) return;
          if (!name) schedule(null);
          else if (isRollout(name)) schedule(path.join(yesterdayDir, name));
        });
        yWatcher.on('error', () => {});
        watchers.push(yWatcher);
      } catch {}
    }
  }

  refreshNow();
  return {
    refreshNow,
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(maxWaitTimer);
      clearTimeout(retryTimer);
      clearTimeout(midnight);
      pending.clear();
      for (const watcher of watchers.splice(0)) watcher.close();
    },
  };
}

/**
 * Locate Codex rollout session file by threadId (searches newest day folders first).
 */
export function findCodexSessionFile(threadId, { sessionsDir = CODEX_SESSIONS_DIR, maxDays = 30 } = {}) {
  if (!threadId || !fs.existsSync(sessionsDir)) return null;
  const id = String(threadId);
  const dayDirs = [];
  try {
    for (const y of fs.readdirSync(sessionsDir).sort().reverse()) {
      const yDir = path.join(sessionsDir, y);
      if (!fs.statSync(yDir).isDirectory()) continue;
      for (const m of fs.readdirSync(yDir).sort().reverse()) {
        const mDir = path.join(yDir, m);
        if (!fs.statSync(mDir).isDirectory()) continue;
        for (const d of fs.readdirSync(mDir).sort().reverse()) {
          dayDirs.push(path.join(mDir, d));
          if (dayDirs.length >= maxDays) break;
        }
        if (dayDirs.length >= maxDays) break;
      }
      if (dayDirs.length >= maxDays) break;
    }
  } catch {
    return null;
  }
  for (const dir of dayDirs) {
    try {
      const hit = fs.readdirSync(dir).find((n) => n.includes(id) && n.endsWith('.jsonl'));
      if (hit) return path.join(dir, hit);
    } catch {}
  }
  return null;
}

/**
 * Read REAL Codex token usage and 5h/weekly quota consumption from the local rollout session file.
 * Works even when the attempt timed out / was killed (honest wasted-cost accounting).
 * `sinceIso` restricts quota delta to events after a timestamp (e.g. for a resumed turn).
 */
export function readCodexSessionUsage(threadId, { sinceIso = null, sessionsDir = CODEX_SESSIONS_DIR } = {}) {
  const fp = findCodexSessionFile(threadId, { sessionsDir });
  if (!fp) return null;
  let lines;
  try {
    lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
  const sinceMs = sinceIso ? Date.parse(sinceIso) : null;
  let first = null;
  let last = null;
  let baseline = null;
  for (const line of lines) {
    if (!line.includes('"token_count"')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const p = ev?.payload;
    if (p?.type !== 'token_count' || !p.info?.total_token_usage) continue;
    const ts = Date.parse(ev.timestamp || '');
    const snap = {
      at: ev.timestamp,
      total: p.info.total_token_usage,
      primaryUsedPct: p.rate_limits?.primary?.used_percent ?? null,
      secondaryUsedPct: p.rate_limits?.secondary?.used_percent ?? null,
    };
    if (sinceMs != null && !Number.isNaN(ts) && ts < sinceMs) {
      baseline = snap;
      continue;
    }
    if (!first) first = snap;
    last = snap;
  }
  if (!last) return null;
  const base = baseline?.total || null;
  const t = last.total;
  const sub = (k) => Math.max(0, Number(t[k] || 0) - Number(base?.[k] || 0));
  const inputTokens = sub('input_tokens');
  const cachedInputTokens = sub('cached_input_tokens');
  const outputTokens = sub('output_tokens');
  const reasoningTokens = sub('reasoning_output_tokens');
  const startPrimary = baseline?.primaryUsedPct ?? (first && first !== last ? first.primaryUsedPct : null);
  const startSecondary = baseline?.secondaryUsedPct ?? (first && first !== last ? first.secondaryUsedPct : null);
  const quotaDeltaBaselineMissing = startPrimary == null;
  return {
    sessionFile: fp,
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens),
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens,
    primaryUsedPctStart: startPrimary,
    primaryUsedPctEnd: last.primaryUsedPct,
    quotaDeltaBaselineMissing,
    primaryQuotaDeltaPct:
      startPrimary != null && last.primaryUsedPct != null ? Math.max(0, Number((last.primaryUsedPct - startPrimary).toFixed(2))) : null,
    secondaryQuotaDeltaPct:
      startSecondary != null && last.secondaryUsedPct != null
        ? Math.max(0, Number((last.secondaryUsedPct - startSecondary).toFixed(2)))
        : null,
    lastAt: last.at,
  };
}
