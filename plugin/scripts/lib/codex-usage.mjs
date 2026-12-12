import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.USERPROFILE || os.homedir();
export const CODEX_SESSIONS_DIR = process.env.NAGI_CODEX_SESSIONS_DIR || path.join(HOME, '.codex', 'sessions');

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
