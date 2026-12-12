const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { StringDecoder } = require('node:string_decoder');

const { values } = parseArgs({
  options: {
    task: { type: 'string' },
    model: { type: 'string' },
    fallback: { type: 'string', multiple: true, default: [] },
    'out-dir': { type: 'string' },
    'max-turns': { type: 'string', default: '1' },
    'timeout-seconds': { type: 'string', default: '300' },
    'idle-seconds': { type: 'string', default: '0' },
    stream: { type: 'boolean', default: false },
    'workspace-files': { type: 'boolean' },
    resume: { type: 'string' },
    'health-file': { type: 'string' },
    'ignore-cooldown': { type: 'boolean', default: false },
    'ignore-config': { type: 'boolean', default: false },
    'no-redact': { type: 'boolean', default: false },
    'no-restore': { type: 'boolean', default: false },
    'no-slice': { type: 'boolean', default: false },
    envelope: { type: 'boolean', default: false },
    'no-envelope': { type: 'boolean', default: false },
    'lock-file': { type: 'string', multiple: true, default: [] },
    'task-type': { type: 'string' },
    label: { type: 'string' },
  },
});

const { task, model, resume, 'out-dir': outDir, 'max-turns': maxTurns } = values;
const workspaceFiles = values['workspace-files'] ?? false;
const timeoutSeconds = Number(values['timeout-seconds']);
const idleSeconds = Number(values['idle-seconds']);
const useStreamJson = Boolean(values.stream || idleSeconds > 0);

if (
  !task ||
  !model ||
  !outDir ||
  !/^[1-9]\d*$/.test(maxTurns) ||
  !Number.isSafeInteger(timeoutSeconds) ||
  timeoutSeconds < 1 ||
  timeoutSeconds * 1000 > 2147483647 ||
  !Number.isSafeInteger(idleSeconds) ||
  idleSeconds < 0 ||
  idleSeconds * 1000 > 2147483647
) {
  console.error('必填参数为 --task、--model 和 --out-dir。轮次、等待秒数须为有效正整数，--idle-seconds 须为非负整数。');
  process.exit(2);
}

const configPath = process.env.NAGI_TEAM_CONFIG_PATH ||
  path.join(process.env.USERPROFILE || os.homedir(), '.agents', 'team-config.json');
const modelMultipliers = Object.create(null);
const freeModels = new Set(['hy4flash-free']);
let loadedCfg = null;
try {
  loadedCfg = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
  for (const m of loadedCfg?.models || []) {
    if (m.channel !== 'codebuddy' && !m.id?.startsWith('codebuddy/')) continue;
    const id = m.modelId || m.id?.slice('codebuddy/'.length);
    if (!id) continue;
    modelMultipliers[id] = m.multiplier;
    if (m.free === true) freeModels.add(id);
  }
} catch (error) {
  if (!values['ignore-config'] && error.code !== 'ENOENT') {
    console.error('无法读取团队配置，已停止 CodeBuddy 派单。');
    process.exit(4);
  }
}
if (!values['ignore-config']) {
  if (loadedCfg?.enabled === false || loadedCfg?.draining === true || loadedCfg?.channels?.codebuddy?.enabled === false) {
    console.error(loadedCfg.draining ? '优雅停机中，暂停 CodeBuddy 新派单。' : '多 Agent 协作总开关或 CodeBuddy 渠道已关闭。');
    process.exit(4);
  }
}

const pkgDir = path.join(
  process.env.USERPROFILE,
  '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code',
);
const { bin } = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
const cli = path.join(pkgDir, typeof bin === 'string' ? bin : bin.codebuddy);
fs.accessSync(cli, fs.constants.R_OK);

const env = { ...process.env };
let fileSettings;
if (workspaceFiles) {
  env.NAGI_CODEBUDDY_WORKSPACE = fs.realpathSync.native(process.cwd());
  const attempt = path.resolve(outDir);
  const attemptParent = fs.realpathSync.native(path.dirname(attempt));
  const attemptPath = path.join(attemptParent, path.basename(attempt));
  for (const directory of ['input', 'output']) {
    const stage = path.join(env.NAGI_CODEBUDDY_WORKSPACE, directory);
    if (!fs.lstatSync(stage).isDirectory()) {
      throw new Error(`文件派单需要真实目录 ${directory}/`);
    }
    const relative = path.relative(stage, attemptPath);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)) {
      throw new Error('派单日志目录应与 input/、output/ 分开');
    }
  }
  delete env.CODEBUDDY_IS_SANDBOX;
  const hook = path.join(__dirname, 'codebuddy-file-policy.cjs');
  fs.accessSync(hook, fs.constants.R_OK);
  const command = [process.execPath, hook]
    .map((entry) => {
      if (/["$%!`\r\n]/.test(entry)) throw new Error('Node 或插件路径包含无法安全传递给 Hook 的字符');
      return `"${entry.replaceAll('\\', '/')}"`;
    })
    .join(' ');
  fileSettings = {
    hooks: { PreToolUse: [{ matcher: 'Read|Write|Edit', hooks: [{ type: 'command', command }] }] },
    permissions: { deny: ['Bash', 'PowerShell', 'mcp__*'], disableBypassPermissionsMode: 'disable' },
  };
}

fs.accessSync(task, fs.constants.R_OK);
fs.mkdirSync(outDir);

let settingsPath;
if (fileSettings) {
  settingsPath = path.resolve(outDir, 'permissions.json');
  fs.writeFileSync(settingsPath, `${JSON.stringify(fileSettings, null, 2)}\n`, { flag: 'wx' });
}

const runtimeDir =
  process.env.NAGI_RUNTIME_DIR || path.join(process.env.USERPROFILE || os.homedir(), '.agents', 'nagi-team-runtime');
const healthPath = values['health-file'] || path.join(runtimeDir, 'health-state.json');
const ledgerPath = process.env.NAGI_USAGE_LEDGER_PATH || path.join(runtimeDir, 'usage-ledger.json');
const promptText = fs.readFileSync(task, 'utf8');
let activeRun;

function writeActiveRun(patch) {
  activeRun.update(patch);
}

function loadHealth() {
  try {
    const parsed = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.routes) return parsed;
  } catch {
    // Fresh state.
  }
  return { version: 1, updatedAt: new Date().toISOString(), routes: {} };
}

function saveHealth(state) {
  try {
    fs.mkdirSync(path.dirname(healthPath), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${healthPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, healthPath);
    } catch {
      fs.copyFileSync(tmp, healthPath);
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    // Non-fatal in sandboxed test fixtures.
  }
}

function classifyCodeBuddyError({ state, code, hasFinalResult, isErrorResult, resultText, stderrText }) {
  if (state === 'timed-out') return 'timed-out';
  if (state === 'partial') return 'partial';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'launch-failed') return 'process-error';
  if (state === 'exited' && code === 0 && hasFinalResult && !isErrorResult) return null;
  const combined = `${stderrText} ${resultText}`.toLowerCase();
  if (/\b(?:http|status)\s*[:=]?\s*402\b|insufficient.?balance|quota.?exceeded|usage limit|余额不足|积分不足|额度不足|额度已用尽/.test(combined)) return 'quota-exceeded';
  if (/\b(?:http|status)\s*[:=]?\s*429\b|rate.?limit|too many requests|限流/.test(combined)) return 'rate-limited';
  if (/\b(?:http|status)\s*[:=]?\s*(?:401|403)\b|unauthorized|not logged in|login required|authentication failed|未登录|请先登录/.test(combined)) return 'auth-failed';
  if (/context.?length|maximum context|too many tokens|token limit|prompt is too long|input.*too (?:long|large)|max.?tokens|exceeds.*context|上下文过长|超出.*上下文/.test(combined)) return 'context-length-exceeded';
  if (/invalid.?json|json.?parse|schema.?error|malformed.?json|format.?error|格式错误|无法解析/.test(combined)) return 'format-error';
  if (code === 0 && !hasFinalResult) return 'empty-output';
  if (code !== 0 || isErrorResult) return 'process-error';
  return null;
}

function updateHealth(routeKey, ok, category, message) {
  const health = loadHealth();
  const prev = health.routes[routeKey] || { consecutiveFailures: 0, recentOutcomes: [] };
  const prevOutcomes = Array.isArray(prev.recentOutcomes) ? prev.recentOutcomes : [];
  if (ok) {
    const recentOutcomes = [1, ...prevOutcomes].slice(0, 10);
    const successes = recentOutcomes.filter((v) => v === 1).length;
    health.routes[routeKey] = {
      consecutiveFailures: 0,
      lastCategory: null,
      cooldownUntil: null,
      needsRecheck: false,
      recentOutcomes,
      successRatePct: Math.round((successes / recentOutcomes.length) * 100),
      lastSuccessAt: new Date().toISOString(),
    };
  } else if (category && category !== 'cancelled') {
    const failures = (prev.consecutiveFailures || 0) + 1;
    const recentOutcomes = [0, ...prevOutcomes].slice(0, 10);
    const successes = recentOutcomes.filter((v) => v === 1).length;
    let cooldownMs = 0;
    if (category === 'quota-exceeded') cooldownMs = 15 * 60 * 1000;
    else if (category === 'rate-limited') cooldownMs = Math.min(120_000 * 2 ** (failures - 1), 15 * 60 * 1000);
    else if (category === 'auth-failed') cooldownMs = 5 * 60 * 1000;
    else if (category === 'timed-out' && failures >= 2) cooldownMs = Math.min(90_000 * 2 ** (failures - 2), 10 * 60 * 1000);
    health.routes[routeKey] = {
      consecutiveFailures: failures,
      lastCategory: category,
      lastMessage: message ? String(message).slice(0, 240) : undefined,
      lastFailureAt: new Date().toISOString(),
      cooldownUntil: cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null,
      needsRecheck: failures >= 3,
      recentOutcomes,
      successRatePct: Math.round((successes / recentOutcomes.length) * 100),
      lastSuccessAt: prev.lastSuccessAt || null,
    };
  }
  saveHealth(health);
}

function recordCodeBuddyLedger({ recordUsageEvent, computeRunSavings, attemptModel, attemptIndex, ok,
  durationMs, firstOutputMs, inputTokens, outputTokens, streamActualCredits, errorCategory }) {
  const route = `codebuddy/${attemptModel}`;
  const cost = computeRunSavings({
    channel: 'codebuddy', route, ok, inputTokens, outputTokens,
    free: freeModels.has(attemptModel),
    multiplier: modelMultipliers[attemptModel],
    actualCredits: streamActualCredits,
  });
  const credits = Number.isFinite(streamActualCredits) ? streamActualCredits : cost.subagentCredits;
  recordUsageEvent({
    channel: 'codebuddy', route, model: attemptModel, ok, durationMs, firstOutputMs,
    inputTokens, outputTokens, errorCategory, estimatedCredits: credits,
    savedAgTokens: cost.netSavedAgTokens,
    savedAgTurns: cost.savedAgTurns,
    savedAgCreditsEquiv: cost.savedAgCreditsEquiv,
    wastedTokens: ok ? 0 : inputTokens + outputTokens,
    wastedCredits: ok ? 0 : credits,
    agOrchestrationLossTokens: cost.agOrchestrationLossTokens,
    billingType: cost.billingType, subagentCostLabel: cost.subagentCostLabel,
    attemptUid: `${activeRun.runId}:${path.basename(outDir)}:${attemptIndex}`,
  }, ledgerPath);
}

let rawModels = [...new Set([model, ...(resume ? [] : values.fallback)])].slice(0, 4);
if (!values['ignore-config'] && loadedCfg) {
    const cfg = loadedCfg;
    let effectiveMode = cfg.budgetMode || 'all';
    const taskObj = values['task-type'] ? (cfg.tasks || []).find((t) => t.id === values['task-type']) : null;
    if (taskObj && taskObj.budgetPolicy && taskObj.budgetPolicy !== 'inherit') {
      effectiveMode = taskObj.budgetPolicy;
    }
    // Evaluate daily/weekly soft-cap downgrade for non-core tasks
    if (taskObj && !taskObj.isCore && cfg.quotaPolicy?.enabled) {
      try {
        const ldg = fs.existsSync(ledgerPath) ? JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) : null;
        const todayKey = new Date().toISOString().slice(0, 10);
        const dailyUsed = Number(ldg?.dailyCredits?.[todayKey] || 0);
        const weekCutoff = Date.now() - 7 * 24 * 3600 * 1000;
        let weeklyUsed = 0;
        for (const [d, v] of Object.entries(ldg?.dailyCredits || {})) {
          if (Date.parse(`${d}T23:59:59Z`) >= weekCutoff) weeklyUsed += Number(v || 0);
        }
        const hitCap =
          (cfg.quotaPolicy.dailyCreditsCap > 0 && dailyUsed >= cfg.quotaPolicy.dailyCreditsCap) ||
          (cfg.quotaPolicy.weeklyCreditsCap > 0 && weeklyUsed >= cfg.quotaPolicy.weeklyCreditsCap);
        if (hitCap) {
          const target = cfg.quotaPolicy.downgradeTarget === 'low-cost' ? 'low-cost' : 'free-only';
          const rank = { 'free-only': 0, 'low-cost': 1, all: 2 };
          if ((rank[target] ?? 0) < (rank[effectiveMode] ?? 2)) effectiveMode = target;
        }
      } catch {
        // Ignore ledger read errors.
      }
    }
    const filtered = rawModels.filter((m) => {
      const item = (cfg.models || []).find((x) => x.id === `codebuddy/${m}`);
      if (!item) return true;
      if (!item.enabled) return false;
      if (effectiveMode === 'free-only' && !item.free) return false;
      if (effectiveMode === 'low-cost' && !item.free && (item.multiplier == null || item.multiplier > 0.35)) return false;
      return true;
    });
    if (filtered.length === 0) {
      console.error(`所选 CodeBuddy 子模型已被当前配置禁用或超出预算模式：${rawModels.join(', ')}`);
      process.exit(4);
    }
    rawModels = filtered;
}
const initialHealth = loadHealth();
const nowMs = Date.now();
let candidateModels = values['ignore-cooldown'] || rawModels.length === 1
  ? rawModels
  : (() => {
      const active = rawModels.filter((m) => {
        const entry = initialHealth.routes?.[`codebuddy/${m}`];
        return !entry?.cooldownUntil || Date.parse(entry.cooldownUntil) <= nowMs;
      });
      return active.length > 0 ? active : rawModels;
    })();

const statusPath = path.join(outDir, 'status.json');
const attemptsPath = path.join(outDir, 'attempts.jsonl');
const finalResultPath = path.join(outDir, 'result.json');
const finalStderrPath = path.join(outDir, 'stderr.log');

function snapshotDirFingerprint(dirPath) {
  if (!dirPath) return '';
  try {
    if (!fs.existsSync(dirPath)) return '';
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const parts = [];
    for (const e of entries) {
      try {
        const st = fs.statSync(path.join(dirPath, e.name));
        parts.push(`${e.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
      } catch {}
    }
    return parts.sort().join('|');
  } catch {
    return '';
  }
}

function runSingleAttempt(attemptModel, attemptIndex, isSingle, { stdinOverride = null, redaction = null, restoreFn = null, graceMod = null, outputWatchDir = null, recordUsageEvent, computeRunSavings, withJsonFileLock } = {}) {
  return new Promise((resolve) => {
    const usePipeStdin = typeof stdinOverride === 'string';
    const input = usePipeStdin ? 'pipe' : fs.openSync(task, 'r');
    const resultPath = isSingle ? finalResultPath : path.join(outDir, `attempt-${attemptIndex}-result.json`);
    const stderrPath = isSingle ? finalStderrPath : path.join(outDir, `attempt-${attemptIndex}-stderr.log`);
    const streamLogPath = useStreamJson
      ? (isSingle ? path.join(outDir, 'stream.jsonl') : path.join(outDir, `attempt-${attemptIndex}-stream.jsonl`))
      : null;
    const resultStream = fs.createWriteStream(streamLogPath || resultPath, { flags: 'wx' });
    const stderrStream = fs.createWriteStream(stderrPath, { flags: 'wx' });

    const args = [
      cli,
      '-p',
      `--model=${attemptModel}`,
      useStreamJson ? '--output-format=stream-json' : '--output-format=json',
      ...(useStreamJson ? ['--include-partial-messages'] : []),
      '--permission-mode=dontAsk',
      '--strict-mcp-config',
      `--tools=${workspaceFiles ? 'Read,Write,Edit' : ''}`,
      `--max-turns=${maxTurns}`,
    ];
    if (settingsPath) args.push('--settings', settingsPath, '--setting-sources=');
    if (resume) args.push(`--resume=${resume}`);

    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    let firstOutputMs = null;
    const child = spawn(process.execPath, args, { env, stdio: [input, 'pipe', 'pipe'], windowsHide: true });
    if (usePipeStdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinOverride, 'utf8');
    } else {
      fs.closeSync(input);
    }
    writeActiveRun({
      route: `codebuddy/${attemptModel}`,
      model: attemptModel,
      childPid: child.pid,
      attemptIndex,
      totalCandidates: candidateModels.length,
      phase: attemptIndex > 1 ? `切换备选 #${attemptIndex}` : '等待输出',
    });

    let state = 'running';
    let timeoutStage;
    let launchError;
    let stopError;
    let stderrSample = '';

    function saveStatus(details = {}) {
      const status = { state, startedAt, timeoutSeconds, model: attemptModel, pid: child.pid, ...details };
      fs.writeFileSync(statusPath, `${JSON.stringify(status, null, 2)}\n`);
      return status;
    }

    function stop(reason, stage) {
      if (state !== 'running' || child.exitCode !== null || child.signalCode !== null) return;
      state = reason;
      if (stage) timeoutStage = stage;
      if (!child.pid) return;
      const taskkill = path.join(process.env.SystemRoot ?? 'C:/Windows', 'System32/taskkill.exe');
      const stopped = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      if (stopped.status !== 0 && !child.kill()) stopError = '未能确认子进程已终止';
    }

    saveStatus();
    const totalTimer = setTimeout(() => stop('timed-out', 'total'), timeoutSeconds * 1000);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let inputTokens = 0;
    let outputTokens = 0;
    let lastGraceCpuMs = null;
    let lastGraceDirFp = snapshotDirFingerprint(outputWatchDir);
    let graceExtended = false;
    let ndjsonCarry = '';
    let streamResultEvent = null;
    let streamDeltaText = '';
    let streamActualCredits = null;
    let sawThinking = false;

    const idleMs = idleSeconds > 0 && idleSeconds < timeoutSeconds ? idleSeconds * 1000 : 0;
    const graceGuard =
      idleMs > 0 && graceMod?.createGracefulTimer
        ? graceMod.createGracefulTimer({
            softMs: idleMs,
            graceMs: Math.min(25_000, Math.max(150, Math.round(idleMs * 0.35))),
            pollMs: Math.min(3_000, Math.max(50, Math.round(Math.min(25_000, Math.max(150, Math.round(idleMs * 0.35))) / 4))),
            maxExtensions: 2,
            checkActivity: async () => {
              const curDirFp = snapshotDirFingerprint(outputWatchDir);
              const dirChanged = Boolean(outputWatchDir && curDirFp !== lastGraceDirFp);
              lastGraceDirFp = curDirFp;
              const cpuMs = await graceMod.getProcessCpuMs(child.pid);
              const cpuDelta = cpuMs != null && lastGraceCpuMs != null && cpuMs - lastGraceCpuMs >= 25;
              if (cpuMs != null) lastGraceCpuMs = cpuMs;
              if (dirChanged) return { active: true, reason: 'output-file-growth' };
              if (cpuDelta) return { active: true, reason: 'cpu-active' };
              return { active: false };
            },
            onEnterGrace: async ({ graceMs: gMs }) => {
              lastGraceDirFp = snapshotDirFingerprint(outputWatchDir);
              writeActiveRun({ phase: `超时复核中 (+${Math.max(1, Math.round(gMs / 1000))}s)` });
              lastGraceCpuMs = await graceMod.getProcessCpuMs(child.pid);
            },
            onExtend: ({ reason }) => {
              graceExtended = true;
              writeActiveRun({ phase: `活跃推进·已续期 (${reason})` });
            },
            onHardTimeout: () => stop('timed-out', 'idle'),
          })
        : null;

    function captureUsage(ev) {
      const credits = ev?._meta?.['codebuddy.ai/sessionCost']?.total?.credits;
      if (Number.isFinite(credits)) streamActualCredits = credits;
      const usage = ev?.usage ?? ev?.message?.usage;
      const input = usage?.input_tokens ?? usage?.inputTokens;
      const output = usage?.output_tokens ?? usage?.outputTokens;
      if (Number.isFinite(input)) inputTokens = input;
      if (Number.isFinite(output)) outputTokens = output;
    }

    function handleStreamLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let ev;
      try { ev = JSON.parse(trimmed); } catch { return; }
      const inner = ev.type === 'stream_event' ? ev.event : ev;
      captureUsage(ev);
      if (inner !== ev) captureUsage(inner);
      const event = inner?.type === 'content_block_delta' ? inner.delta : inner;
      if (!['thinking_delta', 'text_delta', 'content_block_start', 'tool_use', 'assistant', 'result'].includes(event?.type)) return;
      graceGuard?.touch();
      if (event.type === 'thinking_delta' && !sawThinking) {
        sawThinking = true;
        writeActiveRun({ phase: '思考中' });
      } else if (event.type === 'text_delta' && typeof event.text === 'string') {
        streamDeltaText += event.text;
        if (firstOutputMs === null) {
          firstOutputMs = Date.now() - startMs;
          writeActiveRun({ phase: '生成中' });
        }
      }
      if (ev.type === 'result') streamResultEvent = ev;
    }

    child.stdout.on('data', (chunk) => {
      const text = stdoutDecoder.write(chunk);
      if (useStreamJson) {
        ndjsonCarry += text;
        let nl;
        while ((nl = ndjsonCarry.indexOf('\n')) !== -1) {
          handleStreamLine(ndjsonCarry.slice(0, nl));
          ndjsonCarry = ndjsonCarry.slice(nl + 1);
        }
      } else if (firstOutputMs === null) {
        firstOutputMs = Date.now() - startMs;
        writeActiveRun({ phase: '生成中' });
      }
      resultStream.write(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = stderrDecoder.write(chunk);
      stderrStream.write(text);
      if (stderrSample.length < 3000) stderrSample += text;
    });

    const onSigInt = () => stop('cancelled');
    const onSigTerm = () => stop('cancelled');
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    child.on('error', (error) => { launchError = error.message; });

    child.on('close', (code, signal) => {
      clearTimeout(totalTimer);
      graceGuard?.stop();
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      const tail = stdoutDecoder.end();
      const stderrTail = stderrDecoder.end();
      if (useStreamJson) ndjsonCarry += tail;
      stderrSample += stderrTail;
      resultStream.end(tail);
      stderrStream.end(stderrTail);

      const finish = () => {
        if (useStreamJson && ndjsonCarry.trim()) {
          handleStreamLine(ndjsonCarry);
          ndjsonCarry = '';
        }
        if (activeRun.isCancelled()) state = 'cancelled';
        if (state === 'running') state = launchError ? 'launch-failed' : 'exited';
        if (useStreamJson) {
          if (streamResultEvent) {
            fs.writeFileSync(resultPath, `${JSON.stringify(streamResultEvent)}\n`, 'utf8');
          } else {
            if (state === 'exited' || (state === 'timed-out' && streamDeltaText.trim())) state = 'partial';
            const partial = { type: 'result', subtype: 'partial', is_error: true, partial: true, result: streamDeltaText.trim() };
            fs.writeFileSync(resultPath, `${JSON.stringify(partial)}\n`, 'utf8');
          }
        }
        const hasStdout = fs.existsSync(resultPath) && fs.statSync(resultPath).size > 0;
        let hasFinalResult = false;
        let resultText = '';
        let reportedModel;
        let isErrorResult = false;
        let outputChars = 0;
        if (hasStdout) {
          try {
            resultText = fs.readFileSync(resultPath, 'utf8');
            const output = JSON.parse(resultText);
            // Safely restore redacted placeholders inside JSON string fields without breaking JSON escaping.
            if (redaction && redaction.count > 0 && restoreFn) {
              const walkRestore = (node) => {
                if (typeof node === 'string') return restoreFn(node, redaction.map);
                if (Array.isArray(node)) return node.map(walkRestore);
                if (node && typeof node === 'object') {
                  for (const k of Object.keys(node)) node[k] = walkRestore(node[k]);
                }
                return node;
              };
              const restoredObj = walkRestore(output);
              resultText = JSON.stringify(restoredObj);
              fs.writeFileSync(resultPath, resultText, 'utf8');
            }
            const entries = [output].flat();
            const resultEntry = entries.find((entry) => entry?.type === 'result');
            hasFinalResult = Boolean(resultEntry && !resultEntry.partial && (!useStreamJson || streamResultEvent));
            isErrorResult = Boolean(resultEntry?.is_error || resultEntry?.partial || resultEntry?.subtype === 'error');
            reportedModel =
              resultEntry?.providerData?.model ||
              resultEntry?._meta?.['codebuddy.ai/sessionCost']?.members?.[0]?.models?.[0];
            captureUsage(resultEntry);
            outputChars = typeof resultEntry?.result === 'string' ? resultEntry.result.length : resultText.length;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        const errorCategory = classifyCodeBuddyError({
          state: timeoutStage ? 'timed-out' : state,
          code,
          hasFinalResult,
          isErrorResult,
          resultText,
          stderrText: stderrSample,
        });
        const succeeded = state === 'exited' && code === 0 && !isErrorResult && hasStdout && (!useStreamJson || hasFinalResult);
        const record = {
          state,
          startedAt,
          finishedAt: new Date().toISOString(),
          timeoutSeconds,
          idleSeconds: idleSeconds > 0 ? idleSeconds : undefined,
          timeoutStage,
          streamMode: useStreamJson || undefined,
          firstOutputMs: firstOutputMs ?? undefined,
          actualCredits: streamActualCredits,
          inputTokens,
          outputTokens,
          model: attemptModel,
          reportedModel,
          pid: child.pid,
          cliExitCode: code,
          signal,
          hasStdout,
          hasFinalResult,
          errorCategory: errorCategory || undefined,
          graceExtended: graceExtended || undefined,
          launchError,
          stopError,
        };
        if (rawModels.length > 1) {
          fs.appendFileSync(attemptsPath, `${JSON.stringify(record)}\n`);
        }
        try {
          withJsonFileLock(healthPath, () => updateHealth(`codebuddy/${attemptModel}`, succeeded, errorCategory, stderrSample));
        } catch (error) {
          record.healthUpdateError = error.code || 'health-write-error';
        }
        recordCodeBuddyLedger({
          attemptModel,
          ok: succeeded,
          durationMs: Date.now() - startMs,
          firstOutputMs,
          inputTokens,
          outputTokens,
          recordUsageEvent,
          computeRunSavings,
          attemptIndex,
          streamActualCredits,
          errorCategory: errorCategory || null,
        });
        resolve({
          record,
          succeeded,
          resultPath,
          stderrPath,
          durationMs: Date.now() - startMs,
          firstOutputMs,
          outputChars,
        });
      };

      // Ensure streams flush before reading file sizes.
      let pending = 2;
      const done = () => { if (--pending === 0) finish(); };
      resultStream.writableFinished ? done() : resultStream.once('finish', done);
      stderrStream.writableFinished ? done() : stderrStream.once('finish', done);
    });
  });
}

(async () => {
  const { pathToFileURL } = require('node:url');
  const redactorMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'redactor.mjs')).href);
  const slicerMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'context-slicer.mjs')).href);
  const envelopeMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'task-envelope.mjs')).href);
  const resilienceMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'resilience.mjs')).href);
  const routeLearningMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'route-learning.mjs')).href);
  const graceMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'grace-timeout.mjs')).href);
  const { createActiveRun, deriveTaskLabel, recordDispatchTrace } = await import('./lib/run-tracker.mjs');
  const { recordUsageEvent } = await import('./lib/config-store.mjs');
  const ticketMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'ticket-engine.mjs')).href);

  const routingPolicy = { ...routeLearningMod.createDefaultRoutingPolicy(), ...(loadedCfg?.routingPolicy || {}) };
  const hintMatch = !values['task-type'] && routingPolicy.enableRouteHints && loadedCfg
    ? routeLearningMod.matchTaskRouteHint({ prompt: promptText, files: values['lock-file'] }, loadedCfg)
    : null;
  const effectiveTaskScope = values['task-type'] || hintMatch?.taskId || 'general';
  let stickyAvoided = [];
  if (!values['ignore-cooldown'] && !resume && routingPolicy.enableStickyAvoidance) {
    const stickyRes = routeLearningMod.filterRoutesByStickyAvoidance(
      candidateModels.map((m) => `codebuddy/${m}`),
      { taskScope: effectiveTaskScope, policy: routingPolicy },
    );
    candidateModels = stickyRes.active.map((r) => r.replace(/^codebuddy\//, ''));
    stickyAvoided = stickyRes.avoided;
    if (stickyAvoided.length > 0) {
      console.error(`[Nagi Sticky] 同会话已自动跳过避坑路线: ${stickyAvoided.map((a) => `${a.route}(${a.category})`).join(', ')}`);
    }
  }

  const rPolicy = { ...redactorMod.createDefaultRedactionPolicy(), ...(loadedCfg?.redactionPolicy || {}) };
  const doRedact = !values['no-redact'] && redactorMod.shouldRedactChannel(rPolicy, 'codebuddy');
  const redaction = doRedact
    ? redactorMod.redactText(promptText, { redactPii: rPolicy.redactPii })
    : { text: promptText, count: 0, categories: {}, map: {} };
  const restoreFn = redaction.count > 0 && rPolicy.restoreOnReturn && !values['no-restore'] ? redactorMod.restoreText : null;

  const cPolicy = { ...slicerMod.createDefaultContextPolicy(), ...(loadedCfg?.contextPolicy || {}) };
  const cbBudgetMode = loadedCfg?.budgetMode || 'all';
  const cbM4Allowed = loadedCfg
    ? cbBudgetMode !== 'free-only' && Boolean((loadedCfg.models || []).find((m) => m.id === 'codebuddy/minimax-m4' && m.enabled))
    : false;
  const ctxRes = values['no-slice'] || resume
    ? { action: 'pass', prompt: redaction.text, routes: candidateModels.map((m) => `codebuddy/${m}`), metrics: { chars: redaction.text.length }, warning: null }
    : slicerMod.applyContextPolicy({
        prompt: redaction.text,
        routes: candidateModels.map((m) => `codebuddy/${m}`),
        policy: cPolicy,
        fallbackEscalateRoute: !process.env.NAGI_PARENT_RUN_ID && cbM4Allowed ? 'codebuddy/minimax-m4' : null,
      });
  if (ctxRes.warning) console.error(`[Nagi Context] ${ctxRes.warning}`);
  const effectiveModels = ctxRes.routes.map((r) => r.replace(/^codebuddy\//, ''));

  const envPolicy = { ...envelopeMod.createDefaultEnvelopePolicy(), ...(loadedCfg?.envelopePolicy || {}) };
  const explicitEnv = values.envelope ? true : values['no-envelope'] ? false : null;
  const useEnvelope = !resume && envelopeMod.shouldInjectEnvelope(envPolicy, { isWritable: workspaceFiles, explicitFlag: explicitEnv });
  const envWrapped = useEnvelope
    ? envelopeMod.wrapWithTaskEnvelope(ctxRes.prompt, { allowedFiles: values['lock-file'], isWritable: workspaceFiles })
    : { text: ctxRes.prompt, injected: false };
  const finalPromptText = envWrapped.text;
  const usePromptOverride = redaction.count > 0 || ctxRes.action === 'sliced' || envWrapped.injected;

  let fileLockHandle = { lockedPaths: [], release: () => {} };
  if (envPolicy.enableFileLocks && values['lock-file'].length > 0) {
    try {
      fileLockHandle = resilienceMod.acquireFileLocks(values['lock-file'], {
        ownerRoute: `codebuddy/${effectiveModels[0]}`,
        runtimeDir,
      });
    } catch (lockErr) {
      if (lockErr?.code === 'NAGI_FILE_LOCKED') {
        console.error(lockErr.message);
        process.exit(5);
      }
      throw lockErr;
    }
  }
  const outputWatchDir = workspaceFiles ? path.join(env.NAGI_CODEBUDDY_WORKSPACE, 'output') : null;
  const beforeSnap = outputWatchDir ? envelopeMod.snapshotDirectoryState(outputWatchDir) : null;

  const isSingle = effectiveModels.length === 1;
  const runStartedAt = new Date().toISOString();
  const runStartMs = Date.now();
  const traceAttempts = [];
  const taskLabel = deriveTaskLabel(redaction.text, values.label);
  let last;
  try {
    activeRun = createActiveRun({
      channel: 'codebuddy', route: `codebuddy/${effectiveModels[0]}`, model: effectiveModels[0],
      taskLabel, outDir, totalCandidates: effectiveModels.length, phase: '等待输出',
    }, runtimeDir);
    for (let i = 0; i < effectiveModels.length; i++) {
      last = await runSingleAttempt(effectiveModels[i], i + 1, isSingle, {
        stdinOverride: usePromptOverride ? finalPromptText : null,
        redaction,
        restoreFn,
        graceMod,
        outputWatchDir,
        recordUsageEvent,
        computeRunSavings: ticketMod.computeRunSavings,
        withJsonFileLock: resilienceMod.withJsonFileLock,
      });
      traceAttempts.push({
        index: i + 1,
        route: `codebuddy/${last.record.model}`,
        model: last.record.model,
        channel: 'codebuddy',
        free: freeModels.has(last.record.model),
        multiplier: modelMultipliers[last.record.model],
        actualCredits: last.record.actualCredits,
        inputTokens: last.record.inputTokens,
        outputTokens: last.record.outputTokens,
        state: last.record.state,
        ok: last.succeeded,
        errorCategory: last.record.errorCategory || null,
        durationMs: last.durationMs,
        firstOutputMs: last.firstOutputMs,
      });
      routeLearningMod.recordStickyOutcome({
        route: `codebuddy/${last.record.model}`,
        taskScope: effectiveTaskScope,
        category: last.record.errorCategory || null,
        ok: last.succeeded,
        policy: routingPolicy,
      });
      if (!isSingle) {
        fs.copyFileSync(last.resultPath, finalResultPath);
        fs.copyFileSync(last.stderrPath, finalStderrPath);
      }
      const { record, succeeded } = last;
      if (redaction.count > 0) {
        record.redactedCount = redaction.count;
        record.redactedCategories = redaction.categories;
      }
      if (ctxRes.action !== 'pass') {
        record.contextAction = ctxRes.action;
        record.estimatedTokens = ctxRes.metrics?.estimatedTokens;
      }
      const finalStatus = isSingle ? record : { ...record, attemptCount: i + 1 };
      fs.writeFileSync(statusPath, `${JSON.stringify(finalStatus, null, 2)}\n`);

      if (
        succeeded ||
        record.state === 'cancelled' ||
        record.errorCategory === 'auth-failed'
      ) {
        break;
      }
      // For --workspace-files, stop fallback if the previous attempt already wrote files to output/.
      if (workspaceFiles) {
        const outputDir = path.join(env.NAGI_CODEBUDDY_WORKSPACE, 'output');
        if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
          break;
        }
      }
    }
  } finally {
    fileLockHandle.release();
    activeRun?.cleanup();
  }

  const touchedFiles = beforeSnap && outputWatchDir
    ? envelopeMod.diffDirectorySnapshots(beforeSnap, envelopeMod.snapshotDirectoryState(outputWatchDir))
    : [];
  if (touchedFiles.length > 0 || envWrapped.injected) {
    try {
      const curStatus = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
      if (envWrapped.injected) curStatus.envelopeInjected = true;
      if (touchedFiles.length > 0) {
        curStatus.touchedFileCount = touchedFiles.length;
        curStatus.touchedFiles = touchedFiles.slice(0, 12);
      }
      fs.writeFileSync(statusPath, `${JSON.stringify(curStatus, null, 2)}\n`);
    } catch {}
  }

  // Always emit clean stripped answer.md beside result.json (eliminates 150KB+ system/reasoning bloat)
  const cleanAns = last?.succeeded
    ? ticketMod.extractCleanCodeBuddyAnswer(finalResultPath, path.join(outDir, 'answer.md'))
    : { text: '', usage: null, answerPath: null };
  const savings = ticketMod.computeRunSavings({
    channel: 'codebuddy',
    route: `codebuddy/${last.record.model}`,
    attempts: traceAttempts,
    inputChars: finalPromptText.length,
    outputChars: cleanAns.text.length || last.outputChars || 0,
    ok: last.succeeded,
  });

  recordDispatchTrace({
    runId: activeRun.runId,
    startedAt: runStartedAt,
    finishedAt: new Date().toISOString(),
    channel: 'codebuddy',
    taskLabel,
    state: last.record.state,
    ok: last.succeeded,
    durationMs: Date.now() - runStartMs,
    firstOutputMs: last.firstOutputMs,
    inputChars: finalPromptText.length,
    originalChars: promptText.length,
    outputChars: cleanAns.text.length || last.outputChars || 0,
    hitRoute: `codebuddy/${last.record.model}`,
    errorCategory: last.record.errorCategory || null,
    redactedCount: redaction.count,
    redactedCategories: redaction.count > 0 ? redaction.categories : null,
    contextAction: ctxRes.action !== 'pass' ? ctxRes.action : null,
    envelopeInjected: envWrapped.injected,
    touchedFileCount: touchedFiles.length,
    touchedFiles: touchedFiles.slice(0, 12),
    matchedTaskId: effectiveTaskScope !== 'general' ? effectiveTaskScope : null,
    stickySkippedRoutes: stickyAvoided.map((a) => a.route),
    graceExtended: Boolean(last.record.graceExtended),
    savings,
    attempts: traceAttempts,
  }, runtimeDir);

  const { record } = last;
  process.exitCode =
    { 'timed-out': 124, cancelled: 130, 'launch-failed': 1 }[record.state] ??
    (record.timeoutStage ? 124 : record.errorCategory === 'auth-failed' ? 3 : last.succeeded ? 0 : record.cliExitCode || 1);
})().catch((err) => {
  activeRun?.cleanup();
  console.error(err.message ?? String(err));
  process.exitCode = 1;
});
