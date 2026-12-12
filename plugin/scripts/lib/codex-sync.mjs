import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function normalizeSlug(slug) {
  return String(slug ?? '').trim().toLowerCase();
}

export const DEFAULT_CODEX_MODELS_CACHE_PATH =
  process.env.NAGI_CODEX_MODELS_CACHE ||
  path.join(process.env.USERPROFILE || os.homedir(), '.codex', 'models_cache.json');

function inferCodexMeta(entry) {
  const slug = String(entry.slug || '').trim();
  const display = String(entry.display_name || slug).trim();
  const desc = String(entry.description || '').trim();
  const ctxK = entry.context_window ? `${Math.round(entry.context_window / 1000)}K` : '';
  const lower = slug.toLowerCase();

  let costTag = '订阅·可用';
  let tags = ['Codex'];
  let latencyHint = '中';

  if (lower.includes('astra')) {
    const isLatest = Number(entry.priority) <= 1;
    costTag = isLatest ? '订阅·旗舰' : '订阅·强档';
    tags = ['高难编码', '架构'];
    latencyHint = '中';
  } else if (lower.includes('terra')) {
    costTag = '订阅·视觉';
    tags = ['视觉', '界面'];
    latencyHint = '快';
  } else if (lower.includes('luna')) {
    costTag = '订阅·轻量';
    tags = ['轻量', '快速'];
    latencyHint = '极快';
  } else if (lower.includes('sol')) {
    costTag = Number(entry.priority) <= 3 ? '订阅·主力' : '订阅·备用';
    tags = ['常规编码', '快速'];
    latencyHint = '快';
  }

  const notes = [ctxK, desc].filter(Boolean).join('，') || '由 ~/.codex/models_cache.json 自动同步';
  return {
    id: `codex/${slug}`,
    channel: 'codex',
    modelId: slug,
    label: display,
    enabled: true,
    free: false,
    multiplier: null,
    costTag,
    tags,
    latencyHint,
    notes,
    codexPriority: typeof entry.priority === 'number' ? entry.priority : 99,
  };
}

function parseVersionScore(slug) {
  const m = /gpt-(\d+)(?:\.(\d+))?/i.exec(String(slug || ''));
  if (!m) return 0;
  return Number(m[1]) * 100 + Number(m[2] || 0);
}

/**
 * Read Codex CLI local model catalog (~/.codex/models_cache.json) with zero network cost.
 */
export function readCodexModelsCache(cachePath = DEFAULT_CODEX_MODELS_CACHE_PATH) {
  try {
    if (!cachePath || !fs.existsSync(cachePath)) {
      return { ok: false, reason: 'missing', fetchedAt: null, models: [] };
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(raw?.models) ? raw.models : [];
    const seen = new Set();
    const visible = list
      .filter((m) => normalizeSlug(m?.slug) && m.visibility !== 'hide' && m.supported_in_api !== false)
      .map((m) => ({ ...m, slug: normalizeSlug(m.slug) }))
      .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
      .filter(({ slug }) => {
        if (seen.has(slug)) return false;
        seen.add(slug);
        return true;
      });
    return {
      ok: true,
      fetchedAt: raw.fetched_at || null,
      clientVersion: raw.client_version || null,
      models: visible,
    };
  } catch (err) {
    return { ok: false, reason: err?.message || 'parse-error', fetchedAt: null, models: [] };
  }
}

/**
 * Merge newly discovered Codex models into Nagi config without clobbering user toggles.
 * Returns { config, changed, added, updated, promotedTasks, cacheFetchedAt, totalVisible }.
 */
export function syncCodexModelsIntoConfig(
  config,
  { cachePath = DEFAULT_CODEX_MODELS_CACHE_PATH, promoteFlagship } = {},
) {
  const cache = readCodexModelsCache(cachePath);
  if (!cache.ok) {
    return {
      config,
      changed: false,
      added: [],
      updated: [],
      promotedTasks: [],
      cacheFetchedAt: cache.fetchedAt,
      totalVisible: 0,
      skippedReason: cache.reason || 'empty',
    };
  }

  const next = JSON.parse(JSON.stringify(config));
  next.models = Array.isArray(next.models) ? next.models : [];

  const existingById = new Map(next.models.map((m) => [normalizeSlug(m.id), m]));
  const added = [];
  const updated = [];
  const newCodexEntries = [];

  for (const rawEntry of cache.models) {
    const inferred = inferCodexMeta(rawEntry);
    const prev = existingById.get(inferred.id);
    if (!prev) {
      // Newly released model in Codex cache: insert enabled by default (legacy priority >= 10 disabled by default)
      const isLegacy = /legacy|previous generation/i.test(rawEntry.description || '') && (rawEntry.priority ?? 99) >= 7;
      const item = {
        ...inferred,
        enabled: !isLegacy,
        isNewFromSync: !isLegacy,
      };
      newCodexEntries.push(item);
      existingById.set(item.id, item);
      added.push(item.id);
    } else {
      let touched = false;
      if (inferred.label && prev.label !== inferred.label) {
        prev.label = inferred.label;
        touched = true;
      }
      if (typeof inferred.codexPriority === 'number' && prev.codexPriority !== inferred.codexPriority) {
        prev.codexPriority = inferred.codexPriority;
        touched = true;
      }
      if (inferred.costTag && prev.costTag !== inferred.costTag && /^订阅·/.test(prev.costTag || '')) {
        prev.costTag = inferred.costTag;
        touched = true;
      }
      if (touched) updated.push(prev.id);
    }
  }

  if (newCodexEntries.length > 0) {
    // Insert newly discovered Codex models at the top of the Codex block, ordered by priority
    newCodexEntries.sort((a, b) => (a.codexPriority ?? 99) - (b.codexPriority ?? 99));
    const firstCodexIdx = next.models.findIndex((m) => m.channel === 'codex');
    if (firstCodexIdx >= 0) {
      next.models.splice(firstCodexIdx, 0, ...newCodexEntries);
    } else {
      next.models.unshift(...newCodexEntries);
    }
  }

  // An explicit promotion may use a model discovered by an earlier dashboard refresh.
  const promotedTasks = [];
  if (promoteFlagship !== false) {
    const newestAstra = cache.models
      .filter((m) => /astra/i.test(m.slug) && existingById.get(`codex/${m.slug}`)?.enabled !== false)
      .sort((a, b) => parseVersionScore(b.slug) - parseVersionScore(a.slug) || (a.priority ?? 99) - (b.priority ?? 99))[0];

    const newestId = newestAstra && `codex/${newestAstra.slug}`;
    if (newestId && (promoteFlagship === true || added.includes(newestId))) {
      const flagshipRoute = existingById.get(newestId).id;
      for (const task of next.tasks || []) {
        if (!Array.isArray(task.chain) || task.chain.length === 0) continue;
        const currentPrimarySlug = normalizeSlug(task.chain[0]);
        if (/^codex\/.*astra/.test(currentPrimarySlug) &&
            parseVersionScore(newestAstra.slug) > parseVersionScore(currentPrimarySlug)) {
          task.chain = [flagshipRoute, ...task.chain.filter((r) => normalizeSlug(r) !== newestId)];
          promotedTasks.push(task.id);
        }
      }
    }
  }

  const cliVersionChanged = Boolean(next.channels?.codex && cache.clientVersion &&
    next.channels.codex.cliVersion !== cache.clientVersion);
  if (cliVersionChanged) {
    next.channels.codex.cliVersion = cache.clientVersion;
  }

  const changed = added.length > 0 || updated.length > 0 || promotedTasks.length > 0 || cliVersionChanged;
  return {
    config: changed ? next : config,
    changed,
    added,
    updated,
    promotedTasks,
    cacheFetchedAt: cache.fetchedAt,
    totalVisible: cache.models.length,
  };
}
