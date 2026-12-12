/**
 * grace-timeout.mjs
 * 两阶段软超时 + 活跃度复核（Graceful Timeout）
 * 纯 Node.js ESM，零外部依赖，Node 20+。
 *
 * 状态机：
 *   idle ──(softMs>0)──> watching ──(softMs 到期)──> grace ──(graceMs 到期)──> timed-out
 *                            ^                         │
 *                            └──── 续期 / touch ───────┘
 *   任意阶段 stop() -> stopped（幂等，且此后不再触发任何回调）
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const CPU_QUERY_TIMEOUT_MS = 2500;
const DEFAULTS = Object.freeze({
  graceMs: 25_000,
  pollMs: 3_000,
  maxExtensions: 1,
});

function toNumber(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 查询单个 PID 的累计 CPU 时间（毫秒）。
 * 仅 Windows 支持；进程不存在、超时、权限不足、解析失败一律返回 null，绝不抛异常。
 * @param {number|string} pid
 * @returns {Promise<number|null>}
 */
export async function getProcessCpuMs(pid) {
  if (process.platform !== 'win32') return null;

  // 严格校验成整数，避免任何命令注入
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return null;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${id} -ErrorAction SilentlyContinue).TotalProcessorTime.TotalMilliseconds`,
      ],
      { timeout: CPU_QUERY_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const ms = Number.parseFloat(String(stdout ?? '').replace(/^\uFEFF/, '').trim());
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/**
 * 查询进程树（目标 PID 及全部子孙进程）的实时活跃度：
 * - totalCpuMs: 整个进程树累计 CPU 时间（毫秒），解决子命令消耗 CPU 而父进程 CPU=0 的误杀问题；
 * - childCount: 当前活跃子孙进程数量；
 * - establishedSockets: 进程树持有的 Established 远端 TCP 连接数（用于识别远端深度思考保活）。
 * 任意异常/非 Windows 均静默返回 null，不影响主流程。
 * @param {number|string} pid
 * @returns {Promise<{totalCpuMs: number|null, childCount: number, establishedSockets: number}|null>}
 */
export async function getProcessTreeActivity(pid) {
  if (process.platform !== 'win32') return null;
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return null;

  const psScript = [
    `$root = ${id};`,
    '$searcher = [System.Management.ManagementObjectSearcher]::new("SELECT ProcessId, ParentProcessId FROM Win32_Process");',
    '$byParent = @{};',
    'foreach ($p in $searcher.Get()) { $pp = [int]$p["ParentProcessId"]; if (-not $byParent.ContainsKey($pp)) { $byParent[$pp] = New-Object System.Collections.Generic.List[int] }; $byParent[$pp].Add([int]$p["ProcessId"]) }',
    '$seen = New-Object System.Collections.Generic.HashSet[int];',
    '$q = New-Object System.Collections.Generic.Queue[int];',
    '[void]$seen.Add($root); $q.Enqueue($root);',
    'while ($q.Count -gt 0) { $cur = $q.Dequeue(); if ($byParent.ContainsKey($cur)) { foreach ($ch in $byParent[$cur]) { if ($seen.Add($ch)) { $q.Enqueue($ch) } } } }',
    '$cpu = 0.0; $alive = 0;',
    'foreach ($x in $seen) { try { $gp = [System.Diagnostics.Process]::GetProcessById($x); $alive++; $cpu += $gp.TotalProcessorTime.TotalMilliseconds } catch {} }',
    'if ($alive -eq 0) { Write-Output "DEAD"; exit 0 }',
    '$sock = 0; try { $net = netstat -ano -p TCP | Select-String "ESTABLISHED"; foreach ($line in $net) { $parts = ($line.Line.Trim() -split "\\s+"); if ($parts.Count -ge 5 -and $seen.Contains([int]$parts[-1])) { $sock++ } } } catch {}',
    'Write-Output ("{0}|{1}|{2}" -f [Math]::Round($cpu, 2), [Math]::Max(0, $alive - 1), $sock)',
  ].join(' ');

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 5000, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const line = String(stdout ?? '').replace(/^\uFEFF/, '').trim().split(/\r?\n/).pop() || '';
    if (!line || line === 'DEAD') return null;
    const [cpuStr, childStr, sockStr] = line.split('|');
    const totalCpuMs = Number.parseFloat(cpuStr);
    const childCount = Number.parseInt(childStr, 10);
    const establishedSockets = Number.parseInt(sockStr, 10);
    return {
      totalCpuMs: Number.isFinite(totalCpuMs) ? totalCpuMs : null,
      childCount: Number.isFinite(childCount) ? childCount : 0,
      establishedSockets: Number.isFinite(establishedSockets) ? establishedSockets : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 创建优雅超时控制器（创建即开始计时）。
 *
 * @param {object} options
 * @param {number} [options.softMs]           软超时毫秒数；<= 0 表示不启用（状态恒为 idle）
 * @param {number} [options.graceMs=25000]    宽限期总时长
 * @param {number} [options.pollMs=3000]      宽限期内活跃度轮询间隔
 * @param {number} [options.maxExtensions=1]  因检测到进展而自动续期的最大次数
 * @param {() => Promise<{active: boolean, reason?: string}>} [options.checkActivity]
 * @param {(info: {graceMs: number, extensionCount: number}) => void} [options.onEnterGrace]
 * @param {(info: {reason: string, extensionCount: number}) => void} [options.onExtend]
 * @param {(info: {reason: string, extensionCount: number}) => void} [options.onHardTimeout]
 * @returns {{
 *   touch: () => void,
 *   stop: () => void,
 *   getState: () => {phase: 'idle'|'watching'|'grace'|'timed-out'|'stopped', extensionsUsed: number}
 * }}
 */
export function createGracefulTimer(options = {}) {
  const opts = options ?? {};

  const softMs = toNumber(opts.softMs, 0);
  const graceMs = Math.max(0, toNumber(opts.graceMs, DEFAULTS.graceMs));
  const pollMs = Math.max(1, toNumber(opts.pollMs, DEFAULTS.pollMs));
  const maxExtensions = Math.max(0, Math.floor(toNumber(opts.maxExtensions, DEFAULTS.maxExtensions)));

  const enabled = softMs > 0;
  const checkActivity = typeof opts.checkActivity === 'function' ? opts.checkActivity : null;
  const onEnterGrace = typeof opts.onEnterGrace === 'function' ? opts.onEnterGrace : null;
  const onExtend = typeof opts.onExtend === 'function' ? opts.onExtend : null;
  const onHardTimeout = typeof opts.onHardTimeout === 'function' ? opts.onHardTimeout : null;

  /** @type {'idle'|'watching'|'grace'|'timed-out'|'stopped'} */
  let phase = enabled ? 'watching' : 'idle';
  let extensionsUsed = 0;

  // 软超时计时器与宽限计时器互斥：任何时刻最多只有一个在跑。
  let softTimer = null;
  let graceTimer = null;
  let pollTimer = null;
  // 递增序号用于作废在途的异步活跃度检查
  let pollSeq = 0;

  /** 清理全部定时器；软超时 / 宽限 / 轮询三者同时只可能有一个存在 */
  function clearTimers() {
    if (softTimer !== null) {
      clearTimeout(softTimer);
      softTimer = null;
    }
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    pollSeq += 1;
  }

  /** 调用外部回调：同步异常吞掉，异步拒绝挂空处理，避免未捕获拒绝 */
  function safeCall(fn, payload) {
    if (!fn) return;
    try {
      const ret = fn(payload);
      if (ret && typeof ret.then === 'function') ret.then(undefined, () => {});
    } catch {
      /* 回调异常不影响状态机 */
    }
  }

  function armSoft() {
    clearTimers();
    phase = 'watching';
    softTimer = setTimeout(onSoftTimeout, softMs);
  }

  function onSoftTimeout() {
    softTimer = null;
    if (phase !== 'watching') return;

    phase = 'grace';
    safeCall(onEnterGrace, { graceMs, extensionCount: extensionsUsed });
    // 回调里可能已经 stop()
    if (phase !== 'grace') return;

    graceTimer = setTimeout(onGraceExpired, graceMs);
    pollTimer = setInterval(runPoll, pollMs);
  }

  function onGraceExpired() {
    graceTimer = null;
    if (phase !== 'grace') return;

    clearTimers(); // 停掉轮询，并作废在途检查
    phase = 'timed-out';
    safeCall(onHardTimeout, { reason: 'grace-expired', extensionCount: extensionsUsed });
  }

  /** 宽限期内的一次活跃度复核 */
  async function runPoll() {
    if (phase !== 'grace') return;

    const seq = pollSeq;
    let result = null;
    try {
      result = checkActivity ? await checkActivity() : null;
    } catch {
      result = null; // 检查器异常一律视为「无活跃」
    }

    // 期间可能已续期 / 停止 / 超时，结果作废
    if (phase !== 'grace' || seq !== pollSeq) return;
    if (!result || result.active !== true) return;

    // 续期额度用尽：不再续期，让本次宽限期自然走完，到点照常 onHardTimeout
    if (extensionsUsed >= maxExtensions) return;

    const reason =
      typeof result.reason === 'string' && result.reason.length > 0
        ? result.reason
        : 'activity-detected';
    extend(reason);
  }

  /** 检测到真实进展：计数 +1，取消宽限期，重新进入 watching */
  function extend(reason) {
    extensionsUsed += 1;
    clearTimers();
    phase = 'watching';
    softTimer = setTimeout(onSoftTimeout, softMs);
    safeCall(onExtend, { reason, extensionCount: extensionsUsed });
  }

  /** 由调用方确认进展。宽限期内必须消耗一次续期额度。 */
  function touch() {
    if (phase === 'grace') {
      if (extensionsUsed >= maxExtensions) return;
      extend('stream-output');
    } else if (phase === 'watching') {
      armSoft();
    }
  }

  /** 幂等停止：清理所有定时器，之后不再触发任何回调 */
  function stop() {
    if (phase === 'stopped') return;
    clearTimers();
    phase = 'stopped';
  }

  function getState() {
    return { phase, extensionsUsed };
  }

  if (enabled) {
    softTimer = setTimeout(onSoftTimeout, softMs);
  }

  return { touch, stop, getState };
}
