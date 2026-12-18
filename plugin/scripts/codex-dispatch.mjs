import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_HEALTH_PATH,
  acquireFileLocks,
  classifyFailure,
  findCodexBinary,
  hasCodexProgress,
  isCodexCatalogError,
  killProcessTree,
  loadHealth,
  orderRoutesByHealth,
  recordRouteFailure,
  recordRouteSuccess,
  saveHealth,
  updateHealthLocked,
} from './lib/resilience.mjs';
import {
  DEFAULT_CONFIG_PATH,
  evaluateQuotaPolicy,
  isModelActive,
  loadConfig,
  loadUsageLedger,
  recordUsageEvent,
  resolveTaskBudgetMode,
} from './lib/config-store.mjs';
import {
  createActiveRun,
  deriveTaskLabel,
  recordDispatchTrace,
} from './lib/run-tracker.mjs';
import {
  createDefaultRedactionPolicy,
  redactText,
  restoreText,
  shouldRedactChannel,
} from './lib/redactor.mjs';
import {
  createDefaultEnvelopePolicy,
  assessWriteChanges,
  diffDirectorySnapshots,
  extractTouchedFilesFromEnvelope,
  shouldInjectEnvelope,
  snapshotDirectoryState,
  snapshotScopedFiles,
  wrapWithTaskEnvelope,
} from './lib/task-envelope.mjs';
import { computeRunSavings } from './lib/ticket-engine.mjs';
import {
  createDefaultRoutingPolicy,
  filterRoutesByStickyAvoidance,
  matchTaskRouteHint,
  recordStickyOutcome,
} from './lib/route-learning.mjs';
import { createGracefulTimer, getProcessCpuMs, getProcessTreeActivity } from './lib/grace-timeout.mjs';
import { findCodexSessionFile, readCodexSessionUsage } from './lib/codex-usage.mjs';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_CODEX_MODEL = 'gpt-6.2-sol';

function buildCodexArgs({ model, reasoningEffort, sandbox, cwd, resume, outMessagePath, serviceTier = 'default' }) {
  const common = [
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--enable', 'respect_system_proxy',
    '-m', model,
    '-c', `model_reasoning_effort="${reasoningEffort}"`,
    '-c', `service_tier="${serviceTier === 'fast' ? 'fast' : 'default'}"`,
    '-c', 'approval_policy="never"',
    '-s', sandbox,
    '-c', 'windows.sandbox="unelevated"',
    '--json',
    '-o', outMessagePath,
  ];
  if (cwd) common.push('-C', cwd);
  if (resume) {
    return ['exec', ...common, 'resume', resume, '-'];
  }
  return ['exec', ...common, '-'];
}

export async function runCodexAttempt({
  codexBin,
  model,
  reasoningEffort = 'high',
  serviceTier = 'default',
  maxExtensions = 5,
  sandbox = 'read-only',
  cwd,
  resume,
  prompt,
  outDir,
  attemptIndex,
  firstMs = 120_000,
  idleMs = 300_000,
  totalMs = 900_000,
  activeRun = null,
}) {
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);

  const eventsPath = path.join(outDir, `events-${attemptIndex}.jsonl`);
  const stderrPath = path.join(outDir, `stderr-${attemptIndex}.log`);
  const outMessagePath = path.join(outDir, `reply-${attemptIndex}.txt`);

  const args = buildCodexArgs({ model, reasoningEffort, sandbox, cwd, resume, outMessagePath, serviceTier });
  let lastTelemetry = 0;
  let turns = 0;
  const usage = {};
  let pendingTelemetry = false;
  function flushTelemetry(ev) {
    const completed = ev?.type === 'turn.completed';
    if (completed) turns++;
    for (const [key, value] of Object.entries(ev?.usage ?? {})) {
      if (Number.isFinite(value) && value >= 0) {
        usage[key] = value;
        pendingTelemetry = true;
      }
    }
    const now = Date.now();
    if (!completed && (!pendingTelemetry || (ev && now - lastTelemetry < 1500))) return;
    pendingTelemetry = false;
    lastTelemetry = now;
    activeRun?.update({ liveUsage: {
      inputTokens: usage.input_tokens ?? 0, cachedInputTokens: usage.cached_input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0, turns,
    } });
  }
  const observed = {
    startedAt,
    channel: 'codex-cli',
    route: `codex/${model}`,
    model,
    reasoningEffort,
    serviceTier,
    sandbox,
    attemptIndex,
    firstMs,
    idleMs,
    totalMs,
  };

  const eventsStream = fs.createWriteStream(eventsPath, { flags: 'wx' });
  const stderrStream = fs.createWriteStream(stderrPath, { flags: 'wx' });

  let timedOut;
  let cancelled = false;
  let launchError;
  let lastErrorText = '';
  let turnCompleted = false;
  let catalogRejected = false;
  let lastAgentMessage = '';
  let stderrText = '';

  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexBin);
  const spawnCmd = isCmdShim ? (process.env.ComSpec || 'cmd.exe') : codexBin;
  const spawnArgs = isCmdShim ? ['/d', '/c', codexBin, ...args] : args;

  return await new Promise((resolve) => {
    const alreadySub = process.env.NAGI_IS_SUBAGENT === '1';
    const prevDepth = Math.max(0, Number.parseInt(process.env.NAGI_SUBAGENT_DEPTH || '0', 10) || 0);
    const subagentDepth = alreadySub ? Math.max(1, prevDepth) : prevDepth + 1;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: cwd || process.cwd(),
      env: {
        ...process.env,
        NAGI_IS_SUBAGENT: '1',
        NAGI_SUBAGENT_DEPTH: String(subagentDepth),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    observed.pid = child.pid;
    activeRun?.update({
      route: observed.route,
      model,
      childPid: child.pid,
      attemptIndex,
      phase: attemptIndex > 1 ? `切换备选 #${attemptIndex}` : '等待首事件',
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    let lastCheckedBytes = 0;
    let lastCheckedOutSize = 0;
    let lastCheckedWorkspaceFp = '';
    let lastCheckedCpuMs = null;
    let lastCheckedSessionFp = '';
    let cachedSessionFilePath = null;
    let socketOnlyExtensionsUsed = 0;
    const maxSocketOnlyExtensions = 1;
    let graceExtended = false;

    const getOutSize = () => {
      try {
        return fs.existsSync(outMessagePath) ? fs.statSync(outMessagePath).size : 0;
      } catch {
        return 0;
      }
    };

    const getSessionFileFp = () => {
      const tid = observed.threadId || resume;
      if (!tid) return '';
      try {
        if (!cachedSessionFilePath || !fs.existsSync(cachedSessionFilePath)) {
          cachedSessionFilePath = findCodexSessionFile(tid, { maxDays: 30 });
        }
        if (!cachedSessionFilePath) return '';
        const st = fs.statSync(cachedSessionFilePath);
        return `${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {
        return '';
      }
    };

    const getWorkspaceFp = () => {
      if (sandbox !== 'workspace-write' || !cwd) return '';
      try {
        const entries = fs.readdirSync(cwd, { withFileTypes: true }).slice(0, 60);
        const parts = [];
        for (const e of entries) {
          if (e.name.startsWith('.git') || e.name === 'node_modules') continue;
          try {
            const st = fs.statSync(path.join(cwd, e.name));
            parts.push(`${e.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
          } catch {}
        }
        return parts.sort().join('|');
      } catch {
        return '';
      }
    };
    lastCheckedWorkspaceFp = getWorkspaceFp();

    const makeGraceActivityChecker = () => async () => {
      const curBytes = stdoutBytes + stderrBytes;
      const curOut = getOutSize();
      const curWsFp = getWorkspaceFp();
      const curSessionFp = getSessionFileFp();
      const tree = await getProcessTreeActivity(child.pid);
      const cpuMs = tree?.totalCpuMs ?? (await getProcessCpuMs(child.pid));
      const byteDelta = curBytes > lastCheckedBytes;
      const outDelta = curOut > lastCheckedOutSize;
      const wsDelta = Boolean(curWsFp && curWsFp !== lastCheckedWorkspaceFp);
      const sessionDelta = Boolean(curSessionFp && lastCheckedSessionFp && curSessionFp !== lastCheckedSessionFp);
      const cpuDelta = cpuMs != null && lastCheckedCpuMs != null && cpuMs - lastCheckedCpuMs >= 20;
      const remoteThinkingSocket =
        observed.turnStartedMs != null &&
        (tree?.establishedSockets || 0) > 0 &&
        socketOnlyExtensionsUsed < maxSocketOnlyExtensions;
      lastCheckedBytes = curBytes;
      lastCheckedOutSize = curOut;
      lastCheckedWorkspaceFp = curWsFp;
      if (curSessionFp) lastCheckedSessionFp = curSessionFp;
      if (cpuMs != null) lastCheckedCpuMs = cpuMs;
      if (byteDelta) { socketOnlyExtensionsUsed = 0; return { active: true, reason: 'stream-bytes' }; }
      if (outDelta) { socketOnlyExtensionsUsed = 0; return { active: true, reason: 'output-file-growth' }; }
      if (sessionDelta) { socketOnlyExtensionsUsed = 0; return { active: true, reason: 'session-file-growth' }; }
      if (wsDelta) { socketOnlyExtensionsUsed = 0; return { active: true, reason: 'workspace-file-change' }; }
      if (cpuDelta) { socketOnlyExtensionsUsed = 0; return { active: true, reason: 'process-tree-cpu' }; }
      if (remoteThinkingSocket) {
        socketOnlyExtensionsUsed += 1;
        return { active: true, reason: 'remote-thinking-socket' };
      }
      return { active: false };
    };

    const makeSoftGuard = (softMs, stageName) => {
      const graceMs = Math.min(25_000, Math.max(150, Math.round(softMs * 0.35)));
      const pollMs = Math.min(3_000, Math.max(50, Math.round(graceMs / 4)));
      return createGracefulTimer({
        softMs,
        graceMs,
        pollMs,
        maxExtensions,
        checkActivity: makeGraceActivityChecker(),
        onEnterGrace: async ({ graceMs: gMs }) => {
          lastCheckedBytes = stdoutBytes + stderrBytes;
          lastCheckedOutSize = getOutSize();
          lastCheckedWorkspaceFp = getWorkspaceFp();
          lastCheckedSessionFp = getSessionFileFp();
          const tree = await getProcessTreeActivity(child.pid);
          lastCheckedCpuMs = tree?.totalCpuMs ?? (await getProcessCpuMs(child.pid));
          activeRun?.update({ phase: `超时复核中 (+${Math.max(1, Math.round(gMs / 1000))}s)` });
        },
        onExtend: ({ reason }) => {
          graceExtended = true;
          observed.graceExtended = true;
          lastActiveProgressAt = Date.now();
          activeRun?.update({ phase: `活跃推进·已续期 (${reason})` });
        },
        onHardTimeout: () => {
          timedOut = stageName;
          killProcessTree(child.pid, child);
        },
      });
    };

    let progressGuard = makeSoftGuard(firstMs, 'first-event');
    let switchedToIdleGuard = false;
    let lastActiveProgressAt = Date.now();
    let totalExtensionsUsed = 0;
    const maxTotalExtensions = maxExtensions === 0 ? 0 : totalMs >= 120_000 ? Math.min(2, maxExtensions) : 0;
    const totalExtendStepMs = Math.min(300_000, Math.round(totalMs * 0.5));
    let totalTimer = null;
    const armTotalTimer = (delayMs) => {
      if (totalTimer) clearTimeout(totalTimer);
      totalTimer = setTimeout(() => {
        const activeWindowMs = Math.max(idleMs, 180_000);
        const recentlyActive = Date.now() - lastActiveProgressAt <= activeWindowMs;
        if (recentlyActive && totalExtensionsUsed < maxTotalExtensions && totalExtendStepMs > 0) {
          totalExtensionsUsed += 1;
          observed.totalExtendedCount = totalExtensionsUsed;
          activeRun?.update({ phase: `长任务活跃·总时长顺延 #${totalExtensionsUsed}` });
          armTotalTimer(totalExtendStepMs);
          return;
        }
        timedOut = 'total-attempt';
        killProcessTree(child.pid, child);
      }, delayMs);
    };
    armTotalTimer(totalMs);

    const resetIdle = () => {
      lastActiveProgressAt = Date.now();
      if (!switchedToIdleGuard) {
        progressGuard.stop();
        progressGuard = makeSoftGuard(idleMs, 'event-idle');
        switchedToIdleGuard = true;
      } else {
        progressGuard.touch();
      }
    };

    const onSignal = () => {
      cancelled = true;
      killProcessTree(child.pid, child);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    let carry = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed);
        if (ev.type === 'turn.completed' || ev.usage) flushTelemetry(ev);
        // Even a failed turn can report output usage without a thread.started event.
        if (ev.usage?.output_tokens > 0 || (ev.type === 'turn.completed' && ev.usage)) {
          observed.usage = { ...ev.usage, ...usage };
        }
        if (ev.type === 'turn.failed' || ev.type === 'error') {
          catalogRejected ||= isCodexCatalogError(trimmed);
          lastErrorText = ev.error?.message ?? ev.message ?? JSON.stringify(ev.error ?? ev);
          return;
        }
        const itemType = ev.item?.type || '';
        if (/tool|command|file_change|web_search/i.test(itemType || ev.type) ||
            [ev.item?.text, ev.delta, ev.delta?.text, ev.text].some((v) => typeof v === 'string' && v.trim())) {
          observed.hasOutputOrTool = true;
        }
        if (ev.type === 'thread.started' && ev.thread_id) {
          observed.threadId = ev.thread_id;
          progressGuard.touch();
        }
        if (ev.type === 'turn.started') {
          observed.turnStartedMs ??= elapsed();
          activeRun?.update({ phase: '推理与生成中' });
          resetIdle();
        } else if (ev.type === 'item.started' || ev.type === 'item.updated' || /delta|reasoning|tool|command/i.test(String(ev.type || ''))) {
          observed.firstEventMs ??= elapsed();
          if (ev.type === 'item.started' && ev.item?.type) {
            activeRun?.update({ phase: ev.item.type === 'reasoning' ? '深度思考中' : '执行与生成中' });
          }
          resetIdle();
        } else if (ev.type === 'item.completed' || ev.type === 'turn.completed') {
          observed.firstEventMs ??= elapsed();
          resetIdle();
          if (ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') {
            lastAgentMessage = ev.item.text;
          }
          if (ev.type === 'turn.completed') turnCompleted = true;
        } else if (ev.type) {
          progressGuard.touch();
        }
      } catch {
        // Ignore non-JSON lines on stdout.
      }
    };
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      eventsStream.write(chunk);
      carry += stdoutDecoder.write(chunk);
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? '';
      for (const line of lines) handleLine(line);
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      stderrStream.write(chunk);
      if (stderrText.length < 4000) stderrText += stderrDecoder.write(chunk);
    });

    child.on('error', (err) => {
      launchError = err.message;
    });

    child.stdin.on('error', () => {
      // Child may close early on auth/quota error.
    });
    child.stdin.end(prompt, 'utf8');

    child.on('close', (code, signal) => {
      progressGuard.stop();
      clearTimeout(totalTimer);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      eventsStream.end();
      stderrStream.end();
      // P1-03: flush trailing JSONL line without newline
      carry += stdoutDecoder.end();
      if (carry.trim()) {
        handleLine(carry);
        carry = '';
      }
      flushTelemetry();

      let content = '';
      try {
        if (fs.existsSync(outMessagePath)) {
          content = fs.readFileSync(outMessagePath, 'utf8');
        }
      } catch {
        // Ignore read error.
      }
      if (!content.trim() && lastAgentMessage.trim()) {
        content = lastAgentMessage;
        fs.writeFileSync(outMessagePath, content, 'utf8');
      }

      observed.finishedAt = new Date().toISOString();
      observed.durationMs = elapsed();
      observed.cliExitCode = code;
      observed.signal = signal;
      observed.turnCompleted = turnCompleted;
      if (launchError) observed.launchError = launchError;
      if (lastErrorText) observed.errorMessage = lastErrorText;

      const hasContent = Boolean(content.trim());
      if (cancelled || activeRun?.isCancelled()) {
        observed.state = 'cancelled';
        observed.errorCategory = 'cancelled';
      } else if (timedOut) {
        observed.state = 'timed-out';
        observed.timeoutStage = timedOut;
        observed.errorCategory = 'timed-out';
      } else if (launchError) {
        observed.state = 'launch-failed';
        observed.errorCategory = 'process-error';
      } else if (code === 0 && turnCompleted && hasContent) {
        observed.state = 'completed';
      } else {
        const errorCategory = catalogRejected || isCodexCatalogError(stderrText) ? 'model-not-found' : classifyFailure({
          message: `${lastErrorText} ${stderrText}`,
          exitCode: code,
          hasContent,
        });
        observed.errorCategory = errorCategory;
        observed.state =
          errorCategory === 'quota-exceeded' || errorCategory === 'rate-limited' || errorCategory === 'auth-failed'
            ? 'rejected'
            : errorCategory === 'empty-output'
              ? 'empty'
              : 'failed';
      }

      resolve({ observed, content });
    });
  });
}

export async function dispatchCodex({
  codexBin,
  models,
  reasoningEffort = 'high',
  serviceTier = 'default',
  maxExtensions = 5,
  strictNoRepeatOnProgress = true,
  sandbox = 'read-only',
  cwd,
  resume,
  prompt,
  outDir,
  firstMs = 120_000,
  idleMs = 300_000,
  totalMs = 900_000,
  healthPath = DEFAULT_HEALTH_PATH,
  ignoreCooldown = false,
  checkLiveConfig = null,
  activeRun = null,
  onAttempt = () => {},
}) {
  const health = loadHealth(healthPath);
  const routeKeys = models.map((m) => `codex/${m}`);
  const { active, skipped } = orderRoutesByHealth(routeKeys, health, { ignoreCooldown });

  let attemptIndex = 0;
  let finalResult;
  for (let i = 0; i < active.length; i++) {
    if (typeof checkLiveConfig === 'function') {
      const liveCfg = checkLiveConfig();
      if (liveCfg && (!liveCfg.enabled || liveCfg.draining)) {
        finalResult = {
          observed: {
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
            channel: 'codex-cli',
            route: active[i],
            model: active[i].replace(/^codex\//, ''),
            state: 'cancelled',
            errorCategory: liveCfg.draining ? 'draining' : 'cancelled',
            durationMs: 0,
          },
          content: '',
        };
        break;
      }
      if (liveCfg && !isModelActive(liveCfg, active[i]).active) continue;
    }
    attemptIndex += 1;
    const model = active[i].replace(/^codex\//, '');
    const attemptStartedIso = new Date().toISOString();
    const attempt = await runCodexAttempt({
      codexBin,
      model,
      reasoningEffort,
      serviceTier,
      maxExtensions,
      sandbox,
      cwd,
      resume: i === 0 ? resume : undefined,
      prompt,
      outDir,
      attemptIndex,
      firstMs,
      idleMs,
      totalMs,
      activeRun,
    });
    // Honest accounting: pull REAL token usage + quota delta from local Codex session even on timeout/kill.
    if (attempt.observed.threadId) {
      const real = readCodexSessionUsage(attempt.observed.threadId, { sinceIso: resume ? attemptStartedIso : null });
      if (real) {
        attempt.observed.realUsage = real;
        if (!attempt.observed.usage) {
          attempt.observed.usage = {
            input_tokens: real.inputTokens,
            cached_input_tokens: real.cachedInputTokens,
            output_tokens: real.outputTokens,
          };
        }
      }
    }
    // Persist partial answer for resumable recovery instead of discarding expensive work.
    if (attempt.observed.state !== 'completed' && attempt.content && attempt.content.trim()) {
      try {
        fs.writeFileSync(path.join(outDir, `partial-${attemptIndex}.txt`), attempt.content, 'utf8');
      } catch {}
    }
    // Locked delta update avoids clobbering other concurrent runs' health state.
    try {
      updateHealthLocked(healthPath, (h) => {
        if (attempt.observed.state === 'completed') {
          recordRouteSuccess(h, active[i]);
        } else if (attempt.observed.state !== 'cancelled') {
          const cd = recordRouteFailure(h, active[i], {
            category: attempt.observed.errorCategory ?? 'process-error',
            message: attempt.observed.errorMessage,
          });
          if (cd.cooldownUntil) attempt.observed.cooldownUntil = cd.cooldownUntil;
          if (attempt.observed.errorCategory === 'quota-exceeded') {
            for (const key of routeKeys) {
              if (key !== active[i]) {
                recordRouteFailure(h, key, { category: 'quota-exceeded', message: attempt.observed.errorMessage });
              }
            }
          }
        }
      });
    } catch {
      // Non-fatal health telemetry.
    }
    onAttempt(attempt);
    finalResult = attempt;

    // Premium-token guard: once Codex produced real events/output or real token consumption, NEVER restart
    // the same task from scratch on another Codex model. (0-output hangs right after turn.started may still failover.)
    const madeProgress = hasCodexProgress(attempt.observed, attempt.content);
    if (
      attempt.observed.state === 'completed' ||
      attempt.observed.state === 'cancelled' ||
      attempt.observed.errorCategory === 'auth-failed' ||
      attempt.observed.errorCategory === 'quota-exceeded' ||
      (strictNoRepeatOnProgress && madeProgress)
    ) {
      if (strictNoRepeatOnProgress && madeProgress && attempt.observed.state !== 'completed') {
        attempt.observed.relayBlocked = 'progress-made-resume-instead';
      }
      break;
    }
  }
  return { final: finalResult, skipped, attemptCount: attemptIndex };
}

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      model: { type: 'string', default: DEFAULT_CODEX_MODEL },
      fallback: { type: 'string', multiple: true, default: [] },
      'out-dir': { type: 'string' },
      'reasoning-effort': { type: 'string' },
      'service-tier': { type: 'string' },
      fast: { type: 'boolean', default: false },
      'allow-repeat': { type: 'boolean', default: false },
      sandbox: { type: 'string', default: 'read-only' },
      cwd: { type: 'string' },
      resume: { type: 'string' },
      'codex-bin': { type: 'string' },
      'first-seconds': { type: 'string' },
      'idle-seconds': { type: 'string' },
      'timeout-seconds': { type: 'string' },
      'max-extensions': { type: 'string' },
      'health-file': { type: 'string' },
      'ignore-cooldown': { type: 'boolean', default: false },
      'ignore-config': { type: 'boolean', default: false },
      'no-redact': { type: 'boolean', default: false },
      'no-restore': { type: 'boolean', default: false },
      envelope: { type: 'boolean', default: false },
      'no-envelope': { type: 'boolean', default: false },
      'lock-file': { type: 'string', multiple: true, default: [] },
      'task-type': { type: 'string' },
      label: { type: 'string' },
    },
  });

  const { task, model, 'out-dir': outDir, sandbox, cwd, resume } = values;
  // Codex premium policy from team-config (default: high effort, Fast off, lenient 90/180/600s windows)
  let cfgCodexPolicy = null;
  try {
    if (fs.existsSync(DEFAULT_CONFIG_PATH)) cfgCodexPolicy = loadConfig(DEFAULT_CONFIG_PATH)?.codexPolicy || null;
  } catch {}
  const cp = {
    reasoningEffort: 'high',
    fastMode: false,
    firstSeconds: 120,
    idleSeconds: 300,
    totalSeconds: 900,
    maxExtensions: 5,
    strictNoRepeatOnProgress: true,
    ...(cfgCodexPolicy || {}),
  };
  const reasoningEffort = values['reasoning-effort'] || cp.reasoningEffort;
  const serviceTier = values['service-tier'] || (values.fast || cp.fastMode ? 'fast' : 'default');
  const maxExt = values['max-extensions'] !== undefined ? Number(values['max-extensions']) : Number(cp.maxExtensions ?? 5);
  if (!values['first-seconds']) values['first-seconds'] = String(cp.firstSeconds);
  if (!values['idle-seconds']) values['idle-seconds'] = String(cp.idleSeconds);
  if (!values['timeout-seconds']) values['timeout-seconds'] = String(cp.totalSeconds);
  const durations = ['first-seconds', 'idle-seconds', 'timeout-seconds'].map((k) => Number(values[k]));
  if (
    !task ||
    !outDir ||
    !['read-only', 'workspace-write'].includes(sandbox) ||
    !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(reasoningEffort) ||
    !Number.isInteger(maxExt) || maxExt < 0 || maxExt > 20 ||
    durations.some((n) => !Number.isInteger(n) || n < 1 || n > 3600)
  ) {
    console.error('参数错误：需要 --task 与 --out-dir；--sandbox 仅支持 read-only/workspace-write；超时须为 1–3600 秒整数。');
    process.exit(2);
  }
  const [firstMs, idleMs, totalMs] = durations.map((s) => s * 1000);
  let models = [...new Set([model, ...values.fallback])].slice(0, 4);
  if (!values['ignore-config'] && fs.existsSync(DEFAULT_CONFIG_PATH)) {
    const cfg = loadConfig(DEFAULT_CONFIG_PATH);
    if (!cfg.enabled || cfg.draining) {
      console.error(cfg.draining ? 'Nagi Team 正处于优雅停机中（Drain），暂停接收新 Codex 派单。' : '多 Agent 协作总开关已关闭（~/.agents/team-config.json），已取消 Codex 派单。');
      process.exit(4);
    }
    const taskObj = values['task-type'] ? cfg.tasks?.find((t) => t.id === values['task-type']) : null;
    const qState = evaluateQuotaPolicy(cfg, { ledger: loadUsageLedger() });
    const resolved = taskObj ? resolveTaskBudgetMode(cfg, taskObj, { quotaState: qState }) : { effectiveMode: cfg.budgetMode };
    const allowed = models.filter((m) => isModelActive(cfg, `codex/${m}`, { budgetMode: resolved.effectiveMode }).active);
    if (allowed.length === 0) {
      console.error(`所选 Codex 子模型或渠道已在当前策略（${resolved.effectiveMode}）中关闭：${models.join(', ')}`);
      process.exit(4);
    }
    models = allowed;
  }
  const rawPrompt = fs.readFileSync(task, 'utf8');
  if (!rawPrompt.trim()) throw new Error('任务卡为空');
  const activeCfg = fs.existsSync(DEFAULT_CONFIG_PATH) ? loadConfig(DEFAULT_CONFIG_PATH) : null;
  const routingPolicy = { ...createDefaultRoutingPolicy(), ...(activeCfg?.routingPolicy || {}) };
  const hintMatch = !values['task-type'] && routingPolicy.enableRouteHints && activeCfg
    ? matchTaskRouteHint({ prompt: rawPrompt, files: values['lock-file'] }, activeCfg)
    : null;
  const effectiveTaskScope = values['task-type'] || hintMatch?.taskId || 'general';

  let stickyAvoided = [];
  if (!values['ignore-cooldown'] && routingPolicy.enableStickyAvoidance) {
    const stickyRes = filterRoutesByStickyAvoidance(
      models.map((m) => `codex/${m}`),
      { taskScope: effectiveTaskScope, policy: routingPolicy },
    );
    models = stickyRes.active.map((r) => r.replace(/^codex\//, ''));
    stickyAvoided = stickyRes.avoided;
    if (stickyAvoided.length > 0) {
      console.error(`[Nagi Sticky] 同会话已自动跳过避坑路线: ${stickyAvoided.map((a) => `${a.route}(${a.category})`).join(', ')}`);
    }
  }

  const rPolicy = { ...createDefaultRedactionPolicy(), ...(activeCfg?.redactionPolicy || {}) };
  const doRedact = !values['no-redact'] && shouldRedactChannel(rPolicy, 'codex');
  const redaction = doRedact ? redactText(rawPrompt, { redactPii: rPolicy.redactPii }) : { text: rawPrompt, count: 0, categories: {}, map: {} };

  const isWritable = sandbox === 'workspace-write';
  const envPolicy = { ...createDefaultEnvelopePolicy(), ...(activeCfg?.envelopePolicy || {}) };
  const explicitEnv = values.envelope ? true : values['no-envelope'] ? false : null;
  const useEnvelope = !resume && shouldInjectEnvelope(envPolicy, { isWritable, explicitFlag: explicitEnv });
  const envWrapped = useEnvelope
    ? wrapWithTaskEnvelope(redaction.text, { allowedFiles: values['lock-file'], isWritable })
    : { text: redaction.text, injected: false };
  const prompt = envWrapped.text;

  const codexBin = findCodexBinary(values['codex-bin']);
  fs.mkdirSync(outDir, { recursive: true });

  let fileLockHandle = { lockedPaths: [], release: () => {} };
  if (envPolicy.enableFileLocks && values['lock-file'].length > 0) {
    try {
      fileLockHandle = acquireFileLocks(values['lock-file'], { ownerRoute: `codex/${models[0]}` });
    } catch (lockErr) {
      if (lockErr?.code === 'NAGI_FILE_LOCKED') {
        console.error(lockErr.message);
        process.exit(5);
      }
      throw lockErr;
    }
  }
  const watchDir = isWritable ? (cwd || process.cwd()) : null;
  const beforeSnap = watchDir ? snapshotDirectoryState(watchDir, 1200, outDir) : null;
  const beforeScope = isWritable && values['lock-file'].length > 0 ? snapshotScopedFiles(values['lock-file'], watchDir || process.cwd()) : null;

  const taskLabel = deriveTaskLabel(rawPrompt, values.label);
  const runStartedAt = new Date().toISOString();
  const runStartMs = performance.now();
  const activeRun = createActiveRun({
    channel: 'codex',
    route: `codex/${models[0]}`,
    model: models[0],
    taskLabel,
    phase: '启动中',
    outDir,
    attemptIndex: 1,
    totalCandidates: models.length,
  });

  const attemptRecords = [];
  let final;
  let skipped;
  let attemptCount;
  let writeAssess = { status: 'unchanged', touchedFiles: [] };
  try {
    ({ final, skipped, attemptCount } = await dispatchCodex({
      codexBin,
      models,
      reasoningEffort,
      serviceTier,
      maxExtensions: Number.isInteger(maxExt) ? maxExt : 5,
      strictNoRepeatOnProgress: values['allow-repeat'] ? false : cp.strictNoRepeatOnProgress !== false,
      sandbox,
      cwd,
      resume,
      prompt,
      outDir,
      firstMs,
      idleMs,
      totalMs,
      healthPath: values['health-file'] || DEFAULT_HEALTH_PATH,
      ignoreCooldown: values['ignore-cooldown'],
      checkLiveConfig: !values['ignore-config'] && fs.existsSync(DEFAULT_CONFIG_PATH) ? () => loadConfig(DEFAULT_CONFIG_PATH) : null,
      activeRun,
      onAttempt({ observed }) {
        attemptRecords.push({
          index: observed.attemptIndex,
          route: observed.route,
          model: observed.model,
          state: observed.state,
          ok: observed.state === 'completed',
          errorCategory: observed.errorCategory || null,
          durationMs: observed.durationMs,
          firstOutputMs: observed.firstEventMs ?? null,
        });
        fs.appendFileSync(path.join(outDir, 'attempts.jsonl'), `${JSON.stringify(observed)}\n`);
        const okAttempt = observed.state === 'completed';
        const inTok = observed.usage?.input_tokens || 0;
        const cachedInTok = observed.realUsage?.cachedInputTokens ?? observed.usage?.cached_input_tokens ?? 0;
        const outTok = observed.usage?.output_tokens || 0;
        const savings = computeRunSavings({
          channel: 'codex',
          route: observed.route,
          ok: okAttempt,
          inputTokens: inTok,
          cachedInputTokens: cachedInTok,
          outputTokens: outTok,
          realUsage: observed.realUsage || null,
          inputChars: prompt.length,
          outputChars: String(observed.finalMessage || '').length,
        });
        recordUsageEvent({
          channel: 'codex',
          route: observed.route,
          model: observed.model,
          ok: okAttempt,
          durationMs: observed.durationMs,
          firstOutputMs: observed.firstEventMs ?? null,
          inputTokens: inTok,
          cachedInputTokens: cachedInTok,
          outputTokens: outTok,
          savedAgTokens: savings.netSavedAgTokens,
          savedAgTurns: savings.savedAgTurns,
          savedAgCreditsEquiv: savings.savedAgCreditsEquiv,
          billingType: 'subscription',
          wastedTokens: savings.wastedTokens,
          wastedQuotaPct: savings.wastedQuotaPct,
          agOrchestrationLossTokens: savings.agOrchestrationLossTokens,
          subagentCostLabel: savings.subagentCostLabel,
          errorCategory: observed.errorCategory || null,
          attemptUid: `${observed.route}:${observed.startedAt}`,
        });
        recordStickyOutcome({
          route: observed.route,
          taskScope: effectiveTaskScope,
          category: observed.errorCategory || null,
          ok: observed.state === 'completed',
          message: observed.errorMessage || '',
          policy: routingPolicy,
        });
      },
    }));
    // P0-03: compute file diff BEFORE releasing file locks!
    if (isWritable) {
      const afterSnap = watchDir ? snapshotDirectoryState(watchDir, 1200, outDir) : null;
      const afterScope = beforeScope ? snapshotScopedFiles(values['lock-file'], watchDir || process.cwd()) : null;
      writeAssess = assessWriteChanges({ beforeScope, afterScope, beforeDir: beforeSnap, afterDir: afterSnap });
    }
  } finally {
    fileLockHandle.release();
    activeRun.cleanup();
  }

  const fsTouched = writeAssess.touchedFiles;
  const replyTouched = extractTouchedFilesFromEnvelope(final.content);
  const touchedFiles = fsTouched.length > 0 ? fsTouched : replyTouched;

  recordDispatchTrace({
    runId: activeRun.runId,
    startedAt: runStartedAt,
    finishedAt: new Date().toISOString(),
    channel: 'codex',
    taskLabel,
    state: final.observed.state,
    ok: final.observed.state === 'completed',
    durationMs: Math.round(performance.now() - runStartMs),
    firstOutputMs: final.observed.firstEventMs ?? null,
    inputChars: prompt.length,
    outputChars: (final.content || '').length,
    hitRoute: final.observed.route,
    errorCategory: final.observed.errorCategory || null,
    redactedCount: redaction.count,
    redactedCategories: redaction.count > 0 ? redaction.categories : null,
    envelopeInjected: envWrapped.injected,
    touchedFileCount: touchedFiles.length,
    touchedFiles,
    matchedTaskId: effectiveTaskScope !== 'general' ? effectiveTaskScope : null,
    stickySkippedRoutes: stickyAvoided.map((a) => a.route),
    attempts: attemptRecords,
  });

  const summary = {
    ...final.observed,
    attemptCount,
    skippedCooldownRoutes: skipped,
    stickySkippedRoutes: stickyAvoided.length > 0 ? stickyAvoided.map((a) => a.route) : undefined,
    matchedTaskId: effectiveTaskScope !== 'general' ? effectiveTaskScope : undefined,
    redactedCount: redaction.count || undefined,
    redactedCategories: redaction.count > 0 ? redaction.categories : undefined,
    envelopeInjected: envWrapped.injected || undefined,
    touchedFileCount: touchedFiles.length || undefined,
    touchedFiles: touchedFiles.length > 0 ? touchedFiles.slice(0, 12) : undefined,
    writeChangeStatus: isWritable ? writeAssess.status : undefined,
  };
  fs.writeFileSync(path.join(outDir, 'status.json'), `${JSON.stringify(summary, null, 2)}\n`);
  if (final.observed.state === 'completed') {
    const finalContent =
      redaction.count > 0 && rPolicy.restoreOnReturn && !values['no-restore']
        ? restoreText(final.content, redaction.map)
        : final.content;
    fs.writeFileSync(path.join(outDir, 'reply.txt'), finalContent, 'utf8');
  } else {
    process.exitCode =
      final.observed.state === 'timed-out'
        ? 124
        : final.observed.state === 'cancelled'
          ? 130
          : final.observed.errorCategory === 'auth-failed'
            ? 3
            : 1;
  }
  console.log(JSON.stringify({
    state: final.observed.state,
    route: final.observed.route,
    threadId: final.observed.threadId,
    errorCategory: final.observed.errorCategory,
    relayBlocked: final.observed.relayBlocked,
    attempts: attemptCount,
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(err.message ?? String(err));
    process.exitCode = 1;
  });
}
