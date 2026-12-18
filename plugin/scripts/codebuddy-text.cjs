const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { StringDecoder } = require('node:string_decoder');

const { values } = parseArgs({
  options: {
    task: { type: 'string' },
    model: { type: 'string' },
    'account-slot': { type: 'string' },
    fallback: { type: 'string', multiple: true, default: [] },
    'out-dir': { type: 'string' },
    'max-turns': { type: 'string', default: '1' },
    'timeout-seconds': { type: 'string', default: '300' },
    'idle-seconds': { type: 'string', default: '0' },
    stream: { type: 'boolean', default: false },
    'workspace-files': { type: 'boolean' },
    'workspace-rw': { type: 'boolean' },
    'allow-scope': { type: 'string', multiple: true, default: [] },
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
const allowScopes = values['allow-scope'];
const workspaceRw = Boolean(values['workspace-rw'] || allowScopes.length);
const workspaceFiles = workspaceRw || Boolean(values['workspace-files']);
const timeoutSeconds = Number(values['timeout-seconds']);
const idleSeconds = Number(values['idle-seconds']);
const useStreamJson = Boolean(values.stream || idleSeconds > 0);
const configuredLimit = Number(process.env.NAGI_CB_MAX_STREAM_BYTES);
const maxStreamBytes = Number.isSafeInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 4 * 1024 * 1024;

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
  process.env.USERPROFILE || os.homedir(),
  '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code',
);
let cli;
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  const entry = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.codebuddy;
  if (typeof entry !== 'string' || !entry.trim()) throw new Error('缺少有效的 bin 字段');
  cli = path.join(pkgDir, entry);
  if (!fs.statSync(cli).isFile()) throw new Error('bin 未指向文件');
  fs.accessSync(cli, fs.constants.R_OK);
} catch (error) {
  // Exit before any model attempt. Do not echo malformed package contents.
  const reason = error instanceof SyntaxError ? 'SyntaxError (JSON 解析失败)' : error.message;
  console.error(`CodeBuddy package.json 预检失败：${reason}`);
  process.exit(4);
}

const env = { ...process.env };
delete env.NAGI_CODEBUDDY_POLICY_MODE;
delete env.NAGI_CODEBUDDY_ALLOW_SCOPES;
let fileSettings;
if (workspaceFiles) {
  env.NAGI_CODEBUDDY_WORKSPACE = fs.realpathSync.native(process.cwd());
  if (workspaceRw) {
    for (const scope of allowScopes) {
      const rel = path.relative(process.cwd(), path.resolve(scope));
      if (!scope.trim() || path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
        throw new Error(`--allow-scope 必须位于工作目录内：${scope}`);
      }
    }
    env.NAGI_CODEBUDDY_POLICY_MODE = 'workspace-rw';
    env.NAGI_CODEBUDDY_ALLOW_SCOPES = JSON.stringify(allowScopes);
  } else {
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

function classifyCodeBuddyError({ state, code, hasFinalResult, isErrorResult, resultText, stderrText, accountSlot }) {
  if (state === 'degenerate-output') return state;
  if (state === 'timed-out') return 'timed-out';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'launch-failed') return 'preflight-error';
  if (state === 'partial' && !accountSlot) return 'partial';
  if (state === 'exited' && code === 0 && hasFinalResult && !isErrorResult) return null;
  // Partial assistant text can itself discuss rate limits. Only use actual stream diagnostics.
  const combined = (state === 'partial' ? stderrText : `${stderrText} ${resultText}`).toLowerCase();
  const status = accountSlot && combined.match(/(?:^\s*|\b(?:http|status(?:_?code)?|code|result|error)["'\s:=]*)(402|429)\b/)?.[1];
  if (status === '402' || /\b(?:http|status)\s*[:=]?\s*402\b|insufficient.?balance|quota.?exceeded|usage limit|余额不足|积分不足|额度不足|额度已用尽/.test(combined)) return 'quota-exceeded';
  if (status === '429' || /\b(?:http|status)\s*[:=]?\s*429\b|rate.?limit|too many requests|限流/.test(combined)) return 'rate-limited';
  if (state === 'partial') return 'partial';
  if (/\b(?:http|status)\s*[:=]?\s*(?:401|403)\b|unauthorized|not logged in|login required|authentication failed|未登录|请先登录/.test(combined)) return 'auth-failed';
  if (/context.?length|maximum context|too many tokens|token limit|prompt is too long|input.*too (?:long|large)|max.?tokens|exceeds.*context|上下文过长|超出.*上下文/.test(combined)) return 'context-length-exceeded';
  if (/invalid.?json|json.?parse|schema.?error|malformed.?json|format.?error|格式错误|无法解析/.test(combined)) return 'format-error';
  if (code === 0 && !hasFinalResult) return 'empty-output';
  if (code !== 0 || isErrorResult) return 'process-error';
  return null;
}

function isAccountLimit(category) {
  return category === 'quota-exceeded' || category === 'rate-limited';
}

function updateHealth(resilience, model, accountSlot, ok, category, message) {
  if (!ok && (!category || category === 'cancelled')) return;
  resilience.updateHealthLocked(healthPath, (health) => {
    const modelKey = `codebuddy/${model}`;
    const slotKey = `codebuddy:${accountSlot}`;
    if (ok) {
      resilience.recordRouteSuccess(health, modelKey);
      // Another in-flight request may have just exhausted the same account.
      if (accountSlot && !resilience.getRouteCooldown(health, slotKey).coolingDown) {
        resilience.recordRouteSuccess(health, slotKey);
      }
    } else if (accountSlot && isAccountLimit(category)) {
      resilience.recordRouteFailure(health, slotKey, { category });
    } else {
      resilience.recordRouteFailure(health, modelKey, { category, message: message.slice(0, 240) });
    }
  });
}

function recordCodeBuddyLedger({ recordUsageEvent, computeRunSavings, attemptModel, attemptIndex, accountSlot, ok,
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
    channel: 'codebuddy', route, model: attemptModel, accountSlot, ok, durationMs, firstOutputMs,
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

const statusPath = path.join(outDir, 'status.json');
const attemptsPath = path.join(outDir, 'attempts.jsonl');
const finalResultPath = path.join(outDir, 'result.json');
const finalStderrPath = path.join(outDir, 'stderr.log');

function hasPseudoToolLoop(text) {
  return (text.match(/Read["']>|<tool_calls?[:>]/gi) || []).length >= 12;
}

function isResultError(entry) {
  return Boolean(entry?.is_error || entry?.partial || /^error(?:_|$)/.test(entry?.subtype));
}

// Track consecutive matches at each possible period across arbitrary delta boundaries.
// Comparing against the preceding copy 24 times proves 25 copies, without backtracking.
function createLoopDetector({ json = false } = {}) {
  const history = new Uint16Array(32);
  const matches = new Uint16Array(33);
  let position = 0;
  let lastContent = -Infinity;
  let recent = '';
  let pendingEscape = '';
  return (text) => {
    if (json) {
      // An escape can span deltas. Normalize formatting escapes before comparing periods.
      const raw = pendingEscape + text;
      pendingEscape = '';
      text = raw.replace(/\\(u[\da-fA-F]{4}|["\\/bfnrt])|\\(?:u[\da-fA-F]{0,3})?$/g, (match, escape) => {
        if (!escape) {
          pendingEscape = match;
          return '';
        }
        return escape[0] === 'u' ? String.fromCharCode(parseInt(escape.slice(1), 16)) : ' ';
      });
    }
    for (let i = 0; i < text.length; i++, position++) {
      const code = text.charCodeAt(i);
      // Markdown rules, alignment rows and indentation can repeat indefinitely.
      if (!/[-=*/_|:+~\s]/.test(text[i])) lastContent = position;
      for (let period = 2; period <= 32 && period <= position; period++) {
        matches[period] = history[(position - period) & 31] === code ? matches[period] + 1 : 0;
        if (matches[period] >= period * 24 && position - lastContent < period) return true;
      }
      history[position & 31] = code;
    }
    // Varying arguments can hide a loop from the exact-period test.
    for (let i = 0; i < text.length; i += 512) {
      recent = (recent + text.slice(i, i + 512)).slice(-1536);
      if (hasPseudoToolLoop(recent)) return true;
    }
    return false;
  };
}

function runSingleAttempt(attemptModel, attemptIndex, isSingle, {
  stdinOverride = null, redaction = null, restoreFn = null, resilience, recordUsageEvent, computeRunSavings,
  accountSlot, attemptEnv = env, totalCandidates,
} = {}) {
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
    const child = spawn(process.execPath, args, {
      env: attemptEnv, stdio: [input, 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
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
      totalCandidates,
      phase: attemptIndex > 1 ? `切换备选 #${attemptIndex}` : '等待输出',
    });

    let state = 'running';
    let timeoutStage;
    let launchError;
    let stopError;
    let stderrSample = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let streamActualCredits = null;

    function saveStatus(details = {}) {
      const status = { state, startedAt, timeoutSeconds, model: attemptModel, accountSlot, pid: child.pid, ...details };
      fs.writeFileSync(statusPath, `${JSON.stringify(status, null, 2)}\n`);
      return status;
    }

    function stop(reason, stage) {
      if (state !== 'running') return;
      state = reason;
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      if (stage) timeoutStage = stage;
      // A final unterminated JSON line may be decoded after the child already exited.
      if (child.exitCode === null && child.signalCode === null && !resilience.killProcessTree(child.pid, child)) {
        stopError = '未能确认子进程已终止';
      }
      if (reason === 'degenerate-output' || reason === 'timed-out') {
        saveStatus({
          errorCategory: reason, timeoutStage, hasFinalResult: false,
          firstOutputMs: firstOutputMs ?? undefined, actualCredits: streamActualCredits, inputTokens, outputTokens, cachedInputTokens,
        });
      }
    }

    saveStatus();
    const totalTimer = setTimeout(() => stop('timed-out', 'total'), timeoutSeconds * 1000);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let streamBytes = 0;
    const isDeltaLoop = createLoopDetector();
    const isJsonLoop = createLoopDetector({ json: true });
    let ndjsonCarry = '';
    let streamResultEvent = null;
    let streamError = '';
    let streamDeltaText = '';
    let lastDeltaType;

    const idleMs = idleSeconds > 0 && idleSeconds < timeoutSeconds ? idleSeconds * 1000 : 0;
    const idleTimer = idleMs ? setTimeout(() => stop('timed-out', 'idle'), idleMs) : null;

    let lastTelemetry = 0;
    let pendingTelemetry = false;
    function flushTelemetry(force = false) {
      const now = Date.now();
      if (!pendingTelemetry || !activeRun?.update || !activeRun.filePath || (!force && now - lastTelemetry < 1500) ||
          !fs.existsSync(activeRun.filePath)) return;
      pendingTelemetry = false;
      lastTelemetry = now;
      activeRun.update({
        liveUsage: { inputTokens, outputTokens, cachedInputTokens },
        liveCredits: streamActualCredits,
      });
    }

    function captureUsage(ev) {
      const turn = ev?._meta?.['codebuddy.ai/turnUsage']?.total;
      const session = ev?._meta?.['codebuddy.ai/sessionCost']?.total;
      const usage = ev?.usage ?? ev?.message?.usage;
      const credits = turn?.credits ?? session?.credits ?? usage?.credits ?? usage?.credit;
      const tokens = turn?.usage ?? usage ?? session?.usage;
      const input = tokens?.input_tokens ?? tokens?.inputTokens;
      const output = tokens?.output_tokens ?? tokens?.outputTokens;
      // Assistant snapshots can replay a single step or placeholder zeroes after a cumulative update.
      const final = ev?.type === 'result' && !isResultError(ev);
      if (Number.isFinite(credits) && (final || credits >= (streamActualCredits ?? 0))) streamActualCredits = credits;
      if (Number.isFinite(input) && (final || input >= inputTokens)) inputTokens = input;
      if (Number.isFinite(output) && (final || output >= outputTokens)) outputTokens = output;
      const cached = tokens?.cache_read_input_tokens ?? tokens?.cached_input_tokens ?? tokens?.cachedInputTokens;
      if (Number.isFinite(cached) && (final || cached >= cachedInputTokens)) cachedInputTokens = cached;
      if ([input, output, cached, credits].some(Number.isFinite)) pendingTelemetry = true;
      flushTelemetry(ev?.type === 'result');
    }

    function handleStreamLine(line) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let ev;
      try { ev = JSON.parse(trimmed); } catch { return; }
      const inner = ev.type === 'stream_event' ? ev.event : ev;
      if (accountSlot && inner?.type === 'error') streamError = trimmed.slice(0, 3000);
      captureUsage(ev);
      if (inner !== ev) captureUsage(inner);
      const content = inner?.message?.content;
      const toolStart = inner?.type === 'content_block_start' && inner.content_block?.type === 'tool_use';
      const toolMessage = Array.isArray(content) && (
        (inner.type === 'assistant' && content.some(b => b?.type === 'tool_use')) ||
        (inner.type === 'user' && content.some(b => b?.type === 'tool_result'))
      );
      if (toolStart || toolMessage) idleTimer?.refresh();
      const event = inner?.type === 'content_block_delta' ? inner.delta : inner;
      // Only deltas establish periodic repetition. Snapshots can replay prior text.
      if (event?.type === 'result') {
        streamResultEvent = event;
        return;
      }
      if (event?.type === 'assistant') {
        const body = Array.isArray(content) ? content.map((b) => b?.text || b?.thinking || '').join('') : content;
        if (typeof body === 'string' && hasPseudoToolLoop(body)) stop('degenerate-output');
        return;
      }
      const thinking = event?.type === 'thinking_delta';
      const json = event?.type === 'input_json_delta';
      const delta = json ? event.partial_json
        : thinking ? event.thinking ?? event.text
        : event?.type === 'text_delta' ? event.text : null;
      if (typeof delta !== 'string' || !delta) return;
      if (json ? isJsonLoop(delta) : isDeltaLoop(delta)) return stop('degenerate-output');
      if (!thinking && !json) streamDeltaText += delta;
      if (!delta.trim()) return;
      idleTimer?.refresh();
      if (!thinking && firstOutputMs === null) firstOutputMs = Date.now() - startMs;
      if (lastDeltaType !== event.type) {
        lastDeltaType = event.type;
        writeActiveRun({ phase: thinking ? '思考中' : json ? '生成工具参数' : '生成中' });
      }
    }

    child.stdout.on('data', (chunk) => {
      if (state !== 'running') return;
      if (useStreamJson) {
        streamBytes += chunk.length;
        if (streamBytes > maxStreamBytes) return stop('degenerate-output');
      }
      resultStream.write(chunk);
      if (useStreamJson) {
        ndjsonCarry += stdoutDecoder.write(chunk);
        let nl;
        while (state === 'running' && (nl = ndjsonCarry.indexOf('\n')) !== -1) {
          handleStreamLine(ndjsonCarry.slice(0, nl));
          ndjsonCarry = ndjsonCarry.slice(nl + 1);
        }
      } else if (firstOutputMs === null) {
        firstOutputMs = Date.now() - startMs;
        writeActiveRun({ phase: '生成中' });
      }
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
      clearTimeout(idleTimer);
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
      const tail = stdoutDecoder.end();
      const stderrTail = stderrDecoder.end();
      if (useStreamJson) ndjsonCarry += tail;
      stderrSample += stderrTail;
      resultStream.end();
      stderrStream.end(stderrTail);

      const finish = () => {
        if (state === 'running' && useStreamJson && ndjsonCarry.trim()) {
          handleStreamLine(ndjsonCarry);
          ndjsonCarry = '';
        }
        if (activeRun.isCancelled()) state = 'cancelled';
        // Detect CLI loader failures before synthesizing a partial stream result.
        if (state === 'running' && code !== 0 && resultStream.bytesWritten === 0 && !launchError) {
          launchError = stderrSample.split(/\r?\n/).find((line) =>
            /Cannot find (?:package|module)|ERR_(?:MODULE_NOT_FOUND|INVALID_PACKAGE_CONFIG)|^SyntaxError:|Invalid package config/i.test(line));
        }
        if (state === 'running') state = launchError ? 'launch-failed' : 'exited';
        if (useStreamJson) {
          if (state === 'degenerate-output') {
            streamResultEvent = null;
            fs.writeFileSync(resultPath, JSON.stringify({ type: 'result', subtype: state, is_error: true, result: '' }));
          } else if (streamResultEvent) {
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
            isErrorResult = isResultError(resultEntry);
            reportedModel =
              resultEntry?.providerData?.model ||
              resultEntry?._meta?.['codebuddy.ai/sessionCost']?.members?.[0]?.models?.[0];
            captureUsage(resultEntry);
            outputChars = typeof resultEntry?.result === 'string' ? resultEntry.result.length : resultText.length;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
        }
        // The CLI can put the reason in errors[] or errors_info instead of result.
        // Only expose the matched diagnostic, never the full response or tool arguments.
        const turnLimit = /Max turns\s*\(\d+\)\s+exceeded/i;
        let turnError;
        if (isErrorResult || code !== 0 || !hasFinalResult) {
          if (hasFinalResult) turnError = resultText.match(turnLimit)?.[0];
          turnError ??= stderrSample.match(turnLimit)?.[0];
        }
        const errorCategory = classifyCodeBuddyError({
          accountSlot,
          state: timeoutStage ? 'timed-out' : state,
          code,
          hasFinalResult,
          isErrorResult,
          resultText,
          stderrText: streamError ? `${stderrSample} ${streamError}` : stderrSample,
        });
        const succeeded = state === 'exited' && code === 0 && !isErrorResult && hasStdout &&
          (!useStreamJson || hasFinalResult) && !(accountSlot && isAccountLimit(errorCategory));
        flushTelemetry(true);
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
          cachedInputTokens,
          model: attemptModel,
          accountSlot,
          reportedModel,
          pid: child.pid,
          cliExitCode: code,
          signal,
          hasStdout,
          hasFinalResult,
          errorCategory: errorCategory || undefined,
          errorMessage: launchError ?? turnError,
          launchError,
          stopError,
        };
        if (rawModels.length > 1 || accountSlot) {
          fs.appendFileSync(attemptsPath, `${JSON.stringify(record)}\n`);
        }
        try {
          updateHealth(resilience, attemptModel, accountSlot, succeeded, errorCategory, stderrSample);
        } catch (error) {
          record.healthUpdateError = error.code || 'health-write-error';
        }
        recordCodeBuddyLedger({
          attemptModel,
          accountSlot,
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
  const { createActiveRun, deriveTaskLabel, recordDispatchTrace } = await import('./lib/run-tracker.mjs');
  const { recordUsageEvent, loadUsageLedger } = await import('./lib/config-store.mjs');
  const pool = await import('./lib/cb-account-pool.mjs');
  const ticketMod = await import(pathToFileURL(path.join(__dirname, 'lib', 'ticket-engine.mjs')).href);

  const initialHealth = resilienceMod.loadHealth(healthPath);
  let candidateModels = rawModels;
  if (!values['ignore-cooldown'] && rawModels.length > 1) {
    const active = rawModels.filter((m) => !resilienceMod.getRouteCooldown(initialHealth, `codebuddy/${m}`).coolingDown);
    if (active.length) candidateModels = active;
  }
  const preferredSlot = values['account-slot'];
  if (preferredSlot !== undefined) pool.validateAccountSlot(preferredSlot);
  const accounts = pool.listAccounts({ runtimeDir, health: initialHealth });
  if (accounts.length && preferredSlot && !accounts.some((slot) => slot.id === preferredSlot)) {
    throw new Error(`未托管 CodeBuddy 槽位 ${preferredSlot}`);
  }
  const excludeSlots = [];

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
    ? envelopeMod.wrapWithTaskEnvelope(ctxRes.prompt, { allowedFiles: workspaceRw ? allowScopes : values['lock-file'], isWritable: workspaceFiles })
    : { text: ctxRes.prompt, injected: false };
  // Preserve byte-for-byte stdin for the legacy non-streaming resume transport.
  const finalPromptText = workspaceFiles || (resume && !useStreamJson)
    ? envWrapped.text : envelopeMod.withTextOnlyNotice(envWrapped.text);
  const usePromptOverride = finalPromptText !== promptText;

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
  const outputWatchDir = workspaceRw ? process.cwd() : workspaceFiles ? path.join(env.NAGI_CODEBUDDY_WORKSPACE, 'output') : null;
  const snapshot = () => envelopeMod.snapshotDirectoryState(outputWatchDir, 1200, outDir);
  const beforeSnap = outputWatchDir ? snapshot() : null;

  const totalCandidates = effectiveModels.length + Math.max(0, accounts.length - 1);
  const isSingle = totalCandidates === 1;
  const runStartedAt = new Date().toISOString();
  const runStartMs = Date.now();
  const traceAttempts = [];
  const taskLabel = deriveTaskLabel(redaction.text, values.label);
  let last;
  try {
    activeRun = createActiveRun({
      channel: 'codebuddy', route: `codebuddy/${effectiveModels[0]}`, model: effectiveModels[0],
      taskLabel, outDir, totalCandidates, phase: '等待输出',
    }, runtimeDir);
    for (let i = 0; i < effectiveModels.length;) {
      // The unified dispatcher passes --ignore-cooldown for models. It does not own slot cooldowns.
      const account = accounts.length ? pool.selectBestAccount({
        runtimeDir, preferredSlot, excludeSlots,
        health: resilienceMod.loadHealth(healthPath), ledger: loadUsageLedger(ledgerPath),
      }) : null;
      if (accounts.length && !account) {
        if (last) break;
        const errorMessage = 'CodeBuddy 托管账号均在冷却中';
        const errorCategory = accounts.some((slot) => slot.cooldown.reason === 'rate-limited') ? 'rate-limited' : 'quota-exceeded';
        fs.writeFileSync(statusPath, JSON.stringify({
          state: 'rejected', model: effectiveModels[i], errorCategory, errorMessage, attemptCount: 0,
        }, null, 2) + '\n');
        throw new Error(errorMessage);
      }
      const isolated = account ? pool.prepareIsolatedAccountEnv(account.id, { runtimeDir, env }) : null;
      const attemptIndex = traceAttempts.length + 1;
      last = await runSingleAttempt(effectiveModels[i], attemptIndex, isSingle, {
        accountSlot: isolated?.slotId,
        attemptEnv: isolated?.env,
        totalCandidates,
        stdinOverride: usePromptOverride ? finalPromptText : null,
        redaction,
        restoreFn,
        resilience: resilienceMod,
        recordUsageEvent,
        computeRunSavings: ticketMod.computeRunSavings,
      });
      traceAttempts.push({
        index: attemptIndex,
        accountSlot: last.record.accountSlot,
        route: `codebuddy/${last.record.model}`,
        model: last.record.model,
        channel: 'codebuddy',
        free: freeModels.has(last.record.model),
        multiplier: modelMultipliers[last.record.model],
        actualCredits: last.record.actualCredits,
        inputTokens: last.record.inputTokens,
        outputTokens: last.record.outputTokens,
        cachedInputTokens: last.record.cachedInputTokens,
        state: last.record.state,
        ok: last.succeeded,
        errorCategory: last.record.errorCategory || null,
        durationMs: last.durationMs,
        firstOutputMs: last.firstOutputMs,
      });
      const retryAccount = account && isAccountLimit(last.record.errorCategory);
      if (!retryAccount) {
        routeLearningMod.recordStickyOutcome({
          route: `codebuddy/${last.record.model}`,
          taskScope: effectiveTaskScope,
          category: last.record.errorCategory || null,
          ok: last.succeeded,
          policy: routingPolicy,
        });
      }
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
      const finalStatus = isSingle ? record : { ...record, attemptCount: attemptIndex };
      fs.writeFileSync(statusPath, `${JSON.stringify(finalStatus, null, 2)}\n`);

      if (
        succeeded ||
        record.state === 'cancelled' ||
        record.errorCategory === 'preflight-error' ||
        record.errorCategory === 'auth-failed'
      ) {
        break;
      }
      // For --workspace-files, stop fallback if the previous attempt already wrote files to output/.
      if (workspaceRw) {
        if (!isSingle && envelopeMod.assessWriteChanges({ beforeDir: beforeSnap, afterDir: snapshot() }).status !== 'unchanged') break;
      } else if (workspaceFiles) {
        const outputDir = path.join(env.NAGI_CODEBUDDY_WORKSPACE, 'output');
        if (fs.existsSync(outputDir) && fs.readdirSync(outputDir).length > 0) {
          break;
        }
      }
      // Only replay after the existing write guards, and never retry a depleted slot in this invocation.
      if (retryAccount) {
        excludeSlots.push(account.id);
        if (excludeSlots.length >= accounts.length) break;
      } else {
        i++;
      }
    }
  } finally {
    fileLockHandle.release();
    activeRun?.cleanup();
  }

  const touchedFiles = beforeSnap && outputWatchDir
    ? envelopeMod.diffDirectorySnapshots(beforeSnap, snapshot())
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
