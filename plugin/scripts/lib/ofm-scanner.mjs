import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DEFAULT_HEALTH_PATH, classifyFailure, loadHealth, recordRouteFailure, recordRouteSuccess, saveHealth, updateHealthLocked } from './resilience.mjs';
import { DEFAULT_CONFIG_PATH, DEFAULT_TEAM_MD_PATH, loadConfig, mutateConfigLocked, saveConfig } from './config-store.mjs';

const KILO_CATALOG_URL = 'https://ai-gateway.kilo.ai/api/v1/models';
const KILO_CHAT_URL = 'https://ai-gateway.kilo.ai/api/v1/chat/completions';
const LOCAL_OFM_BASE = 'http://127.0.0.1:8326/v1';

// OpenCode-restricted catalog slugs we must NOT import into DSH OFM
const OPENCODE_ONLY_PATTERN = /^(?:big-pickle|iceman-free|jev-1\.13-free|seaglass-alpha-free|subq-savant-1\.4-free|flint-40b-free|combo:)|(?:^|\/)(?:mimo-v2\.6-flash-free|deepseek-v4\.1-flash-free|hy4-flash-free|glm-5\.3-flash-free|nemotron-3\.5-.*-free|muse-ember-1\.1-free|flint-v1\.1-free)$/i;

function isKiloModelFree(entry) {
  if (!entry?.id) return false;
  if (entry.isFree === true) return true;
  if (entry.id.endsWith(':free')) return true;
  const p = entry.pricing;
  if (p && String(p.prompt) === '0' && String(p.completion) === '0') return true;
  return false;
}

function cleanDisplayLabel(rawName, modelId) {
  const base = String(rawName || modelId || '').replace(/\s*\(free\)\s*/i, '').trim();
  const afterColon = base.includes(':') ? base.split(':').slice(1).join(':').trim() : base;
  return (afterColon || modelId).slice(0, 42);
}

export async function probeSingleCandidate({ endpoint, headers = {}, wireModel, timeoutMs = 10_000 }) {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: wireModel,
        messages: [{ role: 'user', content: 'Reply with OK' }],
        max_tokens: 12,
        stream: false,
      }),
      signal: controller.signal,
    });
    const latencyMs = Math.round(performance.now() - start);
    const raw = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}

    if (!res.ok || parsed?.error) {
      const errCode = parsed?.error?.code || parsed?.error?.type || '';
      const errMsg = parsed?.error?.message || raw.slice(0, 180);
      const cat = classifyFailure({ http: res.status, errorCode: errCode, message: errMsg });
      return { ok: false, status: cat, http: res.status, latencyMs, detail: errMsg.slice(0, 140) };
    }
    const content = parsed?.choices?.[0]?.message?.content ?? parsed?.choices?.[0]?.message?.reasoning ?? '';
    const hasTools = Boolean(parsed?.choices?.[0]?.message?.tool_calls?.length);
    if (!String(content).trim() && !hasTools) {
      return { ok: false, status: 'empty-output', http: res.status, latencyMs, detail: '返回空正文' };
    }
    return {
      ok: true,
      status: 'ok',
      http: res.status,
      latencyMs,
      detail: `${(latencyMs / 1000).toFixed(2)}s`,
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    const timedOut = err?.name === 'AbortError' || latencyMs >= timeoutMs - 50;
    return {
      ok: false,
      status: timedOut ? 'timed-out' : 'transport-error',
      http: null,
      latencyMs,
      detail: timedOut ? `超时 (${Math.round(timeoutMs / 1000)}s)` : String(err?.cause?.code || err?.message || '连接错误').slice(0, 120),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function scanUpstreamFreeModels({
  config = loadConfig(DEFAULT_CONFIG_PATH),
  healthPath = DEFAULT_HEALTH_PATH,
  kiloCatalogUrl = KILO_CATALOG_URL,
  kiloChatUrl = KILO_CHAT_URL,
  localGatewayBase = LOCAL_OFM_BASE,
  probeLimit = 10,
  concurrency = 4,
  timeoutMs = 10_000,
} = {}) {
  const existingIds = new Set((config?.models || []).map((m) => m.id));
  const health = loadHealth(healthPath);
  const discovered = [];
  const sources = { kiloOnline: false, kiloTotalFree: 0, localGatewayOnline: false, localGatewayCount: 0 };

  // 1. Fetch Kilo public free catalog
  try {
    const res = await fetch(kiloCatalogUrl, { signal: AbortSignal.timeout(7000) });
    if (res.ok) {
      const data = await res.json();
      const freeRows = (data.data || []).filter(isKiloModelFree);
      sources.kiloOnline = true;
      sources.kiloTotalFree = freeRows.length;
      for (const row of freeRows) {
        if (OPENCODE_ONLY_PATTERN.test(row.id)) continue;
        const canonicalId = `our-free-model/${row.id}`;
        discovered.push({
          id: canonicalId,
          channel: 'ofm-kilo',
          modelId: row.id,
          label: cleanDisplayLabel(row.name, row.id),
          contextLength: row.context_length || null,
          source: 'Kilo 公开免费池',
          isNew: !existingIds.has(canonicalId),
          needsRecheck: Boolean(health?.routes?.[canonicalId]?.needsRecheck),
          probeEndpoint: kiloChatUrl,
          probeHeaders: {},
          wireModel: row.id,
        });
      }
    }
  } catch {
    // Kilo catalog unreachable.
  }

  // 2. Fetch local DSH OFM gateway catalog if online
  const keyPath = path.join(process.env.USERPROFILE || os.homedir(), '.dsh', 'openai-gateway', 'api-key');
  if (fs.existsSync(keyPath)) {
    try {
      const key = fs.readFileSync(keyPath, 'utf8').trim();
      const headers = { authorization: `Bearer ${key}` };
      const res = await fetch(`${localGatewayBase}/models`, { headers, signal: AbortSignal.timeout(2500) });
      if (res.ok) {
        const data = await res.json();
        const rows = data.data || [];
        sources.localGatewayOnline = true;
        sources.localGatewayCount = rows.length;
        const seen = new Set(discovered.map((d) => d.id));
        for (const row of rows) {
          const fullId = String(row.id || '');
          if (!fullId || seen.has(fullId)) continue;
          const stripped = fullId.replace(/^our-free-model\//, '');
          if (OPENCODE_ONLY_PATTERN.test(stripped) || fullId.includes('combo:')) continue;
          if (!fullId.startsWith('our-free-model/') && !fullId.startsWith('minimax/')) continue;
          const channel = fullId.startsWith('minimax/') ? 'ofm-minimax' : 'ofm-eac';
          discovered.push({
            id: fullId,
            channel,
            modelId: fullId.startsWith('minimax/') ? fullId.slice('minimax/'.length) : stripped,
            label: cleanDisplayLabel(row.name, stripped),
            contextLength: row.context_length || null,
            source: channel === 'ofm-minimax' ? '本机 OFM · MiniMax' : '本机 OFM · EAC',
            isNew: !existingIds.has(fullId),
            needsRecheck: Boolean(health?.routes?.[fullId]?.needsRecheck),
            probeEndpoint: `${localGatewayBase}/chat/completions`,
            probeHeaders: headers,
            wireModel: fullId,
          });
          seen.add(fullId);
        }
      }
    } catch {
      // Local OFM gateway offline; Kilo direct scan still proceeds cleanly.
    }
  }

  // Prioritize probing NEW models + existing routes marked needsRecheck, up to probeLimit
  const toProbe = [
    ...discovered.filter((c) => c.isNew),
    ...discovered.filter((c) => !c.isNew && c.needsRecheck),
  ].slice(0, probeLimit);
  const probeSet = new Set(toProbe.map((c) => c.id));

  const probedMap = new Map();
  if (toProbe.length > 0) {
    const probeResults = await runWithConcurrency(toProbe, concurrency, async (cand) => {
      const r = await probeSingleCandidate({
        endpoint: cand.probeEndpoint,
        headers: cand.probeHeaders,
        wireModel: cand.wireModel,
        timeoutMs,
      });
      return [cand.id, r, cand.isNew];
    });
    const recheckUpdates = [];
    for (const [id, r, isNew] of probeResults) {
      probedMap.set(id, r);
      if (!isNew) recheckUpdates.push([id, r]);
    }
    if (recheckUpdates.length > 0) {
      updateHealthLocked(healthPath, (liveHealth) => {
        for (const [id, r] of recheckUpdates) {
          if (r.ok) recordRouteSuccess(liveHealth, id);
          else recordRouteFailure(liveHealth, id, { category: r.status, message: r.detail });
        }
      });
    }
  }

  const candidates = discovered.map((c) => {
    const probe = probedMap.get(c.id) || null;
    return {
      id: c.id,
      channel: c.channel,
      modelId: c.modelId,
      label: c.label,
      contextLength: c.contextLength,
      source: c.source,
      isNew: c.isNew,
      needsRecheck: c.needsRecheck,
      probed: probeSet.has(c.id),
      probeOk: probe ? probe.ok : null,
      probeStatus: probe ? probe.status : c.isNew ? 'unprobed' : 'existing',
      latencyMs: probe?.latencyMs ?? null,
      detail: probe?.detail ?? (c.isNew ? '超出单次探活上限' : '已在白名单中'),
    };
  });

  // Sort: new healthy first, then new other, then rechecked, then existing
  candidates.sort((a, b) => {
    const score = (x) => (x.isNew && x.probeOk ? 0 : x.isNew ? 1 : x.needsRecheck ? 2 : 3);
    return score(a) - score(b) || (a.latencyMs ?? 99999) - (b.latencyMs ?? 99999);
  });

  return {
    scannedAt: new Date().toISOString(),
    sources,
    totalDiscovered: candidates.length,
    newCount: candidates.filter((c) => c.isNew).length,
    healthyNewCount: candidates.filter((c) => c.isNew && c.probeOk).length,
    recheckedCount: candidates.filter((c) => !c.isNew && c.probed).length,
    candidates,
  };
}

export function applyScannedModelsToConfig(
  selectedModels,
  { configPath = DEFAULT_CONFIG_PATH, teamMdPath = DEFAULT_TEAM_MD_PATH, healthPath = DEFAULT_HEALTH_PATH } = {},
) {
  let added = 0;
  let updated = 0;
  const healthyIds = [];

  const updatedCfg = mutateConfigLocked(
    (cfg) => {
      const existingMap = new Map(cfg.models.map((m) => [m.id, m]));
      for (const item of selectedModels || []) {
        if (!item?.id || !item?.modelId) continue;
        const ch = ['ofm-kilo', 'ofm-eac', 'ofm-minimax'].includes(item.channel) ? item.channel : 'ofm-kilo';
        const latencyHint = item.latencyMs ? `${(item.latencyMs / 1000).toFixed(2)}s` : '已探活';
        if (existingMap.has(item.id)) {
          // P0-A: NEVER silently re-enable a model the user manually disabled; only refresh latency & health!
          const m = existingMap.get(item.id);
          if (item.latencyMs) m.latencyHint = latencyHint;
          updated += 1;
        } else {
          const entry = {
            id: item.id,
            channel: ch,
            modelId: item.modelId,
            label: item.label || item.modelId,
            enabled: true,
            free: true,
            multiplier: 0,
            costTag: ch === 'ofm-kilo' ? '免费·直连' : ch === 'ofm-eac' ? 'EAC 免费' : 'MiniMax 账号',
            tags: ['免费', '自动扫描'],
            latencyHint,
            notes: `${item.source || '上游扫描'} 实测通过（${new Date().toISOString().slice(0, 10)}）`,
          };
          cfg.models.push(entry);
          existingMap.set(entry.id, entry);
          added += 1;
        }
        healthyIds.push(item.id);
      }
      return cfg;
    },
    { configPath, teamMdPath, syncMarkdown: true },
  );

  if (healthyIds.length > 0) {
    updateHealthLocked(healthPath, (health) => {
      for (const id of healthyIds) recordRouteSuccess(health, id);
    });
  }
  return { added, updated, totalModels: updatedCfg.models.length };
}
