import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RUNTIME_DIR } from './resilience.mjs';
import { DEFAULT_CONFIG_PATH, loadConfig } from './config-store.mjs';
import { deriveTaskLabel } from './run-tracker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

export function getArenaDir(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'arena');
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    fs.rmSync(tmp, { force: true });
  }
}

function inspectTextMetrics(text) {
  const s = String(text || '');
  const lines = s ? s.split(/\r?\n/) : [];
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0);
  const headings = nonEmptyLines.filter((l) => /^#{1,6}\s+/.test(l.trim())).length;
  const codeBlocks = Math.floor((s.match(/```/g) || []).length / 2);
  return {
    chars: s.length,
    lines: lines.length,
    nonEmptyLines: nonEmptyLines.length,
    headings,
    codeBlocks,
  };
}

/**
 * Lightweight line-level LCS diff + core difference summary (zero dependencies).
 * Caps comparison at maxLines per side so execution stays < 10ms even on long outputs.
 */
export function computeTextDiffSummary(textA = '', textB = '', { maxLines = 240 } = {}) {
  const metricsA = inspectTextMetrics(textA);
  const metricsB = inspectTextMetrics(textB);
  const rawA = String(textA || '').split(/\r?\n/).slice(0, maxLines);
  const rawB = String(textB || '').split(/\r?\n/).slice(0, maxLines);

  const norm = (line) => line.trim().replace(/\s+/g, ' ');
  const a = rawA.map(norm);
  const b = rawB.map(norm);
  const n = a.length;
  const m = b.length;

  // Classic DP table for LCS length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      if (ai === b[j]) {
        row[j] = nextRow[j + 1] + 1;
      } else {
        row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1];
      }
    }
  }

  const diffLines = [];
  let i = 0;
  let j = 0;
  let sameNonEmpty = 0;
  const onlyInA = [];
  const onlyInB = [];

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      if (a[i]) sameNonEmpty += 1;
      diffLines.push({ type: 'same', text: rawA[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      if (a[i]) onlyInA.push(rawA[i].trim());
      diffLines.push({ type: 'a-only', text: rawA[i] });
      i += 1;
    } else {
      if (b[j]) onlyInB.push(rawB[j].trim());
      diffLines.push({ type: 'b-only', text: rawB[j] });
      j += 1;
    }
  }
  while (i < n) {
    if (a[i]) onlyInA.push(rawA[i].trim());
    diffLines.push({ type: 'a-only', text: rawA[i] });
    i += 1;
  }
  while (j < m) {
    if (b[j]) onlyInB.push(rawB[j].trim());
    diffLines.push({ type: 'b-only', text: rawB[j] });
    j += 1;
  }

  const totalUniqueNonEmpty = sameNonEmpty + onlyInA.length + onlyInB.length;
  const similarityPct =
    !textA && !textB
      ? 100
      : !textA || !textB
        ? 0
        : totalUniqueNonEmpty > 0
          ? Math.round((sameNonEmpty / totalUniqueNonEmpty) * 100)
          : 100;

  return {
    similarityPct,
    sameCount: sameNonEmpty,
    onlyInACount: onlyInA.length,
    onlyInBCount: onlyInB.length,
    highlightsA: onlyInA.slice(0, 8),
    highlightsB: onlyInB.slice(0, 8),
    diffLines: diffLines.slice(0, 320),
    metricsA,
    metricsB,
  };
}

function classifyRouteChannel(route) {
  if (route.startsWith('codex/')) return 'codex';
  if (route.startsWith('codebuddy/')) return 'codebuddy';
  if (route.startsWith('minimax/')) return 'ofm-minimax';
  return 'ofm';
}

function spawnAsync(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const start = performance.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut, durationMs: Math.round(performance.now() - start) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut, durationMs: Math.round(performance.now() - start) });
    });
  });
}

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {}
  return null;
}

export async function runArenaCandidate({
  side,
  route,
  label,
  prompt,
  taskLabel,
  timeoutSeconds = 120,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  ignoreConfig = false,
  taskType = '',
}) {
  const channel = classifyRouteChannel(route);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `nagi-arena-${side.toLowerCase()}-`));
  const taskPath = path.join(tmpDir, 'task.md');
  const outDir = path.join(tmpDir, 'out');
  fs.writeFileSync(taskPath, prompt, 'utf8');

  const safeTimeout = Math.min(360, Math.max(20, Number(timeoutSeconds) || 120));
  const scriptsDir = path.join(pluginRoot, 'scripts');
  let args;

  if (channel === 'codex') {
    const modelId = route.slice('codex/'.length);
    args = [
      path.join(scriptsDir, 'codex-dispatch.mjs'),
      '--task', taskPath,
      '--model', modelId,
      '--sandbox', 'read-only',
      '--first-seconds', String(Math.min(55, safeTimeout)),
      '--idle-seconds', String(Math.min(90, safeTimeout)),
      '--timeout-seconds', String(safeTimeout),
      '--no-envelope',
      '--label', `Arena ${side}: ${taskLabel}`,
      '--out-dir', outDir,
    ];
  } else if (channel === 'codebuddy') {
    const modelId = route.slice('codebuddy/'.length);
    args = [
      path.join(scriptsDir, 'codebuddy-text.cjs'),
      '--task', taskPath,
      '--model', modelId,
      '--idle-seconds', String(Math.min(75, safeTimeout)),
      '--timeout-seconds', String(safeTimeout),
      '--no-envelope',
      '--label', `Arena ${side}: ${taskLabel}`,
      '--out-dir', outDir,
    ];
  } else {
    args = [
      path.join(scriptsDir, 'ofm-dispatch.mjs'),
      '--task', taskPath,
      '--model', route,
      '--first-seconds', String(Math.min(45, safeTimeout)),
      '--extended-seconds', String(Math.min(60, safeTimeout)),
      '--idle-seconds', String(Math.min(50, safeTimeout)),
      '--attempt-seconds', String(safeTimeout),
      '--auto-kilo',
      '--label', `Arena ${side}: ${taskLabel}`,
      '--out-dir', outDir,
    ];
  }
  if (ignoreConfig) args.push('--ignore-config');
  if (taskType) args.push('--task-type', taskType);

  try {
    const execRes = await spawnAsync(process.execPath, args, {
      cwd: pluginRoot,
      env: { ...process.env, NAGI_IS_SUBAGENT: '1' },
      timeoutMs: (safeTimeout + 15) * 1000,
    });

    const status = readJsonSafe(path.join(outDir, 'status.json')) || {};
    let content = '';
    if (channel === 'codebuddy') {
      const cbJson = readJsonSafe(path.join(outDir, 'result.json'));
      if (cbJson && typeof cbJson.result === 'string') {
        content = cbJson.result;
      } else if (fs.existsSync(path.join(outDir, 'result.json'))) {
        content = fs.readFileSync(path.join(outDir, 'result.json'), 'utf8');
      }
    } else if (fs.existsSync(path.join(outDir, 'reply.txt'))) {
      content = fs.readFileSync(path.join(outDir, 'reply.txt'), 'utf8');
    }

    const ok = execRes.code === 0 && Boolean(content.trim());
    return {
      side,
      route,
      label: label || route,
      channel,
      ok,
      exitCode: execRes.code,
      state: status.state || (execRes.timedOut ? 'timed-out' : ok ? 'completed' : 'failed'),
      errorCategory: status.errorCategory || (ok ? null : execRes.timedOut ? 'timed-out' : 'dispatch-failed'),
      errorDetail: ok ? null : (execRes.stderr || status.errorMessage || status.errorCode || '').trim().slice(0, 300),
      durationMs: status.durationMs || execRes.durationMs,
      firstOutputMs: status.firstTextMs ?? status.firstEventMs ?? status.firstModelOutputMs ?? null,
      chars: content.length,
      content,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

export async function runArenaRace({
  prompt,
  routeA,
  routeB,
  label = '',
  timeoutSeconds = 120,
  runtimeDir = DEFAULT_RUNTIME_DIR,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  configPath = DEFAULT_CONFIG_PATH,
  ignoreConfig = false,
  taskType = '',
  runnerOverride = null,
} = {}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) throw new Error('对比任务提示词不能为空');
  if (!routeA || !routeB) throw new Error('请选择两条子 Agent 路线（路线 A 与路线 B）');
  if (routeA === routeB) throw new Error('路线 A 与路线 B 不能相同，请选择两个不同模型进行对比');

  const cfg = fs.existsSync(configPath) ? loadConfig(configPath) : null;
  const labelFor = (r) => cfg?.models?.find((m) => m.id === r)?.label || r;
  const taskLabel = deriveTaskLabel(cleanPrompt, label);
  const arenaId = `arena-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const start = performance.now();

  const runner = runnerOverride || runArenaCandidate;
  const [sideA, sideB] = await Promise.all([
    runner({
      side: 'A',
      route: routeA,
      label: labelFor(routeA),
      prompt: cleanPrompt,
      taskLabel,
      timeoutSeconds,
      pluginRoot,
      ignoreConfig,
      taskType,
    }),
    runner({
      side: 'B',
      route: routeB,
      label: labelFor(routeB),
      prompt: cleanPrompt,
      taskLabel,
      timeoutSeconds,
      pluginRoot,
      ignoreConfig,
      taskType,
    }),
  ]);

  const totalDurationMs = Math.round(performance.now() - start);
  const diff = computeTextDiffSummary(sideA.content || '', sideB.content || '');
  let fasterSide = null;
  let speedDeltaMs = 0;
  if (sideA.ok && sideB.ok) {
    fasterSide = sideA.durationMs <= sideB.durationMs ? 'A' : 'B';
    speedDeltaMs = Math.abs((sideA.durationMs || 0) - (sideB.durationMs || 0));
  } else if (sideA.ok) {
    fasterSide = 'A';
  } else if (sideB.ok) {
    fasterSide = 'B';
  }

  const record = {
    version: 1,
    arenaId,
    taskLabel,
    prompt: cleanPrompt,
    startedAt,
    finishedAt: new Date().toISOString(),
    totalDurationMs,
    fasterSide,
    speedDeltaMs,
    adoptedSide: null,
    adoptedAt: null,
    sideA,
    sideB,
    diff,
  };

  const arenaDir = getArenaDir(runtimeDir);
  atomicWrite(path.join(arenaDir, `${arenaId}.json`), `${JSON.stringify(record, null, 2)}\n`);
  pruneOldArenas(arenaDir, 12);
  return record;
}

function pruneOldArenas(arenaDir, keep = 12) {
  try {
    const files = fs
      .readdirSync(arenaDir)
      .filter((f) => f.startsWith('arena-') && f.endsWith('.json'))
      .map((name) => ({ name, fp: path.join(arenaDir, name), mtime: fs.statSync(path.join(arenaDir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(keep)) {
      fs.rmSync(old.fp, { force: true });
    }
  } catch {
    // Non-fatal cleanup.
  }
}

export function getArenaRun(arenaId, runtimeDir = DEFAULT_RUNTIME_DIR) {
  if (!arenaId || /[\\/]/.test(arenaId)) return null;
  return readJsonSafe(path.join(getArenaDir(runtimeDir), `${arenaId}.json`));
}

export function listArenaRuns(runtimeDir = DEFAULT_RUNTIME_DIR, limit = 10) {
  const dir = getArenaDir(runtimeDir);
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('arena-') || !name.endsWith('.json')) continue;
    const rec = readJsonSafe(path.join(dir, name));
    if (!rec) continue;
    items.push({
      arenaId: rec.arenaId,
      taskLabel: rec.taskLabel,
      startedAt: rec.startedAt,
      finishedAt: rec.finishedAt,
      totalDurationMs: rec.totalDurationMs,
      fasterSide: rec.fasterSide,
      speedDeltaMs: rec.speedDeltaMs,
      adoptedSide: rec.adoptedSide || null,
      similarityPct: rec.diff?.similarityPct ?? null,
      sideA: {
        route: rec.sideA?.route,
        label: rec.sideA?.label,
        ok: Boolean(rec.sideA?.ok),
        durationMs: rec.sideA?.durationMs || 0,
        chars: rec.sideA?.chars || 0,
      },
      sideB: {
        route: rec.sideB?.route,
        label: rec.sideB?.label,
        ok: Boolean(rec.sideB?.ok),
        durationMs: rec.sideB?.durationMs || 0,
        chars: rec.sideB?.chars || 0,
      },
    });
  }
  return items.sort((a, b) => Date.parse(b.startedAt || 0) - Date.parse(a.startedAt || 0)).slice(0, limit);
}

export function adoptArenaResult({ arenaId, side, runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  const cleanSide = String(side || '').toUpperCase();
  if (cleanSide !== 'A' && cleanSide !== 'B') throw new Error('side 必须为 A 或 B');
  const rec = getArenaRun(arenaId, runtimeDir);
  if (!rec) throw new Error(`未找到对比记录：${arenaId}`);
  const winner = cleanSide === 'A' ? rec.sideA : rec.sideB;
  if (!winner?.content?.trim()) throw new Error(`方案 ${cleanSide} 无可用输出内容，无法采纳`);

  rec.adoptedSide = cleanSide;
  rec.adoptedAt = new Date().toISOString();
  const arenaDir = getArenaDir(runtimeDir);
  atomicWrite(path.join(arenaDir, `${arenaId}.json`), `${JSON.stringify(rec, null, 2)}\n`);

  const handoffPath = path.join(arenaDir, 'latest-adopted.md');
  const handoffText = [
    `# Nagi Team Arena 已采纳方案（方案 ${cleanSide} · ${winner.label}）`,
    '',
    `- **任务**：${rec.taskLabel}`,
    `- **采纳模型**：\`${winner.route}\`（耗时 ${(winner.durationMs / 1000).toFixed(1)}s，输出 ${winner.chars} 字）`,
    `- **对比记录 ID**：\`${rec.arenaId}\``,
    `- **采纳时间**：${rec.adoptedAt}`,
    '',
    '## 采纳输出正文',
    '',
    winner.content,
    '',
  ].join('\n');
  atomicWrite(handoffPath, handoffText);

  return {
    arena: rec,
    adoptedSide: cleanSide,
    winner,
    handoffPath,
    handoffText,
  };
}

export function deleteArenaRun(arenaId, runtimeDir = DEFAULT_RUNTIME_DIR) {
  if (!arenaId || /[\\/]/.test(arenaId)) return false;
  const fp = path.join(getArenaDir(runtimeDir), `${arenaId}.json`);
  if (!fs.existsSync(fp)) return false;
  fs.rmSync(fp, { force: true });
  return true;
}
