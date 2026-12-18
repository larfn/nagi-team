import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DEFAULT_RUNTIME_DIR, killProcessTree, withJsonFileLock } from './resilience.mjs';

export function getActiveRunsDir(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'active-runs');
}

export function getTracesPath(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'dispatch-traces.json');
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

export function deriveTaskLabel(prompt, explicitLabel) {
  if (explicitLabel && String(explicitLabel).trim()) {
    return String(explicitLabel).trim().slice(0, 36);
  }
  const firstLine = String(prompt || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, '').trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '未命名任务';
  return firstLine.length > 26 ? `${firstLine.slice(0, 26)}…` : firstLine;
}

export function shortRouteName(route) {
  const s = String(route || '');
  return s
    .replace(/^our-free-model\//, '')
    .replace(/^codex\//, '')
    .replace(/^codebuddy\//, '')
    .replace(/^minimax\//, '');
}

export function buildChainSummary(attempts = [], finalState = '') {
  if (!Array.isArray(attempts) || attempts.length === 0) return finalState || '无尝试记录';
  const errShort = {
    'rate-limited': '429',
    'quota-exceeded': '402/限额',
    'timed-out': '超时',
    'auth-failed': '认证失败',
    'gateway-down': '网关离线',
    'transport-error': '连接中断',
    'empty-output': '空回包',
    'context-length-exceeded': '上下文超长',
    'format-error': '格式错误',
    cancelled: '已终止',
  };
  const parts = attempts.map((a, idx) => {
    const tag = `#${idx + 1} ${shortRouteName(a.route || a.model)}`;
    if (a.state === 'completed' || a.state === 'exited' && a.ok) {
      return idx === 0 ? `${tag} 成功` : `自动切换 ${tag} 成功`;
    }
    const reason = errShort[a.errorCategory] || errShort[a.state] || a.errorCategory || a.state || '失败';
    return `${tag} ${reason}`;
  });
  return parts.join(' → ');
}

function isValidRunId(runId) {
  return typeof runId === 'string' && /^[\w.-]+$/.test(runId) && !/^\.+$/.test(runId);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readRun(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isRunAlive(run) {
  return [run.wrapperPid, run.childWrapperPid, run.activeChildPid, run.childPid].some(isPidAlive);
}

function sameDirectory(left, right) {
  const relative = path.relative(path.resolve(left), path.resolve(right));
  return relative === '';
}

function findAttemptParent(outDir, runs) {
  if (!outDir || !/^attempt-\d+$/.test(path.basename(outDir))) return null;
  const parentDir = path.dirname(outDir);
  return runs.find((run) => run.orchestrator && run.outDir && sameDirectory(run.outDir, parentDir)) || null;
}

export function createActiveRun(
  {
    runId: requestedRunId, channel, route, model, taskLabel, phase = '启动中',
    childPid = null, childWrapperPid = process.pid, outDir = null,
    attemptIndex = 1, totalCandidates = 1, taskFingerprint, nodes = null,
    contextBreakdown, liveUsage, liveCredits, relayCount, writeBlockedBy,
  },
  runtimeDir = DEFAULT_RUNTIME_DIR,
) {
  const orchestrator = channel === 'unified';
  // Older unified launchers identify child attempts by their output directory.
  const parentId = process.env.NAGI_PARENT_RUN_ID ||
    (!orchestrator && outDir && /^attempt-\d+$/.test(path.basename(outDir))
      ? findAttemptParent(outDir, listActiveRuns(runtimeDir))?.runId
      : null);
  const outDirId = outDir && path.basename(outDir);
  const defaultRunId = orchestrator && /^u-\d+-[a-f0-9]+$/.test(outDirId)
    ? outDirId
    : `run-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const runId = requestedRunId ?? defaultRunId;
  const recordId = parentId || runId;
  if (!isValidRunId(runId) || !isValidRunId(recordId)) throw new Error('无效的 runId');
  const dir = getActiveRunsDir(runtimeDir);
  const filePath = path.join(dir, `${recordId}.json`);
  const cancelPath = path.join(dir, `${recordId}.cancel`);

  const updateRecord = (mutate) => {
    try {
      withJsonFileLock(filePath, () => {
        const current = readRun(filePath);
        if (!current) return;
        const patch = mutate(current);
        if (patch) atomicWriteJson(filePath, { ...current, ...patch, updatedAt: new Date().toISOString() });
      });
    } catch {
      // Telemetry failures should not stop dispatch.
    }
  };

  const telemetry = { contextBreakdown, liveUsage, liveCredits, relayCount, writeBlockedBy };
  if (parentId) {
    updateRecord((parent) => ({
      ...Object.fromEntries(Object.entries(telemetry).filter(([, v]) => v !== undefined)),
      channel, route, model, phase, childWrapperPid, activeChildPid: childPid,
      taskFingerprint: parent.taskFingerprint ?? taskFingerprint,
    }));
  } else {
    const now = new Date().toISOString();
    withJsonFileLock(filePath, () => {
      atomicWriteJson(filePath, {
        runId, channel, route, model, taskLabel: taskLabel || '未命名任务', phase,
        wrapperPid: process.pid, childPid, outDir, attemptIndex, totalCandidates,
        taskFingerprint, orchestrator, ...telemetry,
        ...(Array.isArray(nodes) ? { nodes } : {}),
        startedAt: now, updatedAt: now,
      });
    });
  }

  return {
    runId,
    ...(parentId ? { parentRunId: parentId } : {}),
    filePath,
    cancelPath,
    update(patch = {}) {
      if (!parentId) {
        updateRecord(current => {
          if (!orchestrator || !patch.attemptIndex || !patch.route) return patch;
          const relayChain = (current.relayChain || []).slice(0, patch.attemptIndex - 1);
          relayChain.push(patch.route);
          return { relayChain, relayCount: patch.attemptIndex - 1, liveUsage: null, liveCredits: null, ...patch };
        });
        return;
      }
      const { childPid: activeChildPid, route, model, channel, phase,
        contextBreakdown, liveUsage, liveCredits, relayCount, writeBlockedBy } = patch;
      const childPatch = Object.fromEntries(
        Object.entries({ activeChildPid, route, model, channel, phase,
          contextBreakdown, liveUsage, liveCredits, relayCount, writeBlockedBy }).filter(([, value]) => value !== undefined),
      );
      updateRecord((parent) => parent.childWrapperPid === childWrapperPid ? childPatch : null);
    },
    isCancelled() {
      return fs.existsSync(cancelPath);
    },
    cleanup() {
      if (parentId) {
        updateRecord((parent) => parent.childWrapperPid === childWrapperPid
          ? { activeChildPid: null, childWrapperPid: null }
          : null);
        return;
      }
      try {
        withJsonFileLock(filePath, () => {
          fs.rmSync(filePath, { force: true });
          fs.rmSync(cancelPath, { force: true });
        });
      } catch {}
    },
  };
}

export function listActiveRuns(runtimeDir = DEFAULT_RUNTIME_DIR) {
  const dir = getActiveRunsDir(runtimeDir);
  if (!fs.existsSync(dir)) return [];
  const runs = [];
  const nowMs = Date.now();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(dir, name);
    const entry = readRun(fp);
    if (!entry || !isRunAlive(entry)) {
      try {
        withJsonFileLock(fp, () => {
          const latest = readRun(fp);
          if (latest && isRunAlive(latest)) return;
          fs.rmSync(fp, { force: true });
          fs.rmSync(fp.replace(/\.json$/, '.cancel'), { force: true });
        });
      } catch {}
      continue;
    }
    const elapsedSec = Math.max(0, Math.floor((nowMs - Date.parse(entry.startedAt || nowMs)) / 1000));
    runs.push({ ...entry, elapsedSec });
  }

  // CodeBuddy's legacy recorder still writes a separate file for each attempt.
  const standalone = runs.filter((run) => {
    if (run.orchestrator) return true;
    const parent = findAttemptParent(run.outDir, runs);
    if (!parent) return true;
    Object.assign(parent, {
      activeChildPid: run.childPid,
      childWrapperPid: run.wrapperPid,
      route: run.route || parent.route,
      model: run.model || parent.model,
      phase: run.phase || parent.phase,
    });
    return false;
  });
  return standalone.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

export function killActiveRun(runId, runtimeDir = DEFAULT_RUNTIME_DIR) {
  if (!isValidRunId(runId)) return { ok: false, reason: '无效的 runId' };
  const dir = getActiveRunsDir(runtimeDir);
  const fp = path.join(dir, `${runId}.json`);
  const cancelPath = path.join(dir, `${runId}.cancel`);
  const entry = listActiveRuns(runtimeDir).find((run) => run.runId === runId);
  if (!entry) return { ok: false, reason: '任务已结束或不存在' };

  let markerWritten = false;
  try {
    withJsonFileLock(fp, () => {
      if (!fs.existsSync(fp)) return;
      fs.writeFileSync(cancelPath, `${new Date().toISOString()}\n`, 'utf8');
      markerWritten = true;
    });
  } catch {}

  // Re-read after publishing the marker in case an attempt registered during cancellation.
  const latest = listActiveRuns(runtimeDir).find((run) => run.runId === runId);
  const children = [entry.activeChildPid, latest?.activeChildPid, entry.childPid, latest?.childPid];
  const wrappers = [entry.childWrapperPid, latest?.childWrapperPid, entry.wrapperPid, latest?.wrapperPid];
  const pids = [...new Set([...children, ...wrappers])]
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  const livePids = pids.filter(isPidAlive);
  for (const pid of livePids) {
    if (!isPidAlive(pid)) continue;
    killProcessTree(pid, process.platform === 'win32' ? undefined : {
      kill: (signal) => process.kill(pid, signal),
    });
  }
  const deadline = Date.now() + 250;
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline && livePids.some(isPidAlive)) {
    Atomics.wait(waitBuffer, 0, 0, 10);
  }
  const killedPids = livePids.filter((pid) => !isPidAlive(pid));
  const remaining = listActiveRuns(runtimeDir).find((run) => run.runId === runId);
  const hasLiveTarget = remaining &&
    [remaining.activeChildPid, remaining.childPid, remaining.childWrapperPid, remaining.wrapperPid]
      .some((pid) => pid !== process.pid && isPidAlive(pid));
  const ok = !hasLiveTarget && !pids.some(isPidAlive) &&
    (!remaining || (pids.length > 0 && markerWritten));

  return {
    ok,
    runId,
    route: entry.route,
    killedPids,
    killedChild: children.some((pid) => killedPids.includes(pid)),
    killedWrapper: wrappers.some((pid) => killedPids.includes(pid)),
    status: ok ? 'killed' : 'cancellation-requested',
    reason: ok ? undefined : markerWritten ? '已请求取消，等待进程退出' : '取消标记写入失败，任务可能仍在运行',
    exitCodeExpected: 130,
  };
}

export function loadDispatchTraces(runtimeDir = DEFAULT_RUNTIME_DIR, limit = 10) {
  const fp = getTracesPath(runtimeDir);
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const list = Array.isArray(parsed?.traces) ? parsed.traces : [];
      return list.slice(0, limit);
    }
  } catch {
    // Ignore corrupt file.
  }
  return [];
}

export function recordDispatchTrace(trace, runtimeDir = DEFAULT_RUNTIME_DIR) {
  try {
    const fp = getTracesPath(runtimeDir);
    return withJsonFileLock(fp, () => {
      let existing = [];
      if (fs.existsSync(fp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (Array.isArray(parsed?.traces)) existing = parsed.traces;
        } catch {}
      }
      const entry = {
        runId: trace.runId || `trace-${Date.now()}`,
        startedAt: trace.startedAt || new Date().toISOString(),
        finishedAt: trace.finishedAt || new Date().toISOString(),
        channel: trace.channel || 'unknown',
        taskLabel: trace.taskLabel || '未命名任务',
        state: trace.state || 'unknown',
        ok: Boolean(trace.ok),
        durationMs: Number(trace.durationMs || 0),
        firstOutputMs: trace.firstOutputMs ?? null,
        inputChars: Number(trace.inputChars || 0),
        outputChars: Number(trace.outputChars || 0),
        hitRoute: trace.hitRoute || null,
        errorCategory: trace.errorCategory || null,
        redactedCount: Number(trace.redactedCount || 0),
        redactedCategories: trace.redactedCategories || null,
        contextAction: trace.contextAction || null,
        originalChars: trace.originalChars ?? null,
        envelopeInjected: Boolean(trace.envelopeInjected),
        touchedFileCount: Number(trace.touchedFileCount || 0),
        touchedFiles: Array.isArray(trace.touchedFiles) ? trace.touchedFiles.slice(0, 12) : [],
        matchedTaskId: trace.matchedTaskId || null,
        threadId: trace.threadId || null,
        resumedFromRunId: trace.resumedFromRunId || null,
        stickySkippedRoutes: Array.isArray(trace.stickySkippedRoutes) ? trace.stickySkippedRoutes.slice(0, 8) : [],
        graceExtended: Boolean(trace.graceExtended),
        wastedTokens: trace.wastedTokens,
        wastedCredits: trace.wastedCredits,
        wastedCalls: trace.wastedCalls,
        outDir: trace.outDir,
        savings: trace.savings || null,
        ticket: trace.ticket || null,
        chainSummary: trace.chainSummary || buildChainSummary(trace.attempts, trace.state),
        attempts: (trace.attempts || []).slice(0, 10),
      };
      const traces = [entry, ...existing].slice(0, 30);
      atomicWriteJson(fp, { version: 1, updatedAt: new Date().toISOString(), traces });
      return entry;
    });
  } catch {
    return null;
  }
}

/**
 * Lightweight startup maintenance:
 * 1) Reap stale/dead-PID lock files under file-locks/ (> maxLockAgeHours or dead PID)
 * 2) Prune old non-active run directories under runs/ (keep newest maxRuns within maxAgeDays)
 * 3) Remove orphaned .tmp files older than 1 hour in runtimeDir
 */
export function pruneRuntimeArtifacts({
  runtimeDir = DEFAULT_RUNTIME_DIR,
  maxRuns = 50,
  maxAgeDays = 7,
  maxLockAgeHours = 24,
  nowMs = Date.now(),
} = {}) {
  const result = { removedRuns: 0, removedLocks: 0, removedTemps: 0, keptRuns: 0 };
  if (!runtimeDir || !fs.existsSync(runtimeDir)) return result;

  // 1. Prune stale file locks (dead PID or expired > maxLockAgeHours)
  const locksDir = path.join(runtimeDir, 'file-locks');
  const maxLockAgeMs = Math.max(1, Number(maxLockAgeHours) || 24) * 3600 * 1000;
  if (fs.existsSync(locksDir)) {
    try {
      for (const name of fs.readdirSync(locksDir)) {
        if (!name.endsWith('.lock') && !name.endsWith('.json')) continue;
        const fp = path.join(locksDir, name);
        try {
          const st = fs.statSync(fp);
          if (!st.isFile()) continue;
          let dead = false;
          try {
            const meta = JSON.parse(fs.readFileSync(fp, 'utf8'));
            if (meta?.pid && !isPidAlive(Number(meta.pid))) dead = true;
          } catch {
            // Unparseable lock file: remove if older than 10 minutes
            if (nowMs - st.mtimeMs > 10 * 60 * 1000) dead = true;
          }
          if (dead || nowMs - st.mtimeMs > maxLockAgeMs) {
            fs.rmSync(fp, { force: true });
            result.removedLocks += 1;
          }
        } catch {
          // Best-effort per file.
        }
      }
    } catch {
      // Ignore unreadable dir.
    }
  }

  // 2. Prune old non-active run directories under runs/
  const runsDir = path.join(runtimeDir, 'runs');
  const activeRunDirs = new Set(
    listActiveRuns(runtimeDir)
      .map((r) => (r.outDir ? path.resolve(r.outDir).toLowerCase() : null))
      .filter(Boolean),
  );
  const maxAgeMs = Math.max(1, Number(maxAgeDays) || 7) * 24 * 3600 * 1000;
  const keepLimit = Math.max(1, Number(maxRuns) || 50);
  if (fs.existsSync(runsDir)) {
    try {
      const entries = [];
      for (const ent of fs.readdirSync(runsDir, { withFileTypes: true })) {
        const full = path.join(runsDir, ent.name);
        try {
          const st = fs.statSync(full);
          entries.push({ name: ent.name, full, mtimeMs: st.mtimeMs });
        } catch {}
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i];
        const isLive = activeRunDirs.has(path.resolve(item.full).toLowerCase());
        const tooOld = nowMs - item.mtimeMs > maxAgeMs;
        const overQuota = i >= keepLimit;
        if (!isLive && (tooOld || overQuota)) {
          try {
            fs.rmSync(item.full, { recursive: true, force: true });
            result.removedRuns += 1;
          } catch {}
        } else {
          result.keptRuns += 1;
        }
      }
    } catch {
      // Ignore unreadable runs dir.
    }
  }

  // 3. Remove orphaned .tmp files older than 1 hour in runtimeDir
  const tmpAgeMs = 3600 * 1000;
  try {
    for (const ent of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith('.tmp')) continue;
      const fp = path.join(runtimeDir, ent.name);
      try {
        const st = fs.statSync(fp);
        if (nowMs - st.mtimeMs > tmpAgeMs) {
          fs.rmSync(fp, { force: true });
          result.removedTemps += 1;
        }
      } catch {}
    }
  } catch {}

  return result;
}
