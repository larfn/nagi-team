import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_PROFILES_PATH,
  DEFAULT_TEAM_MD_PATH,
  DEFAULT_USAGE_LEDGER_PATH,
  TIMEOUT_PRESETS,
  applyProfileById,
  computeEfficiencyStats,
  createDefaultConfig,
  deleteCustomProfile,
  evaluateAllTasks,
  evaluateQuotaPolicy,
  isModelActive,
  listAllProfiles,
  loadConfig,
  loadCustomProfiles,
  loadUsageLedger,
  mutateConfigLocked,
  normalizeMasterChannel,
  normalizeRoiThreshold,
  renderTeamMarkdown,
  saveConfig,
  saveCustomProfile,
  setCodeBuddyCalibration,
  validateAndNormalizeImportedConfig,
} from '../scripts/lib/config-store.mjs';
import {
  DEFAULT_HEALTH_PATH,
  DEFAULT_RUNTIME_DIR,
  listActiveFileLocks,
  loadHealth,
  saveHealth,
  updateHealthLocked,
} from '../scripts/lib/resilience.mjs';
import {
  killActiveRun,
  listActiveRuns,
  loadDispatchTraces,
  pruneRuntimeArtifacts,
} from '../scripts/lib/run-tracker.mjs';
import { collectAllQuotas, describeCodexQuota } from '../scripts/lib/quota-probe.mjs';
import { getCheckinStatus, markSlotCheckedIn, runCheckinAll } from '../scripts/lib/cb-checkin.mjs';
import { captureAccount, listAccounts, removeAccount, renameAccount, setActiveAccount } from '../scripts/lib/cb-account-pool.mjs';
import { readLiveCodexQuota, resolveCodexWindows, startCodexSessionWatcher } from '../scripts/lib/codex-usage.mjs';
import { redactText, restoreText } from '../scripts/lib/redactor.mjs';
import { applyScannedModelsToConfig, scanUpstreamFreeModels } from '../scripts/lib/ofm-scanner.mjs';
import { syncCodexModelsIntoConfig } from '../scripts/lib/codex-sync.mjs';
import {
  clearStickyAvoidance,
  listActiveStickyAvoidance,
  matchTaskRouteHint,
} from '../scripts/lib/route-learning.mjs';
import {
  adoptArenaResult,
  deleteArenaRun,
  getArenaRun,
  listArenaRuns,
  runArenaRace,
} from '../scripts/lib/arena-runner.mjs';
import { finalizeDrainIfIdle, runUnifiedDispatch } from '../scripts/nagi-dispatch.mjs';
import { runDagDispatch } from '../scripts/lib/dag-runner.mjs';
import {
  getHudStatus,
  getHudSnapshotPath,
  toggleHud,
  writeHudSnapshot,
} from '../scripts/lib/hud-manager.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DEFAULT_UI_HTML = path.join(__dirname, 'ui', 'dist', 'app.html');
const APP_URI = 'ui://nagi-team/control-panel.html';
const PANEL_SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
const ALLOW_LEGACY_APP_TOOLS = process.env.NAGI_ENABLE_LEGACY_TOOLS === '1';

function verifyPanelToken(candidate) {
  if (typeof candidate !== 'string' || !candidate) {
    throw new Error('403 未授权：缺少有效的控制面板会话令牌（panelToken）');
  }
  const expectedBuf = Buffer.from(PANEL_SESSION_TOKEN, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length || !crypto.timingSafeEqual(expectedBuf, candidateBuf)) {
    throw new Error('403 未授权：控制面板会话令牌无效');
  }
}

function readUiHtml({ httpFallback = false } = {}) {
  const htmlPath = process.env.NAGI_UI_HTML || DEFAULT_UI_HTML;
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const metaTags = [
    `<meta name="nagi-panel-token" content="${PANEL_SESSION_TOKEN}" />`,
    ...(httpFallback ? ['<meta name="nagi-panel-http-mode" content="1" />'] : []),
  ].join('\n  ');
  return rawHtml.includes('</head>') ? rawHtml.replace('</head>', `  ${metaTags}\n</head>`) : `${metaTags}\n${rawHtml}`;
}

async function buildDashboardState({ activeProbe = false, syncCodex = true, promoteFlagship = false, cbSlotId } = {}) {
  if (SUBAGENT_LOCKED) syncCodex = false;
  let config = loadConfig(DEFAULT_CONFIG_PATH);
  let codexSyncInfo = null;
  if (syncCodex && !config._configCorrupt) {
    const peek = syncCodexModelsIntoConfig(config, { promoteFlagship });
    codexSyncInfo = {
      changed: peek.changed,
      added: peek.added,
      updated: peek.updated,
      promotedTasks: peek.promotedTasks,
      cacheFetchedAt: peek.cacheFetchedAt,
      totalVisible: peek.totalVisible,
    };
    if (peek.changed) {
      try {
        config = mutateConfigLocked(
          (latest) => {
            const merged = syncCodexModelsIntoConfig(latest, { promoteFlagship });
            return merged.changed ? merged.config : false;
          },
          { configPath: DEFAULT_CONFIG_PATH, teamMdPath: DEFAULT_TEAM_MD_PATH, syncMarkdown: true },
        );
      } catch {
        // Non-fatal: never overwrite corrupt or contended config during passive dashboard read
      }
    }
  }
  const quotas = await collectAllQuotas({
    config,
    healthPath: DEFAULT_HEALTH_PATH,
    ledgerPath: DEFAULT_USAGE_LEDGER_PATH,
    cbSlotId,
    activeProbe,
  });
  try {
    quotas.codebuddy.checkin = getCheckinStatus();
  } catch {
    quotas.codebuddy.checkin = { error: '签到记录或账号池读取失败', slots: [] };
  }
  config = loadConfig(DEFAULT_CONFIG_PATH);
  const health = loadHealth(DEFAULT_HEALTH_PATH);
  const ledger = loadUsageLedger(DEFAULT_USAGE_LEDGER_PATH);
  const activeRuns = listActiveRuns(DEFAULT_RUNTIME_DIR);
  if (config.draining && activeRuns.length === 0 && finalizeDrainIfIdle()) {
    config = loadConfig(DEFAULT_CONFIG_PATH);
  }
  const activeModels = config.models.filter((m) => isModelActive(config, m.id).active).length;
  const hud = getHudStatus(DEFAULT_RUNTIME_DIR);
  const activeLocks = listActiveFileLocks(DEFAULT_RUNTIME_DIR);
  const stickyAvoidance = listActiveStickyAvoidance({
    filePath: path.join(DEFAULT_RUNTIME_DIR, 'session-avoidance.json'),
  });
  const arenas = listArenaRuns(DEFAULT_RUNTIME_DIR, 10);
  const recentTraces = loadDispatchTraces(DEFAULT_RUNTIME_DIR, 30);
  const traces = recentTraces.slice(0, 10);
  const profiles = listAllProfiles(DEFAULT_PROFILES_PATH).map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    builtin: Boolean(p.builtin),
    savedAt: p.savedAt || null,
    enabled: Boolean(p.config?.enabled),
    budgetMode: p.config?.budgetMode || 'all',
    codexEnabled: Boolean(p.config?.channels?.codex?.enabled),
    taskCount: (p.config?.tasks || []).length,
  }));
  const quotaState = evaluateQuotaPolicy(config, { ledger, quotas });
  const efficiency = computeEfficiencyStats(config, ledger, recentTraces);
  const dryRun = evaluateAllTasks(config, {
    health,
    quotaState,
    overrides: quotas.ofm.gatewayOnline === false ? { ofmGatewayOnline: false } : {},
  });
  const payload = {
    config,
    health,
    ledger,
    quotas,
    quotaState,
    efficiency,
    dryRun,
    activeRuns,
    activeLocks,
    stickyAvoidance,
    arenas,
    traces,
    profiles,
    hud,
    codexSyncInfo,
    timeoutPresets: TIMEOUT_PRESETS,
    summary: {
      enabled: config.enabled,
      autoDelegate: config.autoDelegate !== false,
      draining: Boolean(config.draining),
      budgetMode: config.budgetMode,
      activeModels,
      totalModels: config.models.length,
      taskCount: config.tasks.length,
      allBlockedTasks: dryRun.summary.allBlocked,
      fallbackTasks: dryRun.summary.fallbackActive,
      activeRunCount: activeRuns.length,
      softCapActive: quotaState.downgradeActive,
    },
    teamMdPreview: renderTeamMarkdown(config),
    paths: {
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      healthPath: DEFAULT_HEALTH_PATH,
    },
  };

  // Push compact live telemetry snapshot for the desktop floating HUD
  writeHudSnapshot(
    {
      enabled: config.enabled,
      draining: Boolean(config.draining),
      budgetMode: config.budgetMode,
      activeRunCount: activeRuns.length,
      activeRuns: activeRuns.map((r) => ({
        runId: r.runId,
        model: r.model || r.route,
        taskLabel: r.taskLabel,
        phase: r.phase,
        elapsedSec: r.elapsedSec,
      })),
      codex5hRem: quotas.codex?.primaryWindow?.remainingPercent ?? null,
      codexWeekRem: quotas.codex?.secondaryWindow?.remainingPercent ?? null,
      codexLiveUpdatedAt: quotas.codex?.lastSnapshotAt ?? null,
      cbTodayCalls: quotas.codebuddy?.todayCalls ?? 0,
      cbCredits: quotas.codebuddy?.estimatedCredits ?? 0,
      ofmReady: quotas.ofm?.readyCount ?? 0,
      ofmTotal: quotas.ofm?.confirmedTotal || 0,
      todaySavedAgTokens: efficiency.netSavedAgTokens ?? efficiency.todaySavedAgTokens ?? 0,
      todayGrossSavedAgTokens: efficiency.todaySavedAgTokens || 0,
      todaySavedAgTurns: efficiency.todaySavedAgTurns || 0,
      todayWastedTokens: efficiency.todayWastedTokens,
      todayWastedCredits: efficiency.todayWastedCredits,
      todayWastedQuotaPct: efficiency.todayWastedQuotaPct || 0,
      todayAgLossTokens: efficiency.todayAgLossTokens || 0,
      todayWastedByChannel: efficiency.todayWastedByChannel || null,
      todayWastedCalls: efficiency.todayWastedCalls,
      effectiveYieldPct: efficiency.effectiveYieldPct,
      weeklyFreeCalls: efficiency.weeklyFreeCalls || 0,
      estimatedCreditsSaved: efficiency.estimatedCreditsSaved || 0,
      latestRunSavings: efficiency.latestRunSavings || null,
    },
    DEFAULT_RUNTIME_DIR,
  );

  return payload;
}

function summarizeForModel(state) {
  const s = state.summary;
  const q = state.quotas;
  const statusText = s.enabled ? '已启用' : '已关闭（单兵模式）';
  const codex5h = q.codex.primaryWindow.remainingPercent != null
    ? `剩余 ${q.codex.primaryWindow.remainingPercent}%（已用 ${q.codex.primaryWindow.usedPercent}%）`
    : '未知';
  const ofmGw = q.ofm.statusLabel;
  return `Nagi Team 控制面板已就绪：多 Agent 协作${statusText}（模式：${s.budgetMode}，可用子模型 ${s.activeModels}/${s.totalModels}，任务路由 ${s.taskCount} 项；Codex 5h：${codex5h}；OFM：${ofmGw}）。`;
}

function spawnProbe(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    let timedOut = false;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4096); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== 'win32' || !child.pid) {
        child.kill('SIGKILL');
        return;
      }
      const taskkill = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore', windowsHide: true, timeout: 5000,
      });
      killer.once('error', () => child.kill('SIGKILL'));
      killer.once('close', (code) => { if (code !== 0) child.kill('SIGKILL'); });
    }, timeoutMs);
    child.once('error', (err) => { stderr = err.message; });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ status: timedOut ? 124 : code ?? 1, stderr: timedOut ? '探测超时' : stderr });
    });
  });
}

async function runQuickModelProbe(routeId) {
  if (loadConfig(DEFAULT_CONFIG_PATH).draining) {
    return { ok: false, exitCode: 4, route: routeId, detail: '优雅停机中，暂不接受模型探测' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-ui-probe-'));
  const taskPath = path.join(tmpDir, 'task.md');
  const outDir = path.join(tmpDir, 'out');
  fs.writeFileSync(taskPath, 'Reply with exactly: PROBE_OK', 'utf8');
  try {
    if (routeId.startsWith('codebuddy/')) {
      const model = routeId.slice('codebuddy/'.length);
      const script = path.join(PLUGIN_ROOT, 'scripts', 'codebuddy-text.cjs');
      const res = await spawnProbe(
        [script, '--task', taskPath, '--model', model, '--idle-seconds', '25', '--timeout-seconds', '45', '--out-dir', outDir, '--ignore-config'],
        50_000,
      );
      let status = {};
      try { status = JSON.parse(fs.readFileSync(path.join(outDir, 'status.json'), 'utf8')); } catch {}
      return { ok: res.status === 0, exitCode: res.status, route: routeId, detail: status.errorCategory || status.state || res.stderr?.trim() };
    }
    if (routeId.startsWith('our-free-model/') || routeId.startsWith('minimax/')) {
      const script = path.join(PLUGIN_ROOT, 'scripts', 'ofm-dispatch.mjs');
      const res = await spawnProbe(
        [script, '--task', taskPath, '--model', routeId, '--first-seconds', '20', '--extended-seconds', '20', '--attempt-seconds', '40', '--out-dir', outDir, '--ignore-config', '--ignore-cooldown'],
        45_000,
      );
      let status = {};
      try { status = JSON.parse(fs.readFileSync(path.join(outDir, 'status.json'), 'utf8')); } catch {}
      return {
        ok: res.status === 0,
        exitCode: res.status,
        route: routeId,
        channel: status.channel,
        durationMs: status.durationMs,
        detail: status.errorCategory || status.state || res.stderr?.trim(),
      };
    }
    return { ok: false, exitCode: 1, route: routeId, detail: 'Codex 额度珍贵，默认不从面板自动发探针（请按实际任务调度验证）' };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function saveDashboardConfig(config, { expectedRevision = null, allowCorruptOverwrite = false } = {}) {
  const current = loadConfig(DEFAULT_CONFIG_PATH);
  const activeRuns = listActiveRuns(DEFAULT_RUNTIME_DIR);
  if (config.enabled === false && activeRuns.length > 0) {
    return { activeCount: activeRuns.length, runs: activeRuns };
  }
  saveConfig(
    { ...config, draining: current.draining === true },
    { expectedRevision, allowCorruptOverwrite },
  );
  return null;
}

function patchDashboardConfig(patch) {
  const activeRuns = listActiveRuns(DEFAULT_RUNTIME_DIR);
  if (patch?.op === 'set-master-enabled' && patch.enabled === false && activeRuns.length > 0) {
    return { shutdownBlocked: { activeCount: activeRuns.length, runs: activeRuns } };
  }
  mutateConfigLocked(
    (cfg) => {
      switch (patch?.op) {
        case 'set-free-api-enabled': {
          const provider = cfg.freeApiProviders.find(p => p.id === patch.providerId);
          if (!provider || typeof patch.enabled !== 'boolean') throw new Error('无效的第三方 API 渠道或开关');
          provider.enabled = patch.enabled;
          return cfg;
        }
        case 'set-model-enabled': {
          if (typeof patch.enabled !== 'boolean') throw new Error('set-model-enabled 的 enabled 必须是布尔值');
          const target = (cfg.models || []).find((m) => m.id === patch.modelId);
          if (!target) throw new Error(`未找到子模型：${patch.modelId}`);
          target.enabled = patch.enabled;
          return cfg;
        }
        case 'set-channel-enabled': {
          if (typeof patch.enabled !== 'boolean') throw new Error('set-channel-enabled 的 enabled 必须是布尔值');
          const ch = cfg.channels?.[patch.channelId];
          if (!ch) throw new Error(`未找到渠道：${patch.channelId}`);
          ch.enabled = patch.enabled;
          return cfg;
        }
        case 'set-master-enabled': {
          if (typeof patch.enabled !== 'boolean') throw new Error('set-master-enabled 的 enabled 必须是布尔值');
          cfg.enabled = patch.enabled;
          return cfg;
        }
        case 'set-auto-delegate': {
          if (typeof patch.autoDelegate !== 'boolean') throw new Error('set-auto-delegate 的 autoDelegate 必须是布尔值');
          cfg.autoDelegate = patch.autoDelegate;
          return cfg;
        }
        case 'set-budget-mode': {
          const valid = new Set(['all', 'free-only', 'low-cost']);
          if (!valid.has(patch.budgetMode)) throw new Error(`无效预算模式：${patch.budgetMode}`);
          cfg.budgetMode = patch.budgetMode;
          return cfg;
        }
        case 'set-master-channel': {
          const next = normalizeMasterChannel(patch.masterChannel);
          if (String(patch.masterChannel || '').trim().toLowerCase() !== next) {
            throw new Error(`无效主控渠道：${patch.masterChannel}`);
          }
          cfg.masterChannel = next;
          return cfg;
        }
        case 'set-roi-threshold': {
          const next = normalizeRoiThreshold(patch.roiThreshold);
          if (String(patch.roiThreshold || '').trim().toLowerCase() !== next) {
            throw new Error(`无效 ROI 门控策略：${patch.roiThreshold}`);
          }
          cfg.roiThreshold = next;
          return cfg;
        }
        case 'set-self-block': {
          if (typeof patch.selfBlock !== 'boolean') throw new Error('set-self-block 的 selfBlock 必须是布尔值');
          cfg.selfBlock = patch.selfBlock;
          return cfg;
        }
        default:
          throw new Error(`不支持的配置补丁操作：${patch?.op}`);
      }
    },
    { configPath: DEFAULT_CONFIG_PATH, teamMdPath: DEFAULT_TEAM_MD_PATH, syncMarkdown: true },
  );
  return { shutdownBlocked: null };
}

async function blockedShutdownResponse(shutdownBlocked) {
  const state = await buildDashboardState({ syncCodex: false });
  return {
    content: [{ type: 'text', text: `Blocked shutdown: ${shutdownBlocked.activeCount} active run(s) still running` }],
    structuredContent: { ...state, shutdownBlocked },
  };
}

function isWithin(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validateResultDir(outDir) {
  const target = path.resolve(outDir);
  const roots = [DEFAULT_RUNTIME_DIR, os.tmpdir()].map((root) => path.resolve(root));
  if (!roots.some((root) => isWithin(target, root))) throw new Error('派单输出目录超出允许范围');
  if (!fs.existsSync(target)) return null;
  const realTarget = fs.realpathSync(target);
  if (!roots.some((root) => fs.existsSync(root) && isWithin(realTarget, fs.realpathSync(root)))) {
    throw new Error('派单输出目录超出允许范围');
  }
  return fs.statSync(realTarget).isDirectory() ? realTarget : null;
}

function readCollabFile(dir, name) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink > 1 || !isWithin(fs.realpathSync(file), dir)) throw new Error('无效的协作文件');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(stat.size, 2 * 1024 * 1024));
    const count = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, count);
  } finally {
    fs.closeSync(fd);
  }
}

function findResultDir(runId) {
  if (!/^[\w.-]+$/.test(runId) || /^\.+$/.test(runId)) throw new Error('无效的 runId');
  const runsRoot = path.join(DEFAULT_RUNTIME_DIR, 'runs');
  const exact = validateResultDir(path.join(runsRoot, runId));
  if (exact) return exact;
  const active = listActiveRuns(DEFAULT_RUNTIME_DIR).find((run) => run.runId === runId);
  if (active?.outDir) return validateResultDir(active.outDir);
  for (const trace of loadDispatchTraces(DEFAULT_RUNTIME_DIR, 30)) {
    if (trace.runId !== runId) continue;
    const answerPath = trace.ticket?.outputs?.answerPath;
    const outDir = trace.outDir || (answerPath && path.dirname(answerPath));
    if (outDir) {
      const target = validateResultDir(outDir);
      if (target) return target;
    }
  }
  if (!fs.existsSync(runsRoot)) return null;
  const entries = fs.readdirSync(runsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const matches = entries.filter((entry) => entry.name.includes(runId));
  if (matches.length === 1) return validateResultDir(path.join(runsRoot, matches[0].name));
  // P2-03: Also locate DAG child node dirs (`runs/<batchId>/nodes/<nodeId>`) when runId is `<batchId>-<nodeId>`
  for (const entry of entries) {
    if (entry.name.startsWith('dag-') && runId.startsWith(`${entry.name}-`)) {
      const nodeId = runId.slice(entry.name.length + 1);
      const nodeDir = validateResultDir(path.join(runsRoot, entry.name, 'nodes', nodeId));
      if (nodeDir) return nodeDir;
    }
  }
  return null;
}

function readResultFile(dir, name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) return null;
  const realFile = fs.realpathSync(file);
  if (!isWithin(realFile, dir)) throw new Error('派单结果文件超出输出目录');
  return fs.statSync(realFile).isFile() ? fs.readFileSync(realFile, 'utf8').trim() : null;
}

const server = new Server(
  { name: 'nagi-team-control-panel', version: '2.6.3' },
  { capabilities: { resources: {}, tools: {} } },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Nagi Team Control Panel',
      description: '多 Agent 协作总开关、子 Agent 启停、任务表优先级与额度监控面板',
      mimeType: 'text/html;profile=mcp-app',
      _meta: {
        ui: { prefersBorder: false },
        'openai/widgetPrefersBorder': false,
        'openai/widgetDescription': 'Nagi Team 多 Agent 协作总开关、子 Agent 启停、任务表优先级与额度监控面板',
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${request.params.uri}`);
  }
  // Dynamically read from disk on every open for instant UI hot-reload!
  const html = readUiHtml();
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: {
          ui: { prefersBorder: false },
          'openai/widgetPrefersBorder': false,
          'openai/widgetDescription': 'Nagi Team 多 Agent 协作总开关、子 Agent 启停、任务表优先级与额度监控面板',
        },
      },
    ],
  };
});

const IS_SUBAGENT_PROCESS = process.env.NAGI_IS_SUBAGENT === '1';
const SUBAGENT_LOCKED = IS_SUBAGENT_PROCESS;
const SUBAGENT_HIDDEN_TOOLS = new Set(['nagi_dispatch', 'nagi_dispatch_batch']);
const SUBAGENT_BLOCKED_INTERNAL_TOOLS = new Set([
  'open_nagi_team_panel',
  'nagi_toggle_hud',
  'nagi_dispatch',
  'nagi_dispatch_batch',
  'nagi_refresh_quotas',
  'nagi_probe_model',
  'nagi_scan_ofm_models',
  'nagi_run_arena',
  'nagi_adopt_arena_result',
  'nagi_delete_arena',
  'nagi_resume_run',
  'nagi_kill_run',
  'nagi_kill_all_runs',
  'nagi_safe_shutdown',
  'nagi_save_config',
  'nagi_patch_config',
  'nagi_apply_profile',
  'nagi_save_profile',
  'nagi_delete_profile',
  'nagi_import_config',
  'nagi_reset_defaults',
  'nagi_sync_codex_models',
  'nagi_apply_scanned_models',
  'nagi_calibrate_cb_quota',
  'nagi_capture_cb_account',
  'nagi_switch_cb_account',
  'nagi_remove_cb_account',
  'nagi_rename_cb_account',
  'nagi_cb_checkin_all',
  'nagi_cb_checkin_mark',
  'nagi_reset_health',
  'nagi_clear_sticky_avoidance',
]);

const ALL_SERVER_TOOLS = [
    // === 1. 主控可见工具（6 个精简入口） ===
    {
      name: 'open_nagi_team_panel',
      title: 'Nagi Team',
      description: '打开 Nagi Team 多 Agent 控制面板：一键启停协作、开关子 Agent、拖拽配置任务表与调用优先级、查看各子 Agent 额度与冷却状态。',
      inputSchema: {
        type: 'object',
        properties: {
          tab: {
            type: 'string',
            enum: ['quotas', 'agents', 'tasks', 'arena', 'health'],
            description: '可选默认打开的标签页',
          },
          openBrowser: {
            type: 'boolean',
            description: '可选：强制通过本机 HTTP 独立小窗打开面板（适用于不支持内嵌 Webview 的终端宿主）',
          },
        },
      },
      _meta: {
        ui: { resourceUri: APP_URI },
        'ui/resourceUri': APP_URI,
        'openai/outputTemplate': APP_URI,
        'openai/widgetAccessible': true,
        'openai/resultCanProduceWidget': true,
        'openai/toolInvocation/invoking': '正在打开 Nagi Team 控制面板…',
        'openai/toolInvocation/invoked': 'Nagi Team 控制面板已就绪',
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Nagi Team' },
            { type: 'global', title: 'Nagi Team' },
          ],
        },
      },
    },
    {
      name: 'nagi_dispatch',
      title: 'Unified Cross-Channel Subagent Dispatch',
      description:
        '统一跨渠道派单工具（免反复终端确认、自动校验总开关/ROI成本门控、支持 @file:路径#L1-L50 紧凑引用、两阶段软超时复核、失败自动跨渠道接力下一模型，并返回固定 Nagi Ticket v1 与提纯正文）。',
      inputSchema: {
        type: 'object',
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', description: '紧凑任务说明，可内联 @file:路径#L10-L80 引用本地代码片段' },
          goal: { type: 'string', description: '一句话目标（可选）' },
          taskType: { type: 'string', description: '任务分类 ID（可选，留空自动按 Route Hints 匹配）' },
          model: { type: 'string', description: '显式指定首选路线 ID（可选）' },
          mode: { type: 'string', enum: ['ro', 'rw'], description: 'ro=只读分析，rw=允许按 scope 修改文件' },
          scope: { type: 'array', items: { type: 'string' }, description: '可写模式允许修改的文件路径清单' },
          refs: { type: 'array', items: { type: 'string' }, description: '附加文件切片引用，如 ["src/app.js#L1-L80"]' },
          format: { type: 'string', description: '期望输出格式（可选）' },
          label: { type: 'string', description: '任务短标题（显示在面板与悬浮窗）' },
          cwd: { type: 'string', description: '工作目录（可选）' },
          resumeFromRunId: { type: 'string', description: '从历史中断任务的 runId 一键断点续跑（自动提取 Codex threadId 或上次阶段输出）' },
          force: { type: 'boolean', description: '跳过 ROI 成本门控强制下派' },
          isHardProblem: { type: 'boolean', description: '疑难问题/第二意见直通' },
          isParallelBatch: { type: 'boolean', description: '并行批处理直通' },
        },
      },
    },
    {
      name: 'nagi_dispatch_batch',
      title: 'DAG Dependency Batch Dispatch',
      description:
        '单次提交带拓扑依赖（dependsOn）的多阶段子任务 DAG（如 T1∥T2 并发调研，完成后自动将上游 Nagi Ticket v1 与受控摘要注入 T3 派给旗舰模型）。内置环检测、并发限制、rw 写冲突串行、Drain 感知与上游失败短路策略。',
      inputSchema: {
        type: 'object',
        required: ['tasks'],
        properties: {
          label: { type: 'string', description: '整条 DAG 流水线短标题（可选）' },
          maxNodes: { type: 'number', description: '单批最大节点数（默认 16，范围 1-16）' },
          maxConcurrency: { type: 'number', description: '最大同时并发数（默认 3，范围 1-5）' },
          maxUpstreamChars: { type: 'number', description: '单个上游节点注入正文字符上限（默认 3000）' },
          failFast: { type: 'boolean', description: '任意节点失败后是否跳过所有未启动节点（默认 false）' },
          dryRun: { type: 'boolean', description: '只读预演模式：不拉起子进程不扣费，直接返回拓扑分层、实际命中路线与写冲突提示' },
          cwd: { type: 'string', description: '默认工作目录（可选）' },
          tasks: {
            type: 'array',
            description: 'DAG 任务节点列表（默认最多 16 个，可由 maxNodes 收紧）',
            items: {
              type: 'object',
              required: ['id', 'prompt'],
              properties: {
                id: { type: 'string', description: '唯一节点 ID，如 T1 / T2 / T3' },
                prompt: { type: 'string', description: '任务内容，可用 {{deps.T1}} / {{deps.T1.answer}} 精准引用上游，不写则自动前置注入' },
                dependsOn: { type: 'array', items: { type: 'string' }, description: '上游依赖节点 ID 数组' },
                onDepFail: { type: 'string', enum: ['skip', 'continue', 'fail'], description: '上游未成功时策略（默认 skip）' },
                goal: { type: 'string' },
                taskType: { type: 'string' },
                model: { type: 'string' },
                mode: { type: 'string', enum: ['ro', 'rw'] },
                scope: { type: 'array', items: { type: 'string' } },
                refs: { type: 'array', items: { type: 'string' } },
                format: { type: 'string' },
                label: { type: 'string' },
                cwd: { type: 'string' },
                force: { type: 'boolean' },
                isHardProblem: { type: 'boolean' },
              },
            },
          },
        },
      },
    },
    {
      name: 'nagi_run_status',
      title: 'Inspect Live Subagent Runs & Quotas',
      description: '零终端开销读取当前运行中子任务列表、三渠道额度摘要、本次/今日省下 Antigravity 等效用量与最近派单流水线。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '返回最近流水线条数（默认 5）' },
        },
      },
    },
    {
      name: 'nagi_read_result',
      title: 'Read Clean Subagent Answer & Ticket',
      description: '免终端读取某次派单或 DAG 批次/子节点提纯后的 answer.md 正文与固定 Nagi Ticket v1 工单（自动剔除冗长思维链与系统记忆）。',
      inputSchema: {
        type: 'object',
        properties: {
          outDir: { type: 'string', description: '派单输出目录路径' },
          runId: { type: 'string', description: '或提供 trace 中的 runId / batchId' },
          maxChars: { type: 'number', description: '最多返回字符数（默认 16000）' },
        },
      },
    },
    {
      name: 'nagi_toggle_hud',
      title: 'Toggle Desktop Floating HUD',
      description: '开启或关闭 Windows 原生置顶悬浮窗 / 小轮盘（实时展示在跑任务数、额度、省下 AG 等效用量与总开关）。',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: 'true=开启，false=关闭，留空则切换状态' },
        },
      },
      _meta: { 'openai/widgetAccessible': true },
    },

    // === 2. 面板私有收敛网关工具（4 个，仅 UI iframe 可见） ===
    {
      name: 'nagi_config_manage',
      title: 'Nagi Config & Profile Gateway',
      description: '面板配置与预设统一网关：读取/刷新状态、整包或原子单字段保存、预设切换/保存/删除、导入导出、脱敏与路由试跑。',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: [
              'get_state',
              'refresh_quotas',
              'calibrate_cb_quota',
              'save_config',
              'patch_config',
              'reset_defaults',
              'apply_profile',
              'save_profile',
              'delete_profile',
              'export_config',
              'import_config',
              'test_redaction',
              'test_route_hint',
            ],
          },
          payload: { type: 'object', description: '对应 action 的参数负载' },
          panelToken: { type: 'string', description: '由控制面板 UI 资源动态注入的会话授权令牌' },
        },
      },
      _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
    },
    {
      name: 'nagi_registry_ops',
      title: 'Nagi Model Registry & Health Gateway',
      description: '面板模型目录、探活与熔断维护网关，支持 CodeBuddy 账号管理与签到校准、Codex 本地目录同步、OFM 上游扫描入库、单模型探活、冷却重置与避坑清理。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          op: {
            type: 'string',
            enum: [
              'sync_codex_models',
              'capture_cb_account',
              'switch_cb_account',
              'remove_cb_account',
              'rename_cb_account',
              'cb_checkin_status',
              'cb_checkin_all',
              'cb_checkin_mark',
              'scan_ofm_models',
              'apply_scanned_models',
              'probe_model',
              'reset_health',
              'clear_sticky_avoidance',
            ],
          },
          payload: { type: 'object', description: '对应 op 的参数负载' },
          panelToken: { type: 'string', description: '由控制面板 UI 资源动态注入的会话授权令牌' },
        },
      },
      _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
    },
    {
      name: 'nagi_runtime_ops',
      title: 'Nagi Runtime Process & Drain Gateway',
      description: '面板运行态进程与安全停机网关：轻轮询活跃任务、单任务终止、全部终止与 Drain 优雅停机控制。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          op: {
            type: 'string',
            enum: ['get_dag_collab', 'poll_runs', 'kill_run', 'kill_all_runs', 'safe_shutdown', 'resume_run'],
          },
          payload: { type: 'object', description: '对应 op 的参数负载' },
          panelToken: { type: 'string', description: '由控制面板 UI 资源动态注入的会话授权令牌' },
        },
      },
      _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
    },
    {
      name: 'nagi_arena_ops',
      title: 'Nagi Dual-Route Arena Gateway',
      description: '面板双路擂台对比网关：发起并发对比、读取详情、采纳方案与删除历史记录。',
      inputSchema: {
        type: 'object',
        required: ['op'],
        properties: {
          op: {
            type: 'string',
            enum: ['run', 'get', 'adopt', 'delete'],
          },
          payload: { type: 'object', description: '对应 op 的参数负载' },
          panelToken: { type: 'string', description: '由控制面板 UI 资源动态注入的会话授权令牌' },
        },
      },
      _meta: { ui: { visibility: ['app'] }, 'openai/visibility': 'private', 'openai/widgetAccessible': true },
    },
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: SUBAGENT_LOCKED
    ? ALL_SERVER_TOOLS.filter((t) => !SUBAGENT_HIDDEN_TOOLS.has(t.name))
    : ALL_SERVER_TOOLS,
}));

const GATEWAY_TO_INTERNAL = {
  nagi_config_manage: {
    get_state: 'nagi_get_state',
    refresh_quotas: 'nagi_refresh_quotas',
    calibrate_cb_quota: 'nagi_calibrate_cb_quota',
    save_config: 'nagi_save_config',
    patch_config: 'nagi_patch_config',
    reset_defaults: 'nagi_reset_defaults',
    apply_profile: 'nagi_apply_profile',
    save_profile: 'nagi_save_profile',
    delete_profile: 'nagi_delete_profile',
    export_config: 'nagi_export_config',
    import_config: 'nagi_import_config',
    test_redaction: 'nagi_test_redaction',
    test_route_hint: 'nagi_test_route_hint',
  },
  nagi_registry_ops: {
    sync_codex_models: 'nagi_sync_codex_models',
    capture_cb_account: 'nagi_capture_cb_account',
    switch_cb_account: 'nagi_switch_cb_account',
    remove_cb_account: 'nagi_remove_cb_account',
    rename_cb_account: 'nagi_rename_cb_account',
    cb_checkin_status: 'nagi_cb_checkin_status',
    cb_checkin_all: 'nagi_cb_checkin_all',
    cb_checkin_mark: 'nagi_cb_checkin_mark',
    scan_ofm_models: 'nagi_scan_ofm_models',
    apply_scanned_models: 'nagi_apply_scanned_models',
    probe_model: 'nagi_probe_model',
    reset_health: 'nagi_reset_health',
    clear_sticky_avoidance: 'nagi_clear_sticky_avoidance',
  },
  nagi_runtime_ops: {
    get_dag_collab: 'nagi_get_dag_collab',
    poll_runs: 'nagi_poll_runs',
    kill_run: 'nagi_kill_run',
    kill_all_runs: 'nagi_kill_all_runs',
    safe_shutdown: 'nagi_safe_shutdown',
    resume_run: 'nagi_resume_run',
  },
  nagi_arena_ops: {
    run: 'nagi_run_arena',
    get: 'nagi_get_arena',
    adopt: 'nagi_adopt_arena_result',
    delete: 'nagi_delete_arena',
  },
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeBatchTaskNode(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('DAG 节点必须是普通对象');
  }
  // P0-01: Strict allowlist rebuild — never pass through allowPolicyOverride / allowSensitiveRefs
  const out = {
    id: raw.id,
    prompt: raw.prompt,
  };
  if (raw.dependsOn !== undefined) out.dependsOn = raw.dependsOn;
  if (raw.onDepFail !== undefined) out.onDepFail = raw.onDepFail;
  if (typeof raw.goal === 'string') out.goal = raw.goal;
  if (typeof raw.taskType === 'string') out.taskType = raw.taskType;
  if (typeof raw.model === 'string') out.model = raw.model;
  if (raw.mode === 'ro' || raw.mode === 'rw') out.mode = raw.mode;
  if (raw.scope !== undefined) out.scope = raw.scope;
  if (raw.refs !== undefined) out.refs = raw.refs;
  if (typeof raw.format === 'string') out.format = raw.format;
  if (typeof raw.label === 'string') out.label = raw.label;
  if (typeof raw.cwd === 'string') out.cwd = raw.cwd;
  if (raw.force === true) out.force = true;
  if (raw.isHardProblem === true) out.isHardProblem = true;
  return out;
}

const PUBLIC_MODEL_TOOLS = new Set([
  'open_nagi_team_panel',
  'nagi_dispatch',
  'nagi_dispatch_batch',
  'nagi_run_status',
  'nagi_read_result',
  'nagi_toggle_hud',
]);

const LEGACY_INTERNAL_TOOLS = new Set(
  Object.values(GATEWAY_TO_INTERNAL).flatMap((map) => Object.values(map)),
);

function unwrapGatewayRequest(rawName, rawArgs = {}) {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
    throw new Error(`工具 ${rawName} 参数必须是普通对象`);
  }
  const safeArgs = rawArgs || {};
  const table = GATEWAY_TO_INTERNAL[rawName];
  if (table) {
    // P2-04: Enforce independent panel session-token authorization on all 4 app-only gateways
    verifyPanelToken(safeArgs.panelToken);
    const keyField = rawName === 'nagi_config_manage' ? 'action' : 'op';
    const key = typeof safeArgs[keyField] === 'string' ? safeArgs[keyField].trim() : '';
    const internalName = table[key];
    if (!internalName) {
      throw new Error(`工具 ${rawName} 不支持的操作：${key || '(空)'}`);
    }
    // P1-11: Reject non-plain-object payload (e.g. Array / primitive) strictly; disallow silent flat fallback
    if (safeArgs.payload !== undefined && !isPlainObject(safeArgs.payload)) {
      throw new Error(`工具 ${rawName}.${key} 的 payload 必须是普通对象`);
    }
    const extraKeys = Object.keys(safeArgs).filter((k) => k !== keyField && k !== 'payload' && k !== 'panelToken');
    if (extraKeys.length > 0 && safeArgs.payload === undefined) {
      throw new Error(`工具 ${rawName}.${key} 请将参数放入 payload 对象中（非法顶层字段: ${extraKeys.join(', ')}）`);
    }
    return { name: internalName, args: safeArgs.payload || {}, viaGateway: true };
  }

  if (PUBLIC_MODEL_TOOLS.has(rawName)) {
    return { name: rawName, args: safeArgs, viaGateway: false };
  }

  if (LEGACY_INTERNAL_TOOLS.has(rawName)) {
    // P2-04: Legacy direct internal tool names are disabled by default and require explicit opt-in + panelToken
    if (!ALLOW_LEGACY_APP_TOOLS) {
      throw new Error(`403 已停用旧版私有工具入口：${rawName}（请通过受控面板网关调用）`);
    }
    verifyPanelToken(safeArgs.panelToken);
    const cleaned = Object.fromEntries(Object.entries(safeArgs).filter(([k]) => k !== 'panelToken'));
    return { name: rawName, args: cleaned, viaGateway: false };
  }

  throw new Error(`Unknown tool: ${rawName}`);
}

const HTTP_RPC_ALLOWED_TOOLS = new Set([
  'nagi_config_manage',
  'nagi_registry_ops',
  'nagi_runtime_ops',
  'nagi_arena_ops',
  'nagi_toggle_hud',
]);
const NON_WEBVIEW_CLIENT_RE = /^(claude|codex|opencode|cursor|windsurf|cline|aider|goose)/i;
const MAX_HTTP_RPC_BODY_BYTES = 256 * 1024;
const LAUNCH_CODE_TTL_MS = 60_000;
const pendingLaunchCodes = new Map();
const VALID_PANEL_TABS = new Set(['quotas', 'agents', 'tasks', 'arena', 'health']);
const CODEX_CLIENT_RE = /^codex(?:$|[-_\s/]|-mcp|-cli|-desktop)/i;
let localPanelServer = null;
let localPanelPort = null;
let localPanelServerPromise = null;

function issuePanelLaunchCode() {
  const now = Date.now();
  for (const [k, exp] of pendingLaunchCodes.entries()) {
    if (exp <= now) pendingLaunchCodes.delete(k);
  }
  const code = crypto.randomBytes(18).toString('hex');
  pendingLaunchCodes.set(code, now + LAUNCH_CODE_TTL_MS);
  return code;
}

function consumePanelLaunchCode(code) {
  if (typeof code !== 'string' || !code) return false;
  const now = Date.now();
  for (const [k, exp] of pendingLaunchCodes.entries()) {
    if (exp <= now) pendingLaunchCodes.delete(k);
  }
  const exp = pendingLaunchCodes.get(code);
  if (!exp || exp <= now) return false;
  pendingLaunchCodes.delete(code);
  return true;
}

function hasInlineUiCapability(caps) {
  if (!caps || typeof caps !== 'object') return false;
  const mcpUi = caps?.extensions?.['io.modelcontextprotocol/ui'];
  if (mcpUi && typeof mcpUi === 'object') {
    if (Array.isArray(mcpUi.mimeTypes)) {
      return mcpUi.mimeTypes.includes('text/html;profile=mcp-app');
    }
    // Legacy/minimal clients that declare `extensions["io.modelcontextprotocol/ui"]: {}`
    return true;
  }
  const expMcpUi = caps?.experimental?.['io.modelcontextprotocol/ui'];
  if (expMcpUi && typeof expMcpUi === 'object') {
    if (Array.isArray(expMcpUi.mimeTypes)) {
      return expMcpUi.mimeTypes.includes('text/html;profile=mcp-app');
    }
    return true;
  }
  return Boolean(
    caps?.extensions?.['openai/apps'] ||
      caps?.experimental?.ui ||
      caps?.experimental?.openaiApps ||
      caps?.experimental?.mcpApps,
  );
}

function isCodexClient() {
  try {
    const info = server.getClientVersion?.() || {};
    return CODEX_CLIENT_RE.test(String(info.name || '').trim());
  } catch {
    return false;
  }
}

function getPanelHostFallbackMode() {
  if (process.env.NAGI_PANEL_HTTP_FALLBACK === '0') {
    return { useHttpFallback: false, reason: 'disabled-by-env' };
  }
  if (process.env.NAGI_PANEL_HTTP_FALLBACK === '1') {
    return { useHttpFallback: true, reason: 'forced-by-env' };
  }
  try {
    const caps = server.getClientCapabilities?.() || {};
    if (hasInlineUiCapability(caps)) {
      return { useHttpFallback: false, reason: 'inline-ui-capable' };
    }
    const info = server.getClientVersion?.() || {};
    const name = String(info.name || '').trim();
    if (NON_WEBVIEW_CLIENT_RE.test(name) || CODEX_CLIENT_RE.test(name)) {
      return { useHttpFallback: true, reason: 'missing-ui-capability' };
    }
    return { useHttpFallback: false, reason: 'default-webview' };
  } catch {
    return { useHttpFallback: false, reason: 'default-webview' };
  }
}

function isNonWebviewHost() {
  return getPanelHostFallbackMode().useHttpFallback;
}

function readHttpJsonBody(req, maxBytes = MAX_HTTP_RPC_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('请求体超过 256 KiB 限制'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('无效的 JSON 请求体'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function ensureLocalPanelServer() {
  if (localPanelServer && localPanelPort) {
    return { port: localPanelPort, baseUrl: `http://127.0.0.1:${localPanelPort}` };
  }
  if (localPanelServerPromise) {
    return localPanelServerPromise;
  }
  localPanelServerPromise = (async () => {
    const srv = http.createServer(async (req, res) => {
      const sendJson = (code, data) => {
        res.writeHead(code, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end(JSON.stringify(data));
      };
      try {
        const baseOrigin = `http://127.0.0.1:${localPanelPort}`;
        const url = new URL(req.url || '/', baseOrigin);
        if (req.method === 'GET' && url.pathname === '/') {
          const launchCode = url.searchParams.get('launch') || '';
          const authorized = consumePanelLaunchCode(launchCode);
          if (!authorized) {
            res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
            res.end('403 未授权：无效或已过期的面板启动凭证');
            return;
          }
          const html = readUiHtml({ httpFallback: true });
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'x-frame-options': 'DENY',
          });
          res.end(html);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/rpc') {
          const origin = req.headers.origin;
          if (origin && origin !== baseOrigin) {
            sendJson(403, { isError: true, error: '403 跨源请求已拒绝' });
            return;
          }
          const body = await readHttpJsonBody(req);
          const toolName = typeof body?.name === 'string' ? body.name.trim() : '';
          if (!HTTP_RPC_ALLOWED_TOOLS.has(toolName)) {
            sendJson(403, { isError: true, error: `403 本地 HTTP 面板仅允许调用受控网关工具：${toolName || '(空)'}` });
            return;
          }
          const rawArgs = isPlainObject(body?.arguments) ? { ...body.arguments } : {};
          const headerToken = typeof req.headers['x-nagi-panel-token'] === 'string' ? req.headers['x-nagi-panel-token'] : '';
          const token = typeof rawArgs.panelToken === 'string' && rawArgs.panelToken ? rawArgs.panelToken : headerToken;
          verifyPanelToken(token);
          if (toolName !== 'nagi_toggle_hud') rawArgs.panelToken = token;
          const result = await executeToolRequest(toolName, rawArgs);
          sendJson(200, result);
          return;
        }
        sendJson(404, { isError: true, error: 'Not Found' });
      } catch (err) {
        const code = Number(err?.statusCode) || (/^403\b/.test(String(err?.message || '')) ? 403 : 500);
        sendJson(code, { isError: true, error: err?.message || String(err), content: [{ type: 'text', text: err?.message || String(err) }] });
      }
    });
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        localPanelPort = typeof addr === 'object' && addr ? addr.port : null;
        localPanelServer = srv;
        if (typeof srv.unref === 'function') srv.unref();
        resolve();
      });
    });
    return { port: localPanelPort, baseUrl: `http://127.0.0.1:${localPanelPort}` };
  })().catch((err) => {
    localPanelServerPromise = null;
    throw err;
  });
  return localPanelServerPromise;
}

function launchStandalonePanelWindow(url) {
  if (process.env.NAGI_NO_AUTO_BROWSER === '1') {
    return { launched: false, method: 'suppressed' };
  }
  if (process.platform === 'win32') {
    const edgeCandidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    const edgePath = edgeCandidates.find((p) => fs.existsSync(p));
    const spawnFallbackBrowser = () => {
      try {
        const fb = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '', url], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        fb.on('error', () => {});
        fb.unref();
      } catch {}
    };
    try {
      if (edgePath) {
        const child = spawn(edgePath, [`--app=${url}`, '--window-size=1120,760'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.on('error', () => spawnFallbackBrowser());
        child.unref();
        return { launched: true, method: 'msedge-app' };
      }
      spawnFallbackBrowser();
      return { launched: true, method: 'default-browser' };
    } catch (err) {
      return { launched: false, method: 'failed', error: err.message };
    }
  }
  return { launched: false, method: 'unsupported-os' };
}

server.setRequestHandler(CallToolRequestSchema, async (request) =>
  executeToolRequest(request.params.name, request.params.arguments),
);

async function executeToolRequest(rawName, rawArgs) {
  const { name, args } = unwrapGatewayRequest(rawName, rawArgs);

  if (SUBAGENT_LOCKED && SUBAGENT_BLOCKED_INTERNAL_TOOLS.has(name)) {
    throw new Error(`403 防递归隔离已锁定：子代理进程（NAGI_IS_SUBAGENT=1）禁止调用 ${name}`);
  }

  if (name === 'open_nagi_team_panel') {
    const state = await buildDashboardState({ activeProbe: false });
    const safeTab = typeof args?.tab === 'string' && VALID_PANEL_TABS.has(args.tab) ? args.tab : null;
    if (safeTab) state.initialTab = safeTab;
    let extraNote = '';
    const fallback = getPanelHostFallbackMode();
    if (args?.openBrowser === true || fallback.useHttpFallback) {
      const { baseUrl } = await ensureLocalPanelServer();
      const launchCode = issuePanelLaunchCode();
      const tabParam = safeTab ? `&tab=${encodeURIComponent(safeTab)}` : '';
      const panelUrl = `${baseUrl}/?launch=${encodeURIComponent(launchCode)}${tabParam}`;
      const launch = launchStandalonePanelWindow(panelUrl);
      state.localPanel = { url: panelUrl, baseUrl, oneTimeLaunch: true, ...launch };
      extraNote = `\n本地独立面板地址（一次性启动链接，60 秒内有效）：${panelUrl}`;
      if (fallback.reason === 'missing-ui-capability' && isCodexClient()) {
        extraNote += '\n提示：当前 Codex 客户端未声明兼容的内嵌 MCP Apps 能力，已自动启用独立面板；部分 Codex 桌面端版本可在 ~/.codex/config.toml 的 [features] 下尝试启用 enable_mcp_apps = true 后重启。';
      }
    }
    return {
      content: [{ type: 'text', text: `${summarizeForModel(state)}${extraNote}` }],
      structuredContent: state,
      _meta: {
        ui: { resourceUri: APP_URI },
        'ui/resourceUri': APP_URI,
        'openai/outputTemplate': APP_URI,
      },
    };
  }

  if (name === 'nagi_get_state') {
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_refresh_quotas') {
    const state = await buildDashboardState({ activeProbe: true });
    return {
      content: [{ type: 'text', text: 'Refreshed' }],
      structuredContent: state,
    };
  }

  if (['nagi_cb_checkin_status', 'nagi_cb_checkin_all', 'nagi_cb_checkin_mark'].includes(name)) {
    let markResult;
    if (name === 'nagi_cb_checkin_all') {
      await runCheckinAll({ openBrowser: args.openBrowser === true });
    } else if (name === 'nagi_cb_checkin_mark') {
      const { slotId, pointsGained, officialRemaining } = args;
      if (officialRemaining !== undefined && (!Number.isFinite(officialRemaining) || officialRemaining < 0)) {
        throw new Error('officialRemaining 必须是非负有限数字');
      }
      markSlotCheckedIn(slotId, { pointsGained, expectedDate: args.expectedDate });
      markResult = { checkinOk: true, calibrationOk: null, calibrationError: null };
      if (officialRemaining !== undefined) {
        try {
          setCodeBuddyCalibration({ slotId, officialRemaining, source: 'checkin' }, DEFAULT_USAGE_LEDGER_PATH);
          markResult.calibrationOk = true;
        } catch {
          markResult.calibrationOk = false;
          markResult.calibrationError = '余额校准失败，请检查用量账本后单独校准';
        }
      }
    }
    const state = await buildDashboardState({ syncCodex: false });
    const status = state.quotas.codebuddy.checkin;
    const text = status.error || (status.allSigned ? '✓ 今日已签' : `今日已签 ${status.signedCount}/${status.totalSlots}，请核对未签账号`);
    const summary = markResult?.calibrationError ? text + '。' + markResult.calibrationError : text;
    return { content: [{ type: 'text', text: summary }], structuredContent: { ...state, ...markResult } };
  }

  if (name === 'nagi_capture_cb_account') {
    const slot = captureAccount(args.slotId, { label: args.label });
    const state = await buildDashboardState({ syncCodex: false });
    // Only expose display metadata, never the full fingerprint or profile paths.
    const lastCbAccountOp = {
      op: 'capture', slotId: slot.id, label: slot.label, deduplicated: slot.deduplicated,
      accountHint: slot.accountHint, totalAccounts: state.quotas.codebuddy.accounts.length, at: slot.capturedAt,
    };
    return {
      content: [{ type: 'text', text: JSON.stringify({ lastCbAccountOp }) }],
      structuredContent: { ...state, lastCbAccountOp },
    };
  }

  if (['nagi_switch_cb_account', 'nagi_remove_cb_account', 'nagi_rename_cb_account'].includes(name)) {
    let message;
    if (name === 'nagi_remove_cb_account') {
      removeAccount(args.slotId);
      message = '已删除 CodeBuddy 账号';
    } else if (name === 'nagi_rename_cb_account') {
      renameAccount(args.slotId, args.label);
      message = '已重命名 CodeBuddy 账号';
    } else {
      setActiveAccount(args.slotId);
      message = 'CodeBuddy 首选账号已切换';
    }
    return {
      content: [{ type: 'text', text: message }],
      structuredContent: await buildDashboardState({ syncCodex: false }),
    };
  }

  if (name === 'nagi_calibrate_cb_quota') {
    const accounts = listAccounts();
    const activeId = accounts.find((account) => account.active)?.id;
    const targetSlot = args.slotId ?? activeId ?? 'default';
    // P1-03: Validate target slot exists when managed accounts are active, and keep main dashboard aligned with activeSlot.
    if (accounts.length > 0 && !accounts.some((account) => account.id === targetSlot)) {
      throw new Error(`未找到已托管的 CodeBuddy 账号槽位：${targetSlot}`);
    }
    setCodeBuddyCalibration({ slotId: targetSlot, officialRemaining: args.officialRemaining, note: args.note }, DEFAULT_USAGE_LEDGER_PATH);
    const state = await buildDashboardState({ syncCodex: false, cbSlotId: accounts.length === 0 ? targetSlot : undefined });
    return {
      content: [{ type: 'text', text: 'CodeBuddy 余额已校准' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_save_config') {
    if (!args?.config || typeof args.config !== 'object') {
      throw new Error('缺少有效的 config 参数');
    }
    const expectedRevision = args.expectedRevision ?? args.config.revision ?? null;
    try {
      const blocked = saveDashboardConfig(args.config, { expectedRevision });
      if (blocked) return blockedShutdownResponse(blocked);
    } catch (err) {
      if (err?.code === 'NAGI_CONFIG_CONFLICT') {
        const latest = await buildDashboardState({ activeProbe: false, syncCodex: false });
        return {
          content: [{ type: 'text', text: err.message }],
          structuredContent: { ...latest, configConflict: { diskRevision: err.diskRevision } },
        };
      }
      throw err;
    }
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: 'Saved' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_patch_config') {
    const { shutdownBlocked } = patchDashboardConfig(args);
    if (shutdownBlocked) return blockedShutdownResponse(shutdownBlocked);
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: 'Patched' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_reset_health') {
    const hasRouteKey = Object.prototype.hasOwnProperty.call(args, 'route');
    if (hasRouteKey && (typeof args.route !== 'string' || !args.route.trim())) {
      throw new Error('reset_health 的 route 必须是非空字符串；如需清除全部冷却请传 { all: true }');
    }
    const route = hasRouteKey ? args.route.trim() : '';
    if (!route && args.all !== true) {
      throw new Error('reset_health 必须指定非空 route 或显式传 { all: true }');
    }
    updateHealthLocked(DEFAULT_HEALTH_PATH, (health) => {
      if (route) {
        delete health.routes[route];
      } else {
        health.routes = {};
      }
      return health;
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: route ? `Reset ${route}` : 'Reset all' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_reset_defaults') {
    const blocked = saveDashboardConfig(createDefaultConfig(), { allowCorruptOverwrite: true });
    if (blocked) return blockedShutdownResponse(blocked);
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: 'Reset to defaults' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_probe_model') {
    if (!args?.route) throw new Error('缺少 route 参数');
    const probe = await runQuickModelProbe(String(args.route));
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: probe.ok ? 'Probe OK' : `Probe failed: ${probe.detail}` }],
      structuredContent: { ...state, lastProbe: probe },
    };
  }

  if (name === 'nagi_kill_run') {
    if (!args?.runId) throw new Error('缺少 runId 参数');
    const killResult = killActiveRun(String(args.runId), DEFAULT_RUNTIME_DIR);
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: killResult.ok ? `Killed ${args.runId}` : killResult.reason }],
      structuredContent: { ...state, lastKillResult: killResult },
    };
  }

  if (name === 'nagi_poll_runs') {
    if (args.codexOnly === true) {
      const live = readLiveCodexQuota();
      if (!live || Date.parse(live.updatedAt) < Date.parse(args.since)) return { content: [] };
      if (live.updatedAt === args.since) {
        const { primaryWindow, secondaryWindow } = resolveCodexWindows(live);
        // A separate error-only rollout may already have exhausted this window.
        if (args.limitReached && !primaryWindow.resetExpired) return { content: [] };
        if (primaryWindow.remainingPercent === args.five && secondaryWindow.remainingPercent === args.week) {
          return { content: [] };
        }
      }
      const codex = describeCodexQuota(live, loadHealth());
      const quotaState = evaluateQuotaPolicy(loadConfig(), { ledger: loadUsageLedger(), quotas: { codex } });
      return { content: [], structuredContent: { codex, quotaState } };
    }
    const activeRuns = listActiveRuns(DEFAULT_RUNTIME_DIR);
    if (activeRuns.length === 0) finalizeDrainIfIdle();
    const { enabled, draining, revision } = loadConfig(DEFAULT_CONFIG_PATH);
    const hud = getHudStatus(DEFAULT_RUNTIME_DIR);
    const traces = loadDispatchTraces(DEFAULT_RUNTIME_DIR, 10);
    const health = loadHealth(DEFAULT_HEALTH_PATH);
    return {
      content: [{ type: 'text', text: 'Polled' }],
      structuredContent: { activeRuns, traces, health, hud, enabled, draining: Boolean(draining), revision },
    };
  }

  if (name === 'nagi_apply_profile') {
    if (!args?.profileId) throw new Error('缺少 profileId 参数');
    const { profile, blocked } = applyProfileById(String(args.profileId), {
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      profilesPath: DEFAULT_PROFILES_PATH,
      persist: true,
      beforePersist: (merged) => {
        const activeRuns = listActiveRuns(DEFAULT_RUNTIME_DIR);
        if (merged.enabled === false && activeRuns.length > 0) {
          return { activeCount: activeRuns.length, runs: activeRuns };
        }
        return null;
      },
    });
    if (blocked) return blockedShutdownResponse(blocked);
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: `Applied profile ${profile.name}` }],
      structuredContent: { ...state, lastProfileAction: `已切换到预设：${profile.name}（已保留手动禁用的单模型）` },
    };
  }

  if (name === 'nagi_save_profile') {
    if (!args?.name) throw new Error('缺少预设名称');
    const current = loadConfig(DEFAULT_CONFIG_PATH);
    const created = saveCustomProfile(
      { name: String(args.name), description: String(args.description || ''), config: current },
      DEFAULT_PROFILES_PATH,
    );
    mutateConfigLocked(
      (cfg) => {
        cfg.activeProfileId = created.id;
        return cfg;
      },
      { configPath: DEFAULT_CONFIG_PATH, teamMdPath: DEFAULT_TEAM_MD_PATH, syncMarkdown: true },
    );
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: `Saved profile ${created.name}` }],
      structuredContent: { ...state, lastProfileAction: `已保存场景快照：${created.name}` },
    };
  }

  if (name === 'nagi_delete_profile') {
    if (!args?.profileId) throw new Error('缺少 profileId 参数');
    deleteCustomProfile(String(args.profileId), DEFAULT_PROFILES_PATH);
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: 'Deleted profile' }],
      structuredContent: { ...state, lastProfileAction: '已删除自定义快照' },
    };
  }

  if (name === 'nagi_export_config') {
    const config = loadConfig(DEFAULT_CONFIG_PATH);
    const customProfiles = loadCustomProfiles(DEFAULT_PROFILES_PATH);
    const bundle = {
      version: 1,
      exportedAt: new Date().toISOString(),
      config,
      customProfiles,
    };
    return {
      content: [{ type: 'text', text: 'Exported' }],
      structuredContent: { exportedJson: `${JSON.stringify(bundle, null, 2)}\n` },
    };
  }

  if (name === 'nagi_import_config') {
    if (!args?.jsonText) throw new Error('请先粘贴要导入的 JSON 内容');
    const { config: importedCfg, customProfiles } = validateAndNormalizeImportedConfig(String(args.jsonText));
    const blocked = saveDashboardConfig(importedCfg);
    if (blocked) return blockedShutdownResponse(blocked);
    if (customProfiles && customProfiles.length > 0) {
      const existing = loadCustomProfiles(DEFAULT_PROFILES_PATH);
      const mergedMap = new Map(existing.map((p) => [p.id, p]));
      for (const p of customProfiles) mergedMap.set(p.id, p);
      fs.mkdirSync(path.dirname(DEFAULT_PROFILES_PATH), { recursive: true });
      fs.writeFileSync(
        DEFAULT_PROFILES_PATH,
        `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), profiles: [...mergedMap.values()].slice(0, 20) }, null, 2)}\n`,
        'utf8',
      );
    }
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: 'Imported config' }],
      structuredContent: { ...state, lastProfileAction: '已校验并导入配置（已同步 team.md）' },
    };
  }

  if (name === 'nagi_test_redaction') {
    const sample = String(args?.sampleText || '');
    const res = redactText(sample, { redactPii: Boolean(args?.redactPii) });
    const restored = restoreText(res.text, res.map);
    return {
      content: [{ type: 'text', text: `Redacted ${res.count} items` }],
      structuredContent: {
        redactedText: res.text,
        count: res.count,
        categories: res.categories,
        roundtripExact: restored === sample,
      },
    };
  }

  if (name === 'nagi_scan_ofm_models') {
    const probeLimit = Math.min(20, Math.max(1, Number(args?.probeLimit) || 10));
    const config = loadConfig(DEFAULT_CONFIG_PATH);
    const scanResult = await scanUpstreamFreeModels({
      config,
      healthPath: DEFAULT_HEALTH_PATH,
      probeLimit,
    });
    return {
      content: [{ type: 'text', text: `Scanned ${scanResult.totalDiscovered} upstream models (${scanResult.healthyNewCount} new healthy)` }],
      structuredContent: { scanResult },
    };
  }

  if (name === 'nagi_apply_scanned_models') {
    const models = Array.isArray(args?.models) ? args.models : [];
    const applied = applyScannedModelsToConfig(models, {
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      healthPath: DEFAULT_HEALTH_PATH,
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: `Added ${applied.added}, updated ${applied.updated}` }],
      structuredContent: { ...state, lastScanApply: applied },
    };
  }

  if (name === 'nagi_clear_sticky_avoidance') {
    const hasKey = Object.prototype.hasOwnProperty.call(args, 'key');
    const hasRoute = Object.prototype.hasOwnProperty.call(args, 'route');
    if (hasKey && (typeof args.key !== 'string' || !args.key.trim())) {
      throw new Error('clear_sticky_avoidance 的 key 必须是非空字符串；如需清空全部请传 { all: true }');
    }
    if (hasRoute && (typeof args.route !== 'string' || !args.route.trim())) {
      throw new Error('clear_sticky_avoidance 的 route 必须是非空字符串；如需清空全部请传 { all: true }');
    }
    if (!hasKey && !hasRoute && args.all !== true) {
      throw new Error('clear_sticky_avoidance 必须指定 key/route 或显式传 { all: true }');
    }
    const cleared = clearStickyAvoidance({
      key: hasKey ? args.key.trim() : undefined,
      route: hasRoute ? args.route.trim() : undefined,
      filePath: path.join(DEFAULT_RUNTIME_DIR, 'session-avoidance.json'),
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: `Cleared ${cleared.removed} sticky avoidance entries` }],
      structuredContent: { ...state, lastStickyClear: cleared },
    };
  }

  if (name === 'nagi_test_route_hint') {
    const config = loadConfig(DEFAULT_CONFIG_PATH);
    const health = loadHealth(DEFAULT_HEALTH_PATH);
    const match = matchTaskRouteHint(
      {
        prompt: String(args?.prompt || ''),
        files: Array.isArray(args?.files) ? args.files : [],
        attachments: Array.isArray(args?.attachments) ? args.attachments : [],
      },
      config,
    );
    let effectiveRoute = null;
    let effectiveLabel = null;
    if (match.matchedTask) {
      const ev = evaluateAllTasks(config, { health }).tasks.find((t) => t.taskId === match.matchedTask.id);
      effectiveRoute = ev?.effectiveRoute || null;
      effectiveLabel = config.models.find((m) => m.id === effectiveRoute)?.label || effectiveRoute;
    }
    return {
      content: [{ type: 'text', text: match.taskName ? `Matched: ${match.taskName}` : 'No rule matched' }],
      structuredContent: {
        taskId: match.taskId,
        taskName: match.taskName,
        score: match.score,
        reasons: match.reasons,
        extractedFiles: match.extractedFiles,
        candidates: match.candidates,
        effectiveRoute,
        effectiveLabel,
      },
    };
  }

  if (name === 'nagi_run_arena') {
    const arena = await runArenaRace({
      prompt: String(args?.prompt || ''),
      routeA: String(args?.routeA || ''),
      routeB: String(args?.routeB || ''),
      label: args?.label ? String(args.label) : '',
      timeoutSeconds: Number(args?.timeoutSeconds) || 120,
      runtimeDir: DEFAULT_RUNTIME_DIR,
      pluginRoot: PLUGIN_ROOT,
      configPath: DEFAULT_CONFIG_PATH,
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: `Arena ${arena.arenaId} completed (faster: ${arena.fasterSide || 'none'}, similarity: ${arena.diff.similarityPct}%)` }],
      structuredContent: { ...state, currentArena: arena },
    };
  }

  if (name === 'nagi_get_arena') {
    const arena = getArenaRun(String(args?.arenaId || ''), DEFAULT_RUNTIME_DIR);
    if (!arena) throw new Error('未找到该对比记录');
    return {
      content: [{ type: 'text', text: `Loaded arena ${arena.arenaId}` }],
      structuredContent: { currentArena: arena },
    };
  }

  if (name === 'nagi_adopt_arena_result') {
    const adopted = adoptArenaResult({
      arenaId: String(args?.arenaId || ''),
      side: String(args?.side || ''),
      runtimeDir: DEFAULT_RUNTIME_DIR,
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: `Adopted side ${adopted.adoptedSide} (${adopted.winner.label})` }],
      structuredContent: {
        ...state,
        currentArena: adopted.arena,
        lastAdopt: {
          arenaId: adopted.arena.arenaId,
          side: adopted.adoptedSide,
          label: adopted.winner.label,
          route: adopted.winner.route,
          handoffPath: adopted.handoffPath,
          handoffText: adopted.handoffText,
        },
      },
    };
  }

  if (name === 'nagi_delete_arena') {
    deleteArenaRun(String(args?.arenaId || ''), DEFAULT_RUNTIME_DIR);
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: 'Deleted arena' }],
      structuredContent: state,
    };
  }

  if (name === 'nagi_dispatch') {
    const res = await runUnifiedDispatch({
      prompt: String(args?.prompt || ''),
      goal: typeof args?.goal === 'string' ? args.goal : '',
      taskType: typeof args?.taskType === 'string' && args.taskType.trim() ? args.taskType.trim() : null,
      model: typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null,
      mode: args?.mode === 'rw' ? 'rw' : 'ro',
      scope: Array.isArray(args?.scope) ? args.scope.map(String) : [],
      refs: Array.isArray(args?.refs) ? args.refs.map(String) : [],
      format: typeof args?.format === 'string' ? args.format : '',
      label: typeof args?.label === 'string' && args.label.trim() ? args.label.trim() : null,
      cwd: typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd(),
      resumeFromRunId: typeof args?.resumeFromRunId === 'string' && args.resumeFromRunId.trim() ? args.resumeFromRunId.trim() : null,
      force: args?.force === true,
      isHardProblem: args?.isHardProblem === true,
      isParallelBatch: args?.isParallelBatch === true,
      allowPolicyOverride: false,
      allowSensitiveRefs: false,
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      healthPath: DEFAULT_HEALTH_PATH,
      ledgerPath: DEFAULT_USAGE_LEDGER_PATH,
      runtimeDir: DEFAULT_RUNTIME_DIR,
    });
    const bodyText = res.content ? `\n\n---\n${res.content.slice(0, 14000)}` : '';
    return {
      content: [{ type: 'text', text: `${res.ticketMarkdown}${bodyText}` }],
      structuredContent: res,
    };
  }

  if (name === 'nagi_dispatch_batch') {
    if (!Array.isArray(args?.tasks)) {
      throw new Error('nagi_dispatch_batch 的 tasks 必须是非空数组');
    }
    const cleanTasks = args.tasks.map(sanitizeBatchTaskNode);
    const res = await runDagDispatch(
      {
        label: typeof args?.label === 'string' ? args.label : '',
        maxNodes: args?.maxNodes,
        maxConcurrency: args?.maxConcurrency,
        maxUpstreamChars: args?.maxUpstreamChars,
        maxTotalUpstreamChars: args?.maxTotalUpstreamChars,
        failFast: args?.failFast === true,
        respectRoiGate: args?.respectRoiGate === true,
        cwd: typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd(),
        tasks: cleanTasks,
      },
      {
        configPath: DEFAULT_CONFIG_PATH,
        teamMdPath: DEFAULT_TEAM_MD_PATH,
        healthPath: DEFAULT_HEALTH_PATH,
        ledgerPath: DEFAULT_USAGE_LEDGER_PATH,
        runtimeDir: DEFAULT_RUNTIME_DIR,
        dryRun: args?.dryRun === true,
        allowInternalPrivileges: false,
      },
    );
    if (res.dryRun) {
      return {
        content: [{ type: 'text', text: res.ticketMarkdown }],
        structuredContent: res,
      };
    }
    const bodyText = res.content ? `\n\n---\n${res.content.slice(0, 14000)}` : '';
    // P1-12: Return compact structured summary only (full per-node bodies stay on disk for nagi_read_result)
    const compactStructured = {
      version: res.version,
      batchId: res.batchId,
      label: res.label,
      ok: res.ok,
      status: res.status,
      verdict: res.verdict,
      exitCode: res.exitCode,
      startedAt: res.startedAt,
      finishedAt: res.finishedAt,
      durationMs: res.durationMs,
      batchDir: res.batchDir,
      answerPath: res.answerPath,
      topoOrder: res.topoOrder,
      stats: res.stats,
      nodes: res.nodes,
      contentPreview: res.content ? res.content.slice(0, 4000) : '',
      contentTruncated: Boolean(res.content && res.content.length > 4000),
    };
    return {
      content: [{ type: 'text', text: `${res.ticketMarkdown}${bodyText}` }],
      structuredContent: compactStructured,
    };
  }

  if (name === 'nagi_run_status') {
    const limit = Math.min(20, Math.max(1, Number(args?.limit) || 5));
    const state = await buildDashboardState({ activeProbe: false });
    const lines = [
      `状态: ${state.config.enabled ? (state.config.draining ? '优雅停机中(Drain)' : state.config.autoDelegate !== false ? '已开启(默认自动协同)' : '已开启(按需派单)') : '已关闭'} | 预算: ${state.config.budgetMode} | 运行中: ${state.activeRuns.length} 项 | 悬浮窗: ${state.hud.running ? '已开' : '已关'}`,
      `额度: Codex 5h 剩 ${state.quotas.codex?.primaryWindow?.remainingPercent ?? '--'}% | CB 今日 ${state.quotas.codebuddy?.todayCalls ?? 0} 次 | OFM ${state.quotas.ofm?.readyCount ?? 0}/${state.quotas.ofm?.confirmedTotal || 0}`,
      `等效节省: 今日净省 AG ${state.efficiency.netSavedAgTokens ?? state.efficiency.todaySavedAgTokens ?? 0} tok (~${state.efficiency.todaySavedAgTurns || 0} 轮) | 近7日免费分流 ${state.efficiency.weeklyFreeCalls || 0} 次`,
    ];
    if (state.activeRuns.length > 0) {
      lines.push('运行中任务:');
      for (const r of state.activeRuns) {
        lines.push(`- [${r.runId}] ${r.model || r.route} (${r.elapsedSec}s) · ${r.phase} · ${r.taskLabel}`);
      }
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        summary: state.summary,
        activeRuns: state.activeRuns,
        hud: state.hud,
        efficiency: state.efficiency,
        traces: state.traces.slice(0, limit),
      },
    };
  }

  if (name === 'nagi_get_dag_collab') {
    if (String(args.batchId || '').includes('..')) throw new Error('无效的 runId');
    if (String(args.outDir || '').split(/[\\/]/).includes('..')) throw new Error('无效的批次目录');
    const batchDir = (args.batchId && findResultDir(String(args.batchId))) ||
      (args.outDir && validateResultDir(String(args.outDir)));
    if (!batchDir) throw new Error('未找到对应的 DAG 批次目录');
    const raw = readCollabFile(batchDir, 'batch-summary.json');
    let summary = null;
    try { summary = JSON.parse(raw); } catch { /* Missing or incomplete summary. */ }
    const events = [];
    for (const line of readCollabFile(batchDir, 'collab-events.jsonl').split(/\r?\n/, 4096)) {
      if (!line || line.length > 65536) continue;
      try {
        const event = JSON.parse(line);
        if (isPlainObject(event)) events.push(event);
      } catch { /* Ignore incomplete rows during dispatch. */ }
    }
    const content = [{ type: 'text', text: `已加载 ${events.length} 条协作事件` }];
    // The HTTP panel can only call gateways. Keep the ticket inside the same result tree.
    if (args.includeTicket === true) {
      let ticketDir = batchDir;
      if (args.nodeId !== undefined) {
        const id = String(args.nodeId);
        if (!/^[A-Za-z0-9][\w.-]{0,47}$/.test(id) || id.includes('..') || id.endsWith('.')) {
          throw new Error('无效的节点 ID');
        }
        ticketDir = validateResultDir(path.join(batchDir, 'nodes', id));
      }
      if (ticketDir && isWithin(ticketDir, batchDir)) {
        const ticket = readCollabFile(ticketDir, 'ticket.md');
        if (ticket) content.push({ type: 'text', text: ticket });
      }
    }
    return {
      content,
      structuredContent: { batchDir, summary, events },
    };
  }

  if (name === 'nagi_read_result') {
    const maxChars = Math.min(40000, Math.max(500, Number(args?.maxChars) || 16000));
    const suppliedDir = args?.outDir ? validateResultDir(String(args.outDir)) : null;
    const targetDir = (args?.runId ? findResultDir(String(args.runId)) : null) || suppliedDir;
    if (!targetDir) throw new Error('未找到对应的派单输出目录');
    const ticketText = readResultFile(targetDir, 'ticket.md') ?? '';
    const answerText = readResultFile(targetDir, 'answer.md') ?? readResultFile(targetDir, 'reply.txt')
      ?? readResultFile(targetDir, 'last-message.txt') ?? '';
    const trimmed = answerText.length > maxChars ? `${answerText.slice(0, maxChars)}\n... [truncated]` : answerText;
    return {
      content: [{ type: 'text', text: [ticketText, trimmed].filter(Boolean).join('\n\n---\n') || '无文本输出' }],
      structuredContent: { outDir: targetDir, ticketText, content: trimmed, totalChars: answerText.length },
    };
  }

  if (name === 'nagi_toggle_hud') {
    const hudRes = toggleHud({
      enabled: typeof args?.enabled === 'boolean' ? args.enabled : undefined,
      pluginRoot: PLUGIN_ROOT,
      runtimeDir: DEFAULT_RUNTIME_DIR,
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: hudRes.running ? `悬浮窗已开启 (PID ${hudRes.pid})` : '悬浮窗已关闭' }],
      structuredContent: { ...state, lastHudAction: hudRes },
    };
  }

  if (name === 'nagi_safe_shutdown') {
    const mode = String(args?.mode || 'drain');
    let results;
    if (mode !== 'cancel-drain' && mode !== 'drain' && mode !== 'force-kill') {
      throw new Error('无效的停机模式');
    }
    if (mode === 'force-kill') {
      results = listActiveRuns(DEFAULT_RUNTIME_DIR).map((run) => killActiveRun(run.runId, DEFAULT_RUNTIME_DIR));
    }
    mutateConfigLocked(
      (cfg) => {
        if (mode === 'cancel-drain') {
          cfg.draining = false;
          cfg.enabled = true;
        } else {
          cfg.draining = listActiveRuns(DEFAULT_RUNTIME_DIR).length > 0;
          cfg.enabled = cfg.draining;
        }
        return cfg;
      },
      { configPath: DEFAULT_CONFIG_PATH, teamMdPath: DEFAULT_TEAM_MD_PATH, syncMarkdown: true },
    );
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: `Safe shutdown mode=${mode} applied` }],
      structuredContent: results ? { ...state, lastKillAll: results } : state,
    };
  }

  if (name === 'nagi_kill_all_runs') {
    const runs = listActiveRuns(DEFAULT_RUNTIME_DIR);
    const results = runs.map((r) => killActiveRun(r.runId, DEFAULT_RUNTIME_DIR));
    finalizeDrainIfIdle({
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      runtimeDir: DEFAULT_RUNTIME_DIR,
    });
    const state = await buildDashboardState({ activeProbe: false });
    return {
      content: [{ type: 'text', text: `Killed ${results.filter((x) => x.ok).length} active run(s)` }],
      structuredContent: { ...state, lastKillAll: results },
    };
  }

  if (name === 'nagi_resume_run') {
    const runId = typeof args?.runId === 'string' ? args.runId.trim() : '';
    if (!runId) throw new Error('缺少 runId');
    const res = await runUnifiedDispatch({
      prompt: typeof args?.prompt === 'string' ? args.prompt : '',
      resumeFromRunId: runId,
      force: true,
      allowPolicyOverride: false,
      allowSensitiveRefs: false,
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      healthPath: DEFAULT_HEALTH_PATH,
      ledgerPath: DEFAULT_USAGE_LEDGER_PATH,
      runtimeDir: DEFAULT_RUNTIME_DIR,
    });
    const state = await buildDashboardState({ activeProbe: false, syncCodex: false });
    return {
      content: [{ type: 'text', text: res.ticketMarkdown }],
      structuredContent: {
        ...state,
        lastResumeResult: {
          ok: res.ok,
          verdict: res.verdict,
          runId: res.runId,
          resumedFromRunId: runId,
          ticketMarkdown: res.ticketMarkdown,
        },
      },
    };
  }

  if (name === 'nagi_sync_codex_models') {
    const state = await buildDashboardState({ promoteFlagship: args.promoteFlagship === true });
    const info = state.codexSyncInfo || { added: [], updated: [], totalVisible: 0 };
    return {
      content: [
        {
          type: 'text',
          text: `Codex 目录已同步（可见 ${info.totalVisible}，新增 ${info.added?.length || 0}，更新 ${info.updated?.length || 0}）`,
        },
      ],
      structuredContent: state,
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

const transport = new StdioServerTransport();
await server.connect(transport);

const codexWatcher = startCodexSessionWatcher({
  runtimeDir: DEFAULT_RUNTIME_DIR,
  onUpdate(snapshot) {
    let hud = {};
    try {
      hud = JSON.parse(fs.readFileSync(getHudSnapshotPath(), 'utf8'));
    } catch {}
    if (Date.parse(hud?.codexLiveUpdatedAt) > Date.parse(snapshot.updatedAt)) return;
    writeHudSnapshot({
      ...hud,
      codex5hRem: snapshot.primaryWindow.remainingPercent,
      codexWeekRem: snapshot.secondaryWindow.remainingPercent,
      codexLiveUpdatedAt: snapshot.updatedAt,
    });
  },
});
function cleanupServerResources() {
  codexWatcher.stop();
  if (localPanelServer) {
    try {
      localPanelServer.close();
    } catch {}
    localPanelServer = null;
    localPanelPort = null;
    localPanelServerPromise = null;
  }
}
server.onclose = cleanupServerResources;
process.once('exit', cleanupServerResources);

// Lightweight async startup housekeeping: reap dead locks & prune aged run directories without slowing cold start.
const pruneTimer = setTimeout(() => {
  try {
    pruneRuntimeArtifacts({ runtimeDir: DEFAULT_RUNTIME_DIR, maxRuns: 50, maxAgeDays: 7, maxLockAgeHours: 24 });
  } catch {
    // Non-fatal background maintenance.
  }
}, 1500);
if (typeof pruneTimer.unref === 'function') pruneTimer.unref();
