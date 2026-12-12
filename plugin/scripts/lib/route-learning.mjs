import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STICKY_FAILURE_CATEGORIES = new Set([
  'context-length-exceeded',
  'format-error',
  'empty-output',
]);

export const DEFAULT_STICKY_PATH =
  process.env.NAGI_STICKY_PATH ||
  path.join(
    process.env.NAGI_RUNTIME_DIR || path.join(process.env.USERPROFILE || os.homedir(), '.agents', 'nagi-team-runtime'),
    'session-avoidance.json',
  );

export function createDefaultRoutingPolicy() {
  return {
    enableRouteHints: true,
    enableStickyAvoidance: true,
    stickyThreshold: 2,
    stickyTtlMinutes: 240,
  };
}

export const DEFAULT_TASK_ROUTE_HINTS = {
  'light-text': {
    keywords: ['摘要', '总结', '翻译', '润色', '提取', '概括', '简述'],
    fileGlobs: ['*.txt'],
    attachTypes: [],
  },
  'light-code': {
    keywords: ['阅读代码', '小改', '脚本', '解释代码', '正则', '命令行'],
    fileGlobs: ['*.sh', '*.ps1', '*.bat', '*.sql'],
    attachTypes: [],
  },
  'standard-code': {
    keywords: ['单测', '单元测试', '补测试', '局部重构', '核对', '修复', 'jest', 'vitest', 'pytest'],
    fileGlobs: ['*.test.*', '*.spec.*', '*_test.*', 'test_*.py'],
    attachTypes: [],
  },
  analysis: {
    keywords: ['对比', '方案', '选型', '拆解', '权衡', '评审', 'trade-off'],
    fileGlobs: [],
    attachTypes: [],
  },
  'complex-code': {
    keywords: ['多文件', '架构设计', '疑难', '排错', '死锁', '并发', '内存泄漏', '迁移'],
    fileGlobs: ['Dockerfile', 'docker-compose*', '*.config.*'],
    attachTypes: [],
  },
  'long-doc': {
    keywords: ['长文档', '报告', 'PRD', '需求文档', '标书', '多材料', '整合', '周报', 'PPT'],
    fileGlobs: ['*.md', '*.docx', '*.pdf', '*.pptx', '*.xlsx', '*.csv'],
    attachTypes: ['document', 'pdf', 'spreadsheet'],
  },
  vision: {
    keywords: ['截图', '看图', '界面', 'UI', '图表', '原型', '设计稿', '布局', '报错截图'],
    fileGlobs: ['*.png', '*.jpg', '*.jpeg', '*.webp', '*.gif', '*.svg'],
    attachTypes: ['image', 'screenshot'],
  },
};

function cleanList(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

export function normalizeRouteHints(hints, taskId = '') {
  const def = DEFAULT_TASK_ROUTE_HINTS[taskId] || { keywords: [], fileGlobs: [], attachTypes: [] };
  if (!hints || typeof hints !== 'object') {
    return {
      keywords: [...def.keywords],
      fileGlobs: [...def.fileGlobs],
      attachTypes: [...def.attachTypes],
    };
  }
  return {
    keywords: Array.isArray(hints.keywords) ? cleanList(hints.keywords) : [...def.keywords],
    fileGlobs: Array.isArray(hints.fileGlobs) ? cleanList(hints.fileGlobs) : [...def.fileGlobs],
    attachTypes: Array.isArray(hints.attachTypes) ? cleanList(hints.attachTypes) : [...def.attachTypes],
  };
}

export function matchGlobPattern(filename, pattern) {
  const pat = String(pattern || '').trim();
  const raw = String(filename || '').trim().replaceAll('\\', '/');
  if (!pat || !raw) return false;
  const base = raw.split('/').pop() || raw;
  const escaped = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  const re = new RegExp(`^${escaped}$`, 'i');
  return re.test(base) || re.test(raw);
}

export function extractMentionedFiles(prompt) {
  const text = String(prompt || '');
  if (!text) return [];
  const found = new Set();
  const re = /(?:^|[\s"'`(（\[,:;])([A-Za-z0-9_.\-/\\]*[A-Za-z0-9_\-]+\.(?:[A-Za-z0-9]{1,8})(?:\.[A-Za-z0-9]{1,8})?)(?=$|[\s"'`)）\],:;!?。，])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const candidate = m[1].replace(/^[./\\]+/, '');
    if (!candidate || /^\d+\.\d+$/.test(candidate)) continue;
    if (/^https?:\/\//i.test(candidate)) continue;
    if (candidate.length > 120) continue;
    found.add(candidate);
  }
  for (const special of ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml']) {
    if (text.toLowerCase().includes(special.toLowerCase())) found.add(special);
  }
  return [...found];
}

function normalizeAttachToken(att) {
  const raw = String(att || '').trim().toLowerCase();
  if (!raw) return [];
  const tokens = [raw];
  if (raw.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'screenshot'].includes(raw)) {
    tokens.push('image', 'screenshot');
  } else if (raw.includes('pdf') || raw === 'docx' || raw === 'doc' || raw === 'markdown') {
    tokens.push('document', 'pdf');
  } else if (raw === 'xlsx' || raw === 'xls' || raw === 'csv') {
    tokens.push('spreadsheet', 'document');
  }
  return [...new Set(tokens)];
}

export function matchTaskRouteHint({ prompt = '', files = [], attachments = [] } = {}, config = null) {
  const tasks = Array.isArray(config?.tasks) ? config.tasks : [];
  const promptText = String(prompt || '');
  const promptLower = promptText.toLowerCase();
  const extractedFiles = extractMentionedFiles(promptText);
  const allFiles = cleanList([...(Array.isArray(files) ? files : []), ...extractedFiles]);

  // Also infer implicit attachment types from image/doc filenames if not explicitly given
  const attachTokenSet = new Set();
  for (const a of Array.isArray(attachments) ? attachments : []) {
    for (const tok of normalizeAttachToken(a)) attachTokenSet.add(tok);
  }

  const candidates = [];
  for (const task of tasks) {
    const hints = normalizeRouteHints(task.routeHints, task.id);
    let score = 0;
    const reasons = [];

    for (const at of hints.attachTypes) {
      if (attachTokenSet.has(at.toLowerCase())) {
        score += 5;
        reasons.push(`附件:${at}`);
      }
    }

    const matchedGlobs = new Set();
    for (const f of allFiles) {
      for (const glob of hints.fileGlobs) {
        if (matchGlobPattern(f, glob) && !matchedGlobs.has(`${glob}:${f}`)) {
          matchedGlobs.add(`${glob}:${f}`);
          score += 4;
          reasons.push(`文件:${f} (${glob})`);
        }
      }
    }

    for (const kw of hints.keywords) {
      if (promptLower.includes(kw.toLowerCase())) {
        score += 3;
        reasons.push(`关键词:${kw}`);
      }
    }

    if (score > 0) {
      candidates.push({
        taskId: task.id,
        taskName: task.name,
        score,
        reasons: reasons.slice(0, 6),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0] || null;
  const matchedTask = best ? tasks.find((t) => t.id === best.taskId) || null : null;

  return {
    matchedTask,
    taskId: best?.taskId || null,
    taskName: best?.taskName || null,
    score: best?.score || 0,
    reasons: best?.reasons || [],
    extractedFiles,
    candidates: candidates.slice(0, 4),
  };
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

export function getActiveSessionId(explicitSessionId) {
  return String(explicitSessionId || process.env.NAGI_SESSION_ID || 'default').trim() || 'default';
}

export function makeStickyKey(sessionId, route, taskScope = 'general') {
  return `${sessionId}::${route}::${taskScope || 'general'}`;
}

export function loadStickyAvoidance(filePath = DEFAULT_STICKY_PATH, nowMs = Date.now()) {
  const empty = { version: 1, updatedAt: new Date(nowMs).toISOString(), entries: {} };
  try {
    if (!fs.existsSync(filePath)) return empty;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
      return empty;
    }
    const clean = {};
    for (const [k, v] of Object.entries(parsed.entries)) {
      if (!v || typeof v !== 'object') continue;
      const exp = Date.parse(v.expiresAt || '');
      if (Number.isNaN(exp) || exp <= nowMs) continue;
      clean[k] = v;
    }
    return { version: 1, updatedAt: parsed.updatedAt || empty.updatedAt, entries: clean };
  } catch {
    return empty;
  }
}

export function saveStickyAvoidance(state, filePath = DEFAULT_STICKY_PATH) {
  try {
    const next = {
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: state?.entries || {},
    };
    atomicWriteJson(filePath, next);
  } catch {
    // Non-fatal in sandboxed fixtures.
  }
}

export function recordStickyOutcome({
  route,
  taskScope = 'general',
  category,
  ok,
  message = '',
  sessionId,
  policy = null,
  filePath = DEFAULT_STICKY_PATH,
  nowMs = Date.now(),
} = {}) {
  if (!route) return null;
  const effPolicy = { ...createDefaultRoutingPolicy(), ...(policy || {}) };
  const sid = getActiveSessionId(sessionId);
  const scope = String(taskScope || 'general').trim() || 'general';
  const key = makeStickyKey(sid, route, scope);
  const state = loadStickyAvoidance(filePath, nowMs);

  if (ok) {
    let cleared = false;
    if (state.entries[key]) {
      delete state.entries[key];
      cleared = true;
    }
    const genKey = makeStickyKey(sid, route, 'general');
    if (scope !== 'general' && state.entries[genKey]) {
      delete state.entries[genKey];
      cleared = true;
    }
    if (cleared) saveStickyAvoidance(state, filePath);
    return { cleared, key };
  }

  if (!STICKY_FAILURE_CATEGORIES.has(category)) {
    return null;
  }

  const prev = state.entries[key];
  const hits = (prev?.hits || 0) + 1;
  const threshold = Math.max(1, Number(effPolicy.stickyThreshold) || 2);
  const ttlMin = Math.max(5, Number(effPolicy.stickyTtlMinutes) || 240);
  // Context-length-exceeded is an immediate capability mismatch; avoid on 1st hit.
  const avoided = category === 'context-length-exceeded' || hits >= threshold;
  const entry = {
    key,
    sessionId: sid,
    route,
    taskScope: scope,
    category,
    hits,
    avoided,
    lastMessage: message ? String(message).slice(0, 200) : '',
    updatedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMin * 60_000).toISOString(),
  };
  state.entries[key] = entry;
  saveStickyAvoidance(state, filePath);
  return entry;
}

export function filterRoutesByStickyAvoidance(
  routes,
  {
    taskScope = 'general',
    sessionId,
    policy = null,
    filePath = DEFAULT_STICKY_PATH,
    nowMs = Date.now(),
  } = {},
) {
  const list = Array.isArray(routes) ? [...routes] : [];
  const effPolicy = { ...createDefaultRoutingPolicy(), ...(policy || {}) };
  if (effPolicy.enableStickyAvoidance === false || list.length === 0) {
    return { active: list, avoided: [], fallbackKept: false };
  }

  const sid = getActiveSessionId(sessionId);
  const scope = String(taskScope || 'general').trim() || 'general';
  const state = loadStickyAvoidance(filePath, nowMs);

  const active = [];
  const avoided = [];

  for (const route of list) {
    const exact = state.entries[makeStickyKey(sid, route, scope)];
    const general = scope !== 'general' ? state.entries[makeStickyKey(sid, route, 'general')] : null;
    const hit = exact?.avoided ? exact : general?.avoided ? general : null;
    if (hit) {
      const expMs = Date.parse(hit.expiresAt || '');
      avoided.push({
        route,
        key: hit.key,
        category: hit.category,
        hits: hit.hits,
        taskScope: hit.taskScope,
        expiresAt: hit.expiresAt,
        remainingSec: Math.max(0, Math.ceil((expMs - nowMs) / 1000)),
      });
    } else {
      active.push(route);
    }
  }

  if (active.length === 0 && avoided.length > 0) {
    // Keep the candidate with fewest sticky hits so dispatch never becomes completely empty.
    const sorted = [...avoided].sort((a, b) => (a.hits || 0) - (b.hits || 0));
    const kept = sorted[0];
    return {
      active: [kept.route],
      avoided: sorted.slice(1),
      fallbackKept: true,
    };
  }

  return { active, avoided, fallbackKept: false };
}

export function listActiveStickyAvoidance({ filePath = DEFAULT_STICKY_PATH, nowMs = Date.now() } = {}) {
  const state = loadStickyAvoidance(filePath, nowMs);
  return Object.values(state.entries)
    .map((e) => {
      const expMs = Date.parse(e.expiresAt || '');
      return {
        ...e,
        remainingSec: Math.max(0, Math.ceil((expMs - nowMs) / 1000)),
      };
    })
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
}

export function clearStickyAvoidance({ key, route, filePath = DEFAULT_STICKY_PATH, nowMs = Date.now() } = {}) {
  const state = loadStickyAvoidance(filePath, nowMs);
  let removed = 0;
  if (key) {
    if (state.entries[key]) {
      delete state.entries[key];
      removed = 1;
    }
  } else if (route) {
    for (const [k, v] of Object.entries(state.entries)) {
      if (v.route === route) {
        delete state.entries[k];
        removed += 1;
      }
    }
  } else {
    removed = Object.keys(state.entries).length;
    state.entries = {};
  }
  saveStickyAvoidance(state, filePath);
  return { removed, remaining: Object.keys(state.entries).length };
}
