import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { cockpitMasterLabel, esc, fmtNum, fmtSec, formatChannelWasteLine, renderHeaderCockpit } from './components/header-cockpit.js';
import {
  checkModelActive, cooldownTitle, evaluateRoutePipeline, fmtCooldownMmSs, renderRoutePipeline, routeCooldown,
} from './components/route-pipeline.js';
import {
  bindModelMatrix, closeModelPopover, positionModelPopover, renderModelMatrix, renderModelViewToggle,
} from './components/model-matrix.js';
import { splitNetworkRuns, renderAgentNetwork, drawAgentNetworkEdges, bindAgentNetworkEvents, attemptProgress } from './components/agent-network.js';
import { parseDagTicket, renderDagHistory, renderHeartbeat } from './components/dag-monitor.js';
import {
  connectHostBridge,
  detectHttpFallback,
  extractInitialOpenAiState,
  hasOpenAiBridge,
  isDashboardSnapshot,
  normalizeOpenAiToolResult,
} from './components/host-bridge.js';

const COMPACT_BREAKPOINT = 640;

const COPY = {
  todayLabel: '今日净省 AG 等效（估算）',
  masterOffHint: '多 Agent 协作已关闭，当前由 Antigravity 独立执行',
  codexExhaustedHint: 'Codex 5h 额度已用尽',
  ofmOfflineHint: '本机网关离线 · Kilo 直连可用',
  weakAcceptanceTip: '弱验收：大致浏览通过即交付',
};

const state = {
  data: null,
  tab: 'quotas',
  busy: false,
  saving: false,
  probingRoute: null,
  search: '',
  agentFilter: 'all',
  showMdPreview: false,
  addingTask: false,
  hintTesterOpen: false,
  newTaskName: '',
  newTaskDesc: '',
  newTaskPreset: 'coding',
  simMode: 'live',
  isNarrow: typeof window !== 'undefined' ? window.innerWidth < COMPACT_BREAKPOINT : false,
  densityOverride: null, // null | 'compact' | 'detailed'
  narrowMenuOpen: false,
  traceDrawerOpen: false,
  profileDrawerOpen: false,
  quotaPolicyExpanded: false,
  showAllTraces: false,
  expandedModelId: null,
  modelTable: false,
  matrixModel: null,
  latestDag: null,
  dagHistory: null,
  agentNetwork: { batchId: null, selectedId: null, runningOnly: false, locks: false, evidence: null },
  openTasks: null, // Set<string> initialized lazily per density mode
  openPolicySection: null,
  codexPolicyDraft: {},
  newProfileName: '',
  newProfileDesc: '',
  ioJsonText: '',
  redactSample:
    'OPENAI_API_KEY=sk-proj-demo1234567890abcdef1234\nAuthorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789',
  redactPreview: null,
  scanWizardOpen: false,
  scanningOfm: false,
  scanResult: null,
  scanSelectedIds: new Set(),
  killingRunId: null,
  resumingRunId: null,
  activeRunsExpanded: true,
  shutdownGuardOpen: false,
  togglingHud: false,
  hintTestPrompt: '',
  hintTestAttach: '',
  hintTestResult: null,
  editingHintTaskIdx: null,
  arenaRouteA: '',
  arenaRouteB: '',
  arenaPrompt: '',
  arenaTimeout: 120,
  arenaRunning: false,
  currentArena: null,
  arenaViewMode: 'split', // 'split' | 'diff'
  arenaNarrowTab: 'A', // 'A' | 'B' | 'diff'
  hostCaps: {},
  openChannels: null, // Set<string>
  drag: null,
};

const app = new App({ name: 'Nagi Team Control Panel', version: '2.6.3' }, {});
let toastTimer = null;
let lastCockpitSnapshot;
let syncCodexPolling;

function isCompactView() {
  if (state.densityOverride === 'compact') return true;
  if (state.densityOverride === 'detailed') return false;
  return state.isNarrow;
}

function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function getHealthScore(routeId) {
  const entry = state.data?.health?.routes?.[routeId];
  if (!entry) return null;
  const outcomes = Array.isArray(entry.recentOutcomes) ? entry.recentOutcomes : [];
  const sampleCount = outcomes.length;
  const successes = outcomes.filter((v) => v === 1).length;
  const successRatePct = sampleCount > 0 ? Math.round((successes / sampleCount) * 100) : null;
  const consecutiveFailures = entry.consecutiveFailures || 0;
  const needsRecheck = Boolean(entry.needsRecheck || consecutiveFailures >= 3);
  return { sampleCount, successRatePct, consecutiveFailures, needsRecheck };
}

function getCooldown(routeId) {
  return routeCooldown(state.data?.health?.routes?.[routeId]);
}

function getSimOverrides() {
  const gwOffline = state.data?.quotas?.ofm?.gatewayOnline === false;
  if (state.simMode === 'free-only') {
    return { label: '零费用模式', budgetMode: 'free-only', ofmGatewayOnline: gwOffline ? false : undefined };
  }
  if (state.simMode === 'low-cost') {
    return { label: '低倍率模式 (≤×0.35)', budgetMode: 'low-cost', ofmGatewayOnline: gwOffline ? false : undefined };
  }
  if (state.simMode === 'no-codex') {
    return { label: '关闭 Codex 渠道', disabledChannels: ['codex'], ofmGatewayOnline: gwOffline ? false : undefined };
  }
  if (state.simMode === 'ofm-offline') {
    return { label: 'OFM 本机网关离线', ofmGatewayOnline: false };
  }
  if (state.simMode === 'soft-cap') {
    return { label: '触达软上限（非核心降级）', forceSoftCap: true, ofmGatewayOnline: gwOffline ? false : undefined };
  }
  return { label: null, ofmGatewayOnline: gwOffline ? false : undefined };
}

function evaluateTaskClient(config, task, overrides = {}) {
  return evaluateRoutePipeline(config, task, overrides, state.data);
}

/* ==================== Server Tool Calls ==================== */

let mutationQueue = Promise.resolve();
let inFlightMutations = 0;
let appliedRevision = 0;

function enqueueMutation(fn) {
  inFlightMutations += 1;
  const run = mutationQueue.then(fn, fn);
  mutationQueue = run.finally(() => {
    inFlightMutations = Math.max(0, inFlightMutations - 1);
  });
  return run;
}

const VALID_TABS = new Set(['quotas', 'agents', 'tasks', 'arena', 'health']);
let initialTabApplied = false;
let userSelectedTab = false;

function applyInitialTabOnce(tab) {
  if (initialTabApplied || userSelectedTab) return;
  if (typeof tab === 'string' && VALID_TABS.has(tab)) {
    state.tab = tab;
    initialTabApplied = true;
  }
}

function applyServerState(nextData, { isMutation = false } = {}) {
  if (!isDashboardSnapshot(nextData)) return false;
  const incomingRev = Number(nextData?.config?.revision);
  const validRev = Number.isFinite(incomingRev) && incomingRev > 0;
  if (state.data?.config) {
    const isStaleRead = !isMutation && appliedRevision > 0 && (!validRev || incomingRev < appliedRevision);
    if (isStaleRead) return false;
    // P0-A:
    // 1. Non-mutation reads NEVER clobber in-flight or newer local edits.
    // 2. While additional mutations are still queued (inFlightMutations > 1), intermediate responses
    //    must NOT flash-overwrite the optimistic config of later queued toggles!
    const hasQueuedFollowups = isMutation ? inFlightMutations > 1 : inFlightMutations > 0;
    if (hasQueuedFollowups) {
      const preservedConfig = state.data.config;
      state.data = { ...nextData, config: preservedConfig };
      return true;
    }
  }
  if (validRev && incomingRev > appliedRevision) appliedRevision = incomingRev;
  state.data = nextData;
  return true;
}

const APP_GATEWAY_NAMES = new Set(['nagi_config_manage', 'nagi_registry_ops', 'nagi_runtime_ops', 'nagi_arena_ops']);
const PANEL_SESSION_TOKEN =
  (typeof document !== 'undefined' && document.querySelector('meta[name="nagi-panel-token"]')?.content) || '';
const IS_HTTP_FALLBACK = detectHttpFallback();
let activeBridgeMode = IS_HTTP_FALLBACK ? 'http' : 'mcp-app';

async function invokeServerTool(name, args = {}) {
  const finalArgs = APP_GATEWAY_NAMES.has(name) ? { ...args, panelToken: PANEL_SESSION_TOKEN } : args;
  if (activeBridgeMode === 'http' || IS_HTTP_FALLBACK) {
    const resp = await fetch('/api/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-nagi-panel-token': PANEL_SESSION_TOKEN,
      },
      body: JSON.stringify({ name, arguments: finalArgs }),
    });
    const data = await resp.json().catch(() => ({ isError: true, error: `HTTP ${resp.status}` }));
    if (!resp.ok || data?.isError) {
      throw new Error(data?.error || data?.content?.find((item) => item.type === 'text')?.text || `HTTP ${resp.status}`);
    }
    return data;
  }
  if (activeBridgeMode === 'openai' && hasOpenAiBridge()) {
    const raw = await window.openai.callTool(name, finalArgs);
    const normalized = normalizeOpenAiToolResult(raw);
    if (normalized?.isError) {
      throw new Error(normalized.content?.find((item) => item.type === 'text')?.text || '服务端操作失败');
    }
    return normalized;
  }
  if (activeBridgeMode === 'disconnected') {
    throw new Error('控制面板尚未连接到宿主桥接，请重新打开面板');
  }
  return app.callServerTool({ name, arguments: finalArgs });
}

async function callTool(name, args = {}, { isMutation = false } = {}) {
  const res = await invokeServerTool(name, args);
  if (res?.isError) throw new Error(res.content?.find((item) => item.type === 'text')?.text || '服务端操作失败');
  if (res?.structuredContent) applyServerState(res.structuredContent, { isMutation });
  if (res?.structuredContent?.shutdownBlocked) state.shutdownGuardOpen = true;
  return res;
}

async function patchConfig(patch, optimisticMutator, message = '已保存并同步 team.md') {
  if (typeof optimisticMutator === 'function' && state.data?.config) {
    optimisticMutator(state.data.config);
    render();
  }
  return enqueueMutation(async () => {
    state.saving = true;
    render();
    try {
      const res = await callTool('nagi_config_manage', { action: 'patch_config', payload: patch }, { isMutation: true });
      if (res?.structuredContent?.shutdownBlocked) return false;
      toast(message);
      return true;
    } catch (err) {
      await callTool('nagi_config_manage', { action: 'get_state' }, { isMutation: true }).catch(() => {});
      toast(`保存失败：${err.message || err}`);
      return false;
    } finally {
      state.saving = false;
      render();
    }
  });
}

async function persistConfig(nextConfig, message = '已保存并同步 team.md') {
  state.data.config = nextConfig;
  render();
  return enqueueMutation(async () => {
    state.saving = true;
    render();
    try {
      const expectedRevision = Number(nextConfig?.revision || appliedRevision || 0) || undefined;
      const res = await callTool(
        'nagi_config_manage',
        { action: 'save_config', payload: { config: nextConfig, expectedRevision } },
        { isMutation: true },
      );
      if (res?.structuredContent?.shutdownBlocked) return false;
      if (res?.structuredContent?.configConflict) {
        toast('检测到其他窗口刚修改过配置，已自动同步最新状态，请重试');
        return false;
      }
      toast(message);
      return true;
    } catch (err) {
      await callTool('nagi_config_manage', { action: 'get_state' }, { isMutation: true }).catch(() => {});
      toast(`保存失败：${err.message || err}`);
      return false;
    } finally {
      state.saving = false;
      render();
    }
  });
}

async function refreshQuotas() {
  state.busy = true;
  render();
  try {
    await callTool('nagi_config_manage', { action: 'refresh_quotas' });
    toast('已刷新额度与网关状态');
  } catch (err) {
    toast(`刷新失败：${err.message || err}`);
  } finally {
    state.busy = false;
    render();
  }
}

function toggleCheckinPanel(open) {
  const panel = document.getElementById('cbCheckinPanel');
  if (!panel) return;
  panel.hidden = !(open ?? panel.hidden);
  document.getElementById('btnCbCheckin').setAttribute('aria-expanded', String(!panel.hidden));
}

async function updateCbAccount(op, payload) {
  if (state.saving || inFlightMutations) return;
  if (op === 'capture_cb_account') {
    const accounts = state.data.quotas.codebuddy.accounts || [];
    let index = 1;
    while (accounts.some(a => a.label === `账号${index}`)) index++;
    payload = { slotId: `cb_${crypto.getRandomValues(new Uint32Array(2)).join('_')}`, label: `账号${index}` };
  }
  return enqueueMutation(async () => {
    state.saving = true;
    let message;
    try {
      const res = await callTool('nagi_registry_ops', { op, payload }, { isMutation: true });
      const captured = res.structuredContent?.lastCbAccountOp;
      message = captured ? `${captured.deduplicated ? '已刷新快照' : '已捕获'} · ${captured.label}`
        : res.content?.[0]?.text || '账号已更新';
    } catch (err) {
      toast(`账号操作失败：${err.message || err}`);
      return;
    } finally {
      state.saving = false;
    }
    render();
    if (op.startsWith('cb_checkin_')) toggleCheckinPanel(true);
    toast(message);
  });
}

async function resetHealth(route = '') {
  try {
    await callTool('nagi_registry_ops', { op: 'reset_health', payload: route ? { route } : { all: true } });
    render();
    toast(route ? `已解封 ${route}` : '已清除全部冷却');
  } catch (err) {
    toast(`清除失败：${err.message || err}`);
  }
}

async function probeModel(route) {
  state.probingRoute = route;
  render();
  let message;
  try {
    const res = await callTool('nagi_registry_ops', { op: 'probe_model', payload: { route } });
    const p = res?.structuredContent?.lastProbe;
    message = p?.ok ? `连通正常${p.durationMs == null ? '' : ` (${p.durationMs}ms)`}` : `探测未通过：${p?.detail || '未知'}`;
  } catch (err) {
    message = `探测异常：${err.message || err}`;
  } finally {
    state.probingRoute = null;
    render();
    toast(message);
  }
}

async function runOfmScan() {
  state.scanWizardOpen = true;
  state.scanningOfm = true;
  render();
  try {
    const res = await invokeServerTool('nagi_registry_ops', { op: 'scan_ofm_models', payload: { probeLimit: 10 } });
    const sr = res?.structuredContent?.scanResult || null;
    state.scanResult = sr;
    state.scanSelectedIds = new Set(
      (sr?.candidates || []).filter((c) => c.isNew && c.probeOk).map((c) => c.id),
    );
    toast(sr ? `发现 ${sr.newCount} 个新免费模型，${sr.healthyNewCount} 个连通` : '扫描完成');
  } catch (err) {
    toast(`扫描失败：${err.message || err}`);
  } finally {
    state.scanningOfm = false;
    render();
  }
}

async function applySelectedScanModels() {
  const candidates = state.scanResult?.candidates || [];
  const selected = candidates.filter((c) => state.scanSelectedIds.has(c.id));
  if (selected.length === 0) {
    toast('请先勾选至少一个模型');
    return;
  }
  try {
    const res = await callTool('nagi_registry_ops', { op: 'apply_scanned_models', payload: { models: selected } });
    const info = res?.structuredContent?.lastScanApply;
    toast(`已入库：新增 ${info?.added ?? selected.length}，更新 ${info?.updated ?? 0}`);
    state.scanWizardOpen = false;
    state.scanResult = null;
    state.scanSelectedIds = new Set();
    render();
  } catch (err) {
    toast(`写入失败：${err.message || err}`);
  }
}

async function applyProfile(profileId) {
  if (!profileId) return;
  state.saving = true;
  render();
  try {
    const res = await callTool('nagi_config_manage', { action: 'apply_profile', payload: { profileId } });
    if (!res?.structuredContent?.shutdownBlocked) {
      state.codexPolicyDraft = {};
      toast(res?.structuredContent?.lastProfileAction || '已切换预设');
    }
  } catch (err) {
    toast(`切换失败：${err.message || err}`);
  } finally {
    state.saving = false;
    render();
  }
}

async function saveCurrentAsProfile() {
  const name = state.newProfileName.trim();
  if (!name) {
    toast('请输入快照名称');
    return;
  }
  try {
    const res = await callTool('nagi_config_manage', {
      action: 'save_profile',
      payload: { name, description: state.newProfileDesc.trim() },
    });
    state.newProfileName = '';
    state.newProfileDesc = '';
    toast(res?.structuredContent?.lastProfileAction || `已保存：${name}`);
    render();
  } catch (err) {
    toast(`保存失败：${err.message || err}`);
  }
}

async function deleteProfile(profileId) {
  try {
    await callTool('nagi_config_manage', { action: 'delete_profile', payload: { profileId } });
    toast('已删除快照');
    render();
  } catch (err) {
    toast(`删除失败：${err.message || err}`);
  }
}

async function exportConfigJson() {
  try {
    const res = await invokeServerTool('nagi_config_manage', { action: 'export_config', payload: {} });
    const txt = res?.structuredContent?.exportedJson || '';
    state.ioJsonText = txt;
    render();
    try {
      await navigator.clipboard?.writeText(txt);
      toast('已导出并复制 JSON');
    } catch {
      toast('已生成导出 JSON');
    }
  } catch (err) {
    toast(`导出失败：${err.message || err}`);
  }
}

async function importConfigJson() {
  const txt = state.ioJsonText.trim();
  if (!txt) {
    toast('请先粘贴 JSON');
    return;
  }
  try {
    const res = await callTool('nagi_config_manage', { action: 'import_config', payload: { jsonText: txt } });
    if (!res?.structuredContent?.shutdownBlocked) {
      state.codexPolicyDraft = {};
      toast(res?.structuredContent?.lastProfileAction || '导入成功');
    }
    render();
  } catch (err) {
    toast(`导入失败：${err.message || err}`);
  }
}

async function killRun(runId) {
  if (state.killingRunId === runId) return;
  state.killingRunId = runId;
  render();
  try {
    const res = await callTool('nagi_runtime_ops', { op: 'kill_run', payload: { runId } });
    const k = res?.structuredContent?.lastKillResult;
    toast(k?.ok ? `已终止 (${k.route || runId})` : `${k?.reason || '任务已结束'}`);
  } catch (err) {
    toast(`终止失败：${err.message || err}`);
  } finally {
    if (state.killingRunId === runId) state.killingRunId = null;
    render();
  }
}

async function resumeRun(runId) {
  if (!runId || state.resumingRunId) return;
  state.resumingRunId = runId;
  render();
  try {
    const res = await callTool('nagi_runtime_ops', { op: 'resume_run', payload: { runId } });
    const r = res?.structuredContent?.lastResumeResult;
    toast(r?.ok ? `已续跑完成 (${r.runId})` : `续跑结束：${r?.verdict || '未完成'}`);
  } catch (err) {
    toast(`续跑失败：${err.message || err}`);
  } finally {
    state.resumingRunId = null;
    render();
  }
}

async function killAllRuns() {
  try {
    const res = await callTool('nagi_runtime_ops', { op: 'kill_all_runs', payload: {} });
    const results = res?.structuredContent?.lastKillAll || [];
    const pending = results.filter((result) => result.status === 'cancellation-requested').length;
    toast(pending ? `已请求取消，等待 ${pending} 项任务退出` : `已终止 ${results.filter((result) => result.ok).length} 项任务`);
    render();
  } catch (err) {
    toast(`终止失败：${err.message || err}`);
  }
}

async function toggleDesktopHud() {
  state.togglingHud = true;
  render();
  try {
    const res = await callTool('nagi_toggle_hud', {});
    const running = Boolean(res?.structuredContent?.hud?.running);
    toast(running ? '桌面置顶悬浮窗已开启' : '桌面悬浮窗已关闭');
  } catch (err) {
    toast(`悬浮窗操作失败：${err.message || err}`);
  } finally {
    state.togglingHud = false;
    render();
  }
}

async function execSafeShutdown(mode) {
  state.shutdownGuardOpen = false;
  try {
    const res = await callTool('nagi_runtime_ops', { op: 'safe_shutdown', payload: { mode } });
    const draining = res?.structuredContent?.config?.draining;
    toast(
      mode === 'drain'
        ? (draining ? '已进入优雅停机：等待现有子任务结束后自动关闭' : '已关闭协作')
        : mode === 'force-kill'
          ? (draining ? '已请求强停，等待剩余进程退出后关闭' : '已终止全部子任务并关闭协作')
          : '已取消停机，恢复正常接单',
    );
    render();
  } catch (err) {
    toast(`停机操作失败：${err.message || err}`);
  }
}

async function runArenaCompare() {
  const prompt = state.arenaPrompt.trim();
  if (!prompt) {
    toast('请先输入对比提示词');
    return;
  }
  if (!state.arenaRouteA || !state.arenaRouteB || state.arenaRouteA === state.arenaRouteB) {
    toast('请选择两个不同模型');
    return;
  }
  state.arenaRunning = true;
  render();
  try {
    const res = await callTool('nagi_arena_ops', {
      op: 'run',
      payload: {
        prompt,
        routeA: state.arenaRouteA,
        routeB: state.arenaRouteB,
        timeoutSeconds: Number(state.arenaTimeout) || 120,
      },
    });
    if (res?.structuredContent?.currentArena) {
      state.currentArena = res.structuredContent.currentArena;
    }
    toast('双路对比完成');
  } catch (err) {
    toast(`对比失败：${err.message || err}`);
  } finally {
    state.arenaRunning = false;
    render();
  }
}

async function loadArenaById(arenaId) {
  if (!arenaId) return;
  try {
    const res = await invokeServerTool('nagi_arena_ops', { op: 'get', payload: { arenaId } });
    if (res?.structuredContent?.currentArena) {
      state.currentArena = res.structuredContent.currentArena;
      render();
    }
  } catch (err) {
    toast(`读取失败：${err.message || err}`);
  }
}

async function adoptArenaSide(arenaId, side, sendToChat = false) {
  try {
    const res = await callTool('nagi_arena_ops', { op: 'adopt', payload: { arenaId, side } });
    const adopted = res?.structuredContent?.lastAdopt;
    if (res?.structuredContent?.currentArena) {
      state.currentArena = res.structuredContent.currentArena;
    }
    if (adopted?.handoffText && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(adopted.handoffText);
      } catch {}
    }
    if (sendToChat && state.hostCaps?.message && adopted) {
      const winnerContent = side === 'A' ? state.currentArena?.sideA?.content : state.currentArena?.sideB?.content;
      const msg = [
        `我已在 Nagi Team 双路对比（${adopted.arenaId}）中采纳了 **方案 ${side}（${adopted.label}）**，请基于此方案继续执行：`,
        '',
        (winnerContent || adopted.handoffText || '').slice(0, 12000),
      ].join('\n');
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text: msg }] });
      toast(`已采纳方案 ${side} 并交回对话`);
    } else {
      toast(`已采纳方案 ${side} 并复制`);
    }
    render();
  } catch (err) {
    toast(`采纳失败：${err.message || err}`);
  }
}

/* ==================== Shared Helpers & Drawers ==================== */

function initOpenChannelsIfNeeded() {
  if (state.openChannels || !state.data?.config) return;
  const chIds = Object.keys(state.data.config.channels || {});
  if (!isCompactView()) {
    state.openChannels = new Set(chIds);
    return;
  }
  const open = new Set();
  for (const chId of chIds) {
    const chModels = state.data.config.models.filter((m) => m.channel === chId);
    if (chModels.some((m) => Boolean(getCooldown(m.id)) || Boolean(getHealthScore(m.id)?.needsRecheck))) {
      open.add(chId);
    }
  }
  if (open.size === 0) {
    const firstActive = chIds.find((id) => state.data.config.channels[id]?.enabled);
    if (firstActive) open.add(firstActive);
  }
  state.openChannels = open;
}

function initOpenTasksIfNeeded(evals) {
  if (state.openTasks || !state.data?.config) return;
  const tasks = state.data.config.tasks || [];
  if (!isCompactView()) {
    state.openTasks = new Set(tasks.map((t) => t.id));
    return;
  }
  // Compact sidebar: collapse all tasks by default except any blocked task
  const open = new Set();
  tasks.forEach((t, idx) => {
    if (evals?.[idx]?.allBlocked) open.add(t.id);
  });
  state.openTasks = open;
}

function initArenaRoutesIfNeeded() {
  const models = (state.data?.config?.models || []).filter(m => m.channel !== 'free-api');
  if (models.length < 2) return;
  const activeModels = models.filter((m) => checkModelActive(state.data.config, m).active);
  const pool = activeModels.length >= 2 ? activeModels : models;
  if (!state.arenaRouteA || !models.some((m) => m.id === state.arenaRouteA)) {
    const prefA =
      pool.find((m) => m.id === 'codebuddy/mimo-v2.6-pro') ||
      pool.find((m) => m.id === 'our-free-model/meta/muse-ember-1.1:free') ||
      pool[0];
    state.arenaRouteA = prefA?.id || '';
  }
  if (!state.arenaRouteB || state.arenaRouteB === state.arenaRouteA || !models.some((m) => m.id === state.arenaRouteB)) {
    const prefB =
      pool.find((m) => m.id !== state.arenaRouteA && m.id === 'codebuddy/deepseek-v4.1-flash') ||
      pool.find((m) => m.id !== state.arenaRouteA && m.id === 'our-free-model/nvidia/nemotron-3.5-lightning:free') ||
      pool.find((m) => m.id !== state.arenaRouteA) ||
      models.find((m) => m.id !== state.arenaRouteA);
    state.arenaRouteB = prefB?.id || '';
  }
}

function renderLatencyPill(routeId) {
  const lat = state.data?.efficiency?.modelLatencies?.[routeId];
  if (!lat || !lat.sampleCount) return '';
  const cls = lat.avgDurationMs <= 3500 ? 'ok' : lat.avgDurationMs <= 12000 ? 'info' : 'warn';
  return `<span class="pill ${cls} num" title="近 ${lat.sampleCount} 次实测${lat.avgTtftMs != null ? ` · 首字 ${fmtSec(lat.avgTtftMs)}` : ''}">${fmtSec(lat.avgDurationMs)}</span>`;
}

async function toggleDagHistory() {
  const trace = state.latestDag;
  if (!trace) return;
  if (state.dagHistory?.id === trace.runId) {
    state.dagHistory = null;
    render();
    return;
  }
  const history = state.dagHistory = {
    id: trace.runId,
    nodes: trace.nodes || (trace.attempts || []).filter(a => a.route).map(a => ({ ...a, id: a.route.split(':')[0] })),
    loading: !trace.nodes?.length,
  };
  render();
  if (!history.loading) return;
  try {
    // This response is a ticket, not a dashboard snapshot.
    const result = await invokeServerTool('nagi_read_result', { runId: trace.runId, maxChars: 500 });
    const nodes = parseDagTicket(result?.structuredContent?.ticketText);
    if (nodes.length) history.nodes = nodes;
  } catch {
    // Expired tickets still have per-node outcomes in the aggregate trace.
  } finally {
    history.loading = false;
    if (state.dagHistory === history) render();
  }
}

function renderActiveRunsBar() {
  const runs = state.data?.activeRuns || [];
  const traces = state.data.traces || [];
  state.latestDag = traces.find(t => t.channel === 'dag') || state.latestDag;
  const history = renderDagHistory(state.latestDag, state.dagHistory);
  if (runs.length === 0) return history;
  const { dagBatches, standaloneRuns } = splitNetworkRuns(runs);
  const graphs = renderAgentNetwork({
    dagBatches, standaloneRuns, allRuns: runs, traces,
    uiState: { ...state.agentNetwork, killingRunId: state.killingRunId },
    masterChannel: state.data.config.masterChannel, compact: isCompactView(),
  });
  const expanded = state.activeRunsExpanded !== false;
  return `
    <div class="active-runs-bar" id="activeRunsBar">
      <div class="active-runs-head">
        <div class="active-runs-head-left" id="btnToggleRunsList" style="cursor:pointer">
          <span class="pulse-dot"></span>
          <strong>运行中子任务 (${runs.length})</strong>
          <span class="muted">${expanded ? '▾' : '▸'}</span>
        </div>
        <div style="display:flex;gap:5px;align-items:center">
          ${runs.length > 1 ? '<button class="btn xs danger" id="btnKillAllRuns" title="一键终止全部运行中子任务">全部终止</button>' : ''}
        </div>
      </div>
      ${
        expanded
          ? `${graphs}<div class="active-runs-grid">
              ${standaloneRuns
                .map((r) => {
                  const sec = Math.max(0, Math.floor((Date.now() - Date.parse(r.startedAt || Date.now())) / 1000));
                  const shortModel = (r.model || r.route || '').replace(/^(?:our-free-model|codex|codebuddy)\//, '');
                  const isGrace = /复核/.test(r.phase || '');
                  return `
                    <div class="run-capsule" data-run-id="${esc(r.runId)}">
                      <div class="run-capsule-left">
                        ${renderHeartbeat(r)}
                        <strong class="truncate">${esc(r.taskLabel || '子任务')}</strong>
                        <span class="pill muted truncate">${esc(shortModel)}</span>
                        <span class="pill ${isGrace ? 'warn' : 'info'}">${esc(r.phase || '执行中')}${attemptProgress(r)}</span>
                        <span class="muted num" data-run-elapsed="${esc(r.runId)}">${sec}s</span>
                      </div>
                      <button class="btn xs danger" data-kill-run="${esc(r.runId)}" ${state.killingRunId === r.runId ? 'disabled' : ''} title="终止进程树 (exit 130)">
                        ${state.killingRunId === r.runId ? '终止中…' : '终止'}
                      </button>
                    </div>
                  `;
                })
                .join('')}
            </div>`
          : ''
      }
    </div>${history}
  `;
}

function renderShutdownBanners() {
  const cfg = state.data?.config;
  const runs = state.data?.activeRuns || [];
  const parts = [];
  if (cfg?.draining) {
    parts.push(`
      <div class="banner-warn">
        <span>优雅停机中：等待 ${runs.length} 个子任务完成后自动关闭（暂不接新单）</span>
        <div style="display:flex;gap:5px">
          <button class="btn xs" id="btnCancelDrain">取消停机</button>
          <button class="btn xs danger" id="btnForceShutdown">立即强停</button>
        </div>
      </div>
    `);
  }
  if (!cfg?.draining && state.shutdownGuardOpen && runs.length > 0) {
    parts.push(`
      <div class="banner-warn">
        <span>当前有 <strong>${runs.length}</strong> 个子任务运行中，禁止直接硬关停或热更新：</span>
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          <button class="btn xs primary" id="btnDrainShutdown">优雅停机</button>
          <button class="btn xs danger" id="btnForceShutdown">强停全部并关闭</button>
          <button class="btn xs ghost" id="btnDismissShutdownGuard">取消</button>
        </div>
      </div>
    `);
  }
  return parts.join('');
}

function renderProfileDrawer() {
  if (!state.profileDrawerOpen) return '';
  const profiles = state.data?.profiles || [];
  const activeId = state.data?.config?.activeProfileId || '';

  return `
    <div class="profile-drawer" id="profileDrawer">
      <div class="card-head" style="margin-bottom:0">
        <strong class="card-title">场景预设与配置备份</strong>
        <button class="btn xs ghost" id="btnCloseProfileDrawer">收起</button>
      </div>

      <div class="profile-grid">
        ${profiles
          .map((p) => {
            const isAct = p.id === activeId;
            return `
              <div class="profile-card ${isAct ? 'active' : ''}">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                  <strong class="truncate">${esc(p.name)}</strong>
                  ${isAct ? '<span class="pill info">当前</span>' : ''}
                </div>
                <div class="muted truncate" title="${esc(p.description || '')}">${esc(p.description || '')}</div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:2px">
                  <span class="muted">${p.enabled ? (p.budgetMode === 'free-only' ? '零费用' : p.budgetMode === 'low-cost' ? '低倍率' : '全渠道') : '单兵'}</span>
                  <div style="display:flex;gap:4px">
                    <button class="btn xs ${isAct ? '' : 'primary'}" data-apply-profile="${esc(p.id)}">${isAct ? '重应用' : '切换'}</button>
                    ${!p.builtin ? `<button class="btn xs danger" data-delete-profile="${esc(p.id)}">删</button>` : ''}
                  </div>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>

      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
        <input class="input" id="newProfileName" style="flex:1;min-width:130px" placeholder="保存当前为新快照…" value="${esc(state.newProfileName)}" />
        <input class="input" id="newProfileDesc" style="flex:1;min-width:120px" placeholder="备注（可选）" value="${esc(state.newProfileDesc)}" />
        <button class="btn xs primary" id="btnSaveProfile">保存</button>
      </div>

      <div class="profile-io-box">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap">
          <span class="section-label">JSON 导入 / 导出</span>
          <div style="display:flex;gap:6px">
            <button class="btn xs" id="btnExportJson">导出</button>
            ${state.ioJsonText ? '<button class="btn xs" id="btnDownloadJson">下载</button>' : ''}
            <button class="btn xs primary" id="btnImportJson">导入</button>
          </div>
        </div>
        <textarea class="json-area" id="ioJsonArea" placeholder="粘贴或导出 team-config.json…">${esc(state.ioJsonText)}</textarea>
      </div>
    </div>
  `;
}

function renderTraceItems(traces, { compact = false, limit = 10 } = {}) {
  const masterLabel = cockpitMasterLabel(state.data);
  if (!traces || traces.length === 0) {
    return '<div class="muted">暂无派单记录</div>';
  }
  const errShort = {
    'rate-limited': '429',
    'quota-exceeded': '限额',
    'timed-out': '超时',
    'auth-failed': '认证失败',
    'gateway-down': '网关离线',
    'transport-error': '中断',
    'empty-output': '空回包',
    'context-length-exceeded': '超长',
    'format-error': '格式错',
    cancelled: '已终止',
  };

  const renderResumeButton = (t) => {
    const resumeThreadId = t.threadId || (t.attempts || []).slice().reverse().find((a) => a?.threadId)?.threadId || null;
    if (!t.ok && t.runId && (resumeThreadId || t.state === 'partial')) {
      return `<button class="btn xs ghost" data-resume-run="${esc(t.runId)}" ${state.resumingRunId === t.runId ? 'disabled' : ''} title="${resumeThreadId ? `从 Codex thread ${esc(resumeThreadId)} 断点续跑` : '带上次阶段输出继续执行'}">${state.resumingRunId === t.runId ? '续跑中…' : '续跑'}</button>`;
    }
    return '';
  };

  if (compact) {
    return `
      <div class="trace-list">
        ${traces
          .slice(0, limit)
          .map((t) => {
            const dotCls = t.ok ? 'ok' : t.state === 'cancelled' ? 'warn' : 'danger';
            const modelName = (t.hitRoute || t.attempts?.[t.attempts.length - 1]?.model || '').replace(/^our-free-model\//, '');
            return `
              <div class="trace-compact-row" title="${esc(t.chainSummary || '')}">
                <span class="dot ${dotCls}"></span>
                <span class="truncate" style="flex:1"><strong>${esc(t.taskLabel || '派单')}</strong> <span class="muted">${esc(modelName)}</span></span>
                <span class="muted num">${(Number(t.durationMs || 0) / 1000).toFixed(1)}s</span>
                ${renderResumeButton(t)}
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  return `
    <div class="trace-list">
      ${traces
        .slice(0, limit)
        .map((t) => {
          const statusPill = t.ok
            ? '<span class="pill ok">成功</span>'
            : t.state === 'partial'
              ? '<span class="pill warn">部分完成</span>'
              : t.state === 'cancelled'
                ? '<span class="pill warn">终止</span>'
                : t.state === 'timed-out'
                  ? '<span class="pill danger">超时</span>'
                  : `<span class="pill danger">${esc(errShort[t.errorCategory] || '失败')}</span>`;

          const stepsHtml = (t.attempts || [])
            .map((a, idx) => {
              const name = esc((a.model || a.route || '').replace(/^our-free-model\//, ''));
              const cls = a.ok
                ? 'ok'
                : a.state === 'partial' || a.state === 'skipped' || a.errorCategory === 'cancelled'
                  ? 'warn'
                  : 'danger';
              const tag = a.ok
                ? name
                : `${name} · ${esc(a.state === 'partial' ? '部分' : a.state === 'skipped' ? '跳过' : errShort[a.errorCategory] || errShort[a.state] || '败')}`;
              return `${idx > 0 ? '<span class="trace-step-arrow">→</span>' : ''}<span class="pill ${cls}">${tag}</span>`;
            })
            .join('');

          const netSaved = t.savings?.netSavedAgTokens ?? t.savings?.savedAgTokens ?? 0;
          const cachedInputTokens = t.savings?.cachedInputTokens;
          const cacheNote = cachedInputTokens > 0 ? ` · 含缓存 ${fmtNum(cachedInputTokens)} tok，已按 10% 折算去水分` : '';
          const waste = t.savings?.wastedChannelSummary || (t.savings?.wastedByChannel &&
            formatChannelWasteLine(t.savings.wastedByChannel, t.savings.agOrchestrationLossTokens, t.savings.wastedCalls, masterLabel));
          const tags = [
            netSaved > 0 ? `<span class="pill ok num" title="子代理费用 ${esc(t.savings.subagentCostLabel || '')}${cacheNote}">净省${esc(masterLabel)} ${fmtNum(netSaved)}</span>` : '',
            !t.ok && waste ? `<span class="pill warn num">损耗 ${esc(waste)}</span>` : '',
            t.graceExtended ? '<span class="pill info">软超时续期</span>' : '',
            t.redactedCount > 0 ? `<span class="pill ok">脱敏 ${t.redactedCount}</span>` : '',
            t.contextAction === 'sliced'
              ? `<span class="pill info">切片 ${fmtNum(t.originalChars)}→${fmtNum(t.inputChars)}</span>`
              : t.contextAction === 'escalated'
                ? '<span class="pill info">高上下文</span>'
                : '',
            t.touchedFileCount > 0 ? `<span class="pill ok">${t.touchedFileCount} 文件</span>` : '',
            t.stickySkippedRoutes?.length > 0 ? `<span class="pill warn">避坑 ${t.stickySkippedRoutes.length}</span>` : '',
          ]
            .filter(Boolean)
            .join('');

          return `
            <div class="trace-row">
              <div class="trace-top">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0">
                  <span class="mono muted num">${esc((t.startedAt || '').slice(11, 19))}</span>
                  <strong>${esc(t.taskLabel || '派单')}</strong>
                  ${statusPill}
                  ${renderResumeButton(t)}
                  ${tags}
                </div>
                <div class="muted num">
                  <strong>${(Number(t.durationMs || 0) / 1000).toFixed(1)}s</strong>${t.firstOutputMs != null ? ` · 首字 ${(t.firstOutputMs / 1000).toFixed(1)}s` : ''} · ${fmtNum(t.inputChars)}/${fmtNum(t.outputChars)}
                </div>
              </div>
              <div class="trace-steps">${stepsHtml || `<span class="muted">${esc(t.chainSummary || '')}</span>`}</div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderTraceDrawer() {
  if (!state.traceDrawerOpen) return '';
  const traces = state.data?.traces || [];
  return `
    <div class="trace-drawer" id="traceDrawer">
      <div class="card-head" style="margin-bottom:8px">
        <strong class="card-title">派单流水线（最近 ${Math.min(10, traces.length)} 次）</strong>
        <button class="btn xs ghost" id="btnCloseTraceDrawer">收起</button>
      </div>
      ${renderTraceItems(traces, { compact: isCompactView(), limit: 10 })}
    </div>
  `;
}

function renderScanWizard() {
  if (!state.scanWizardOpen) return '';
  const sr = state.scanResult;
  if (state.scanningOfm) {
    return `
      <div class="scan-wizard" id="ofmScanWizard">
        <div class="card-head" style="margin-bottom:0">
          <strong>正在扫描上游免费模型并探活…</strong>
          <button class="btn xs ghost" id="btnCloseScanWizard">收起</button>
        </div>
      </div>
    `;
  }
  if (!sr) return '';

  const showList = (sr.candidates || []).filter((c) => c.isNew || c.needsRecheck);
  const selectedCount = state.scanSelectedIds.size;

  return `
    <div class="scan-wizard" id="ofmScanWizard">
      <div class="card-head" style="margin-bottom:0">
        <div>
          <strong>上游免费模型扫描</strong>
          <span class="muted" style="margin-left:6px">新增 ${sr.newCount}（连通 ${sr.healthyNewCount}）· 复检 ${sr.recheckedCount}</span>
        </div>
        <div style="display:flex;gap:5px">
          <button class="btn xs" id="btnRescanOfm">重扫</button>
          <button class="btn xs ghost" id="btnCloseScanWizard">关闭</button>
        </div>
      </div>
      ${
        showList.length === 0
          ? '<div class="muted">上游可用免费模型已全部收录</div>'
          : `<div class="scan-list">
              ${showList
                .map((c) => {
                  const checked = state.scanSelectedIds.has(c.id);
                  const statusPill =
                    c.probeOk === true
                      ? `<span class="pill ok">连通</span>`
                      : c.probeOk === false
                        ? `<span class="pill danger">${esc(c.probeStatus)}</span>`
                        : '<span class="pill muted">未探活</span>';
                  return `
                    <div class="scan-row">
                      <label>
                        <input type="checkbox" data-scan-check="${esc(c.id)}" ${checked ? 'checked' : ''} />
                        <strong class="truncate">${esc(c.label)}</strong>
                        <span class="pill info">${esc(c.source)}</span>
                        ${c.isNew ? '<span class="pill ok">新</span>' : '<span class="pill warn">复检</span>'}
                        ${statusPill}
                      </label>
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
      <div style="display:flex;justify-content:flex-end">
        <button class="btn xs primary" id="btnApplyScanned" ${selectedCount === 0 ? 'disabled' : ''}>写入所选 (${selectedCount})</button>
      </div>
    </div>
  `;
}

/* ==================== Tab 1: Quotas / Overview ==================== */

function renderQuotasTab() {
  const { quotas, config, quotaState: qState, traces = [] } = state.data;
  // The HUD calls this timestamp codexLiveUpdatedAt. The panel receives lastSnapshotAt.
  const codexLiveUpdatedAt = state.data.codexLiveUpdatedAt ?? quotas.codex?.codexLiveUpdatedAt ?? quotas.codex?.lastSnapshotAt;
  const pulse = Boolean(codexLiveUpdatedAt && lastCockpitSnapshot !== undefined && lastCockpitSnapshot !== codexLiveUpdatedAt);
  lastCockpitSnapshot = codexLiveUpdatedAt;
  const compact = isCompactView();
  const todayLabel = String(config.masterChannel || 'antigravity').trim().toLowerCase() === 'antigravity' ? COPY.todayLabel : undefined;
  const cockpit = renderHeaderCockpit(state.data, { compact, pulse, todayLabel });

  if (compact) {
    return `
      ${cockpit}

      <div class="card tight" style="margin-bottom:8px">
        <div class="collapsible-head">
          <div style="display:flex;align-items:center;gap:6px;min-width:0">
            <span class="dot ${qState?.downgradeActive ? 'warn' : config.quotaPolicy?.enabled ? 'ok' : 'muted'}"></span>
            <strong style="font-size:12px">软上限自动降级</strong>
            <span class="muted num">${qState?.downgradeActive ? '已降级' : `CB积分 ${esc(qState?.dailyCredits ?? 0)}/${esc(config.quotaPolicy?.dailyCreditsCap ?? 50)}`}</span>
          </div>
          <label class="switch-wrap" id="toggleQuotaPolicy">
            <span class="switch sm ${config.quotaPolicy?.enabled ? 'on' : ''}"></span>
          </label>
        </div>
      </div>

      <div class="card tight">
        <div class="card-head" style="margin-bottom:6px">
          <span class="section-label">最近派单</span>
          ${traces.length > 3 ? `<button class="btn xs ghost" id="btnOpenTracesFromOverview">全部 (${traces.length})</button>` : ''}
        </div>
        ${renderTraceItems(traces, { compact: true, limit: 3 })}
      </div>
    `;
  }

  /* ---- DETAILED GLOBAL OVERVIEW ---- */
  const qpOpen = state.quotaPolicyExpanded || Boolean(qState?.downgradeActive);
  const traceLimit = state.showAllTraces ? 10 : 5;

  return `
    ${cockpit}

    <div class="card" style="margin-top:12px">
      <div class="collapsible-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="dot ${qState?.downgradeActive ? 'warn' : config.quotaPolicy?.enabled ? 'ok' : 'muted'}"></span>
          <strong class="card-title">软上限自动降级</strong>
          <span class="muted num">
            ${
              qState?.downgradeActive
                ? `已触发：${esc((qState.triggers || []).join('；'))}`
                : `CB积分 今日 ${esc(qState?.dailyCredits ?? 0)}/${esc(config.quotaPolicy?.dailyCreditsCap ?? 50)} · 7日 ${esc(qState?.weeklyCredits ?? 0)}/${esc(config.quotaPolicy?.weeklyCreditsCap ?? 200)} · Codex 剩 ${esc(qState?.codexRemainingPct ?? '--')}%`
            }
          </span>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <button class="btn xs ghost" id="btnToggleQuotaPolicyBody">${qpOpen ? '收起' : '配置阈值'}</button>
          <label class="switch-wrap" id="toggleQuotaPolicy">
            <span class="switch sm ${config.quotaPolicy?.enabled ? 'on' : ''}"></span>
          </label>
        </div>
      </div>
      ${
        qpOpen
          ? `<div class="collapsible-body">
              <div class="policy-grid">
                <div class="policy-field">
                  <label for="qpDaily">CodeBuddy 单日积分上限（0=不限）</label>
                  <input class="input" id="qpDaily" type="number" min="0" step="5" value="${esc(config.quotaPolicy?.dailyCreditsCap ?? 50)}" />
                </div>
                <div class="policy-field">
                  <label for="qpWeekly">CodeBuddy 7日积分上限（0=不限）</label>
                  <input class="input" id="qpWeekly" type="number" min="0" step="10" value="${esc(config.quotaPolicy?.weeklyCreditsCap ?? 200)}" />
                </div>
                <div class="policy-field">
                  <label for="qpCodexPct">Codex 5h 保护线 %</label>
                  <input class="input" id="qpCodexPct" type="number" min="0" max="100" step="5" value="${esc(config.quotaPolicy?.codexMinRemainingPct ?? 15)}" />
                </div>
                <div class="policy-field">
                  <label for="qpTarget">非核心降级目标</label>
                  <select class="select" id="qpTarget">
                    <option value="free-only" ${(config.quotaPolicy?.downgradeTarget || 'free-only') === 'free-only' ? 'selected' : ''}>零费用路线</option>
                    <option value="low-cost" ${config.quotaPolicy?.downgradeTarget === 'low-cost' ? 'selected' : ''}>低倍率 (≤×0.35)</option>
                  </select>
                </div>
              </div>
              <div style="display:flex;justify-content:flex-end;margin-top:8px">
                <button class="btn xs primary" id="btnSaveQuotaPolicy">保存阈值规则</button>
              </div>
            </div>`
          : ''
      }
    </div>

    <div class="card" style="margin-top:12px">
      <div class="card-head">
        <h3 class="card-title">近期派单记录</h3>
        ${traces.length > 5 ? `<button class="btn xs ghost" id="btnToggleAllTraces">${state.showAllTraces ? '收起' : `展开全部 (${traces.length})`}</button>` : ''}
      </div>
      ${renderTraceItems(traces, { compact: false, limit: traceLimit })}
    </div>
  `;
}

/* ==================== Tab 2: Agents / Models ==================== */

function renderFreeApi(config, summary) {
  if (!summary) return '';
  const active = config.channels['free-api']?.enabled;
  return `<section class="card free-api-card">
    <div class="card-head">
      <h3 class="card-title">第三方免费 API 渠道（直连）</h3>
      <button class="switch sm ${active ? 'on' : ''}" role="switch" aria-checked="${!!active}"
        aria-label="第三方免费 API 总开关" data-toggle-channel="free-api"></button>
    </div>
    <div class="muted">已检测到 ${summary.configuredCount} 个 Key · 仅文本，启用后可加入任务链。免费额度以服务商为准。</div>
    <div class="free-api-grid">${summary.providers.map(p => {
      const provider = config.freeApiProviders.find(item => item.id === p.id);
      return `<div class="free-api-item" title="${esc(p.modelId)}">
        <div><strong>${esc(p.label)}</strong><code>${esc(provider.apiKeyEnv)}</code></div>
        <span class="pill ${p.configured ? 'ok' : 'muted'}">${p.configured ? '已配置' : '未配置'}</span>
        <button class="switch sm ${provider.enabled ? 'on' : ''}" role="switch" aria-checked="${provider.enabled}"
          aria-label="启用 ${esc(p.label)}" data-free-api-provider="${esc(p.id)}"></button>
      </div>`;
    }).join('')}</div>
  </section>`;
}

function renderAgentsTab() {
  initOpenChannelsIfNeeded();
  const { config, quotas } = state.data;
  const compact = isCompactView();
  const q = state.search.trim().toLowerCase();
  const forceOpenAll = Boolean(q || state.agentFilter !== 'all');

  const filtered = config.models.filter((m) => {
    if (q && !`${m.label} ${m.modelId} ${m.notes} ${(m.tags || []).join(' ')}`.toLowerCase().includes(q)) return false;
    if (state.agentFilter === 'enabled' && !checkModelActive(config, m).active) return false;
    if (state.agentFilter === 'free' && !m.free) return false;
    if (state.agentFilter === 'cooling' && !getCooldown(m.id)) return false;
    return true;
  });
  const channelsHtml = !state.modelTable ? renderModelMatrix(state.data, {
    models: filtered, selected: state.matrixModel, probingRoute: state.probingRoute,
  }) : Object.values(config.channels)
    .map((ch) => {
      const models = filtered.filter(m => m.channel === ch.id);
      if (models.length === 0 && forceOpenAll) return '';

      const allChModels = config.models.filter((m) => m.channel === ch.id);
      const activeCount = allChModels.filter((m) => checkModelActive(config, m).active).length;
      const coolingInCh = allChModels.filter((m) => Boolean(getCooldown(m.id))).length;
      const recheckInCh = allChModels.filter((m) => Boolean(getHealthScore(m.id)?.needsRecheck)).length;
      const isOpen = forceOpenAll || state.openChannels.has(ch.id);

      return `
        <div class="channel-block ${isOpen ? '' : 'collapsed'}">
          <div class="channel-head" data-accordion-channel="${esc(ch.id)}">
            <div class="channel-head-left">
              <span class="chev">▸</span>
              <strong class="truncate">${esc(ch.label)}</strong>
              <span class="pill ${ch.enabled ? 'ok' : 'muted'} num">${activeCount}/${allChModels.length}</span>
              ${coolingInCh > 0 ? `<span class="pill warn num">冷却 ${coolingInCh}</span>` : ''}
              ${recheckInCh > 0 ? `<span class="pill danger num">待复检 ${recheckInCh}</span>` : ''}
              <span class="muted channel-billing truncate">${esc(ch.billing)}</span>
            </div>
            <label class="switch-wrap" data-toggle-channel="${esc(ch.id)}">
              <span class="switch ${compact ? 'sm' : ''} ${ch.enabled ? 'on' : ''}"></span>
            </label>
          </div>
          <div class="model-list">
            ${models
              .map((m) => {
                const act = checkModelActive(config, m);
                const cd = getCooldown(m.id);
                const hs = getHealthScore(m.id);
                const canProbe = m.channel !== 'codex' && m.channel !== 'free-api';

                if (compact) {
                  const dotCls = !act.active ? 'muted' : cd ? 'warn' : hs?.needsRecheck ? 'danger' : 'ok';
                  const isExp = state.expandedModelId === m.id;
                  return `
                    <div class="model-row compact ${act.active ? '' : 'dimmed'}">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%">
                        <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1;cursor:pointer" data-expand-model="${esc(m.id)}">
                          <span class="dot ${dotCls}"></span>
                          <strong class="truncate">${esc(m.label)}</strong>
                          <span class="pill ${m.free ? 'ok' : 'muted'}">${esc(m.costTag)}</span>
                          ${cd ? `<span class="pill warn num" data-cd-route="${esc(m.id)}">${fmtCooldownMmSs(cd.remainingSec)}</span>` : ''}
                          ${hs?.needsRecheck ? '<span class="pill danger">待复检</span>' : ''}
                        </div>
                        <div class="model-actions">
                          ${cd ? `<button class="btn xs primary" data-reset-route="${esc(m.id)}">立即解封</button>` : ''}
                          <span class="switch sm ${m.enabled ? 'on' : ''}" data-toggle-model="${esc(m.id)}"></span>
                        </div>
                      </div>
                      ${
                        isExp
                          ? `<div class="model-expand-detail">
                              <div class="mono muted truncate">${esc(m.modelId)}</div>
                              ${m.notes ? `<div class="muted">${esc(m.notes)}</div>` : ''}
                              <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:4px">
                                <div style="display:flex;gap:4px;flex-wrap:wrap">
                                  ${renderLatencyPill(m.id)}
                                  ${hs && hs.sampleCount > 0 ? `<span class="pill ${hs.successRatePct >= 80 ? 'ok' : 'warn'} num">健康 ${hs.successRatePct}%</span>` : ''}
                                  ${!act.active ? `<span class="pill muted">${esc(act.reason)}</span>` : ''}
                                </div>
                                <div style="display:flex;gap:4px">
                                  ${hs?.needsRecheck ? `<button class="btn xs primary" data-reset-route="${esc(m.id)}">恢复</button>` : ''}
                                  ${canProbe ? `<button class="btn xs" data-probe-route="${esc(m.id)}" ${state.probingRoute ? 'disabled' : ''}>${state.probingRoute === m.id ? '…' : '测连通'}</button>` : ''}
                                </div>
                              </div>
                            </div>`
                          : ''
                      }
                    </div>
                  `;
                }

                let statusPill = '';
                if (!act.active) statusPill = `<span class="pill muted">${esc(act.reason)}</span>`;
                else if (cd) statusPill = `<span class="pill warn num" data-cd-route="${esc(m.id)}">冷却 ${fmtCooldownMmSs(cd.remainingSec)}</span>`;
                else if (hs?.needsRecheck) statusPill = '<span class="pill danger" title="连续失败 ≥3 次已降权">待复检</span>';
                else if (m.channel === 'ofm-kilo' && quotas.ofm.gatewayOnline === false) statusPill = '<span class="pill info">直连 Kilo</span>';

                const scorePill =
                  hs && hs.sampleCount > 0
                    ? `<span class="pill ${hs.successRatePct >= 80 ? 'ok' : hs.successRatePct >= 50 ? 'warn' : 'danger'} num" title="近 ${hs.sampleCount} 次成功率">${hs.successRatePct}%</span>`
                    : '';

                return `
                  <div class="model-row ${act.active ? '' : 'dimmed'}">
                    <div class="model-main">
                      <div class="model-title-line">
                        <strong>${esc(m.label)}</strong>
                        <span class="mono muted">${esc(m.modelId)}</span>
                        <span class="pill ${m.free ? 'ok' : 'muted'}">${esc(m.costTag)}</span>
                        ${renderLatencyPill(m.id)}
                        ${scorePill}
                        ${statusPill}
                      </div>
                      ${m.notes ? `<div class="model-sub truncate" title="${esc(m.notes)}">${esc(m.notes)}</div>` : ''}
                    </div>
                    <div class="model-actions">
                      ${cd || hs?.needsRecheck ? `<button class="btn xs primary" data-reset-route="${esc(m.id)}">${cd ? '立即解封' : '恢复'}</button>` : ''}
                      ${canProbe ? `<button class="btn xs" data-probe-route="${esc(m.id)}" ${state.probingRoute ? 'disabled' : ''}>${state.probingRoute === m.id ? '探测中…' : '测连通'}</button>` : ''}
                      <span class="switch sm ${m.enabled ? 'on' : ''}" data-toggle-model="${esc(m.id)}"></span>
                    </div>
                  </div>
                `;
              })
              .join('')}
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <div class="toolbar">
      <div class="toolbar-group" style="flex:1;min-width:0">
        ${renderModelViewToggle(state.modelTable)}
        <input class="input" id="agentSearch" style="${compact ? 'width:100%' : 'width:200px'}" placeholder="搜索模型…" value="${esc(state.search)}" />
        <div class="seg ${compact ? 'sm full' : ''}">
          ${[
            ['all', '全部'],
            ['enabled', '已启用'],
            ['free', '免费'],
            ['cooling', '冷却'],
          ]
            .map(([k, lbl]) => `<button class="${state.agentFilter === k ? 'active' : ''}" data-agent-filter="${k}">${lbl}</button>`)
            .join('')}
        </div>
      </div>
      ${
        compact
          ? ''
          : `<div class="toolbar-group">
              <button class="btn xs" id="btnSyncCodexModels" ${state.syncingCodex ? 'disabled' : ''}>${state.syncingCodex ? '同步中…' : '同步 Codex 目录'}</button>
              <button class="btn xs primary" id="btnScanOfmModels" ${state.scanningOfm ? 'disabled' : ''}>${state.scanningOfm ? '扫描中…' : '扫描新免费模型'}</button>
              ${state.modelTable ? `<button class="btn xs ghost" id="btnExpandAllCh">全展开</button>
              <button class="btn xs ghost" id="btnCollapseAllCh">全收起</button>` : ''}
            </div>`
      }
    </div>
    ${renderScanWizard()}
    ${renderFreeApi(config, quotas.freeApi)}
    ${channelsHtml || '<div class="card muted">无匹配子模型</div>'}
  `;
}

/* ==================== Tab 3: Tasks / Routing ==================== */

function renderTasksTab() {
  const { config, timeoutPresets, teamMdPreview } = state.data;
  const compact = isCompactView();
  const sim = getSimOverrides();
  const isSimulating = state.simMode !== 'live';

  const evals = config.tasks.map((task) => evaluateTaskClient(config, task, sim));
  initOpenTasksIfNeeded(evals);

  const statDirect = evals.filter((e) => !e.allBlocked && !e.fallbackTriggered).length;
  const statFallback = evals.filter((e) => e.fallbackTriggered).length;
  const statBlocked = evals.filter((e) => e.allBlocked).length;

  const taskCards = config.tasks
    .map((task, tIdx) => {
      const ev = evals[tIdx];
      const availableToAdd = config.models.filter((m) => !task.chain.includes(m.id));
      const cardClass = ev.allBlocked ? 'is-blocked' : ev.fallbackTriggered ? 'is-fallback' : '';
      const effNode = ev.effectiveIndex >= 0 ? ev.nodes[ev.effectiveIndex] : null;
      const isOpen = state.openTasks.has(task.id);
      const rh = task.routeHints || { keywords: [], fileGlobs: [], attachTypes: [] };
      const hintCount = (rh.keywords?.length || 0) + (rh.fileGlobs?.length || 0) + (rh.attachTypes?.length || 0);
      const isEditingHints = state.editingHintTaskIdx === tIdx;

      const chainHtml = renderRoutePipeline(ev.nodes, {
        taskIndex: tIdx, taskName: task.name, compact, preview: compact && !isOpen, renderLatencyPill,
      });

      if (compact) {
        const dotCls = ev.allBlocked ? 'danger' : ev.fallbackTriggered ? 'warn' : 'ok';
        const effLabel = ev.allBlocked ? '退回单兵' : esc(effNode?.model?.label || effNode?.routeId || '');
        return `
          <div class="task-card ${cardClass} ${isOpen ? '' : 'collapsed'}">
            <div class="task-compact-head" data-toggle-task-card="${esc(task.id)}">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1">
                <span class="chev">▸</span>
                <span class="dot ${dotCls}"></span>
                <strong class="truncate">${esc(task.name)}</strong>
                ${task.isCore ? '<span class="pill info">核</span>' : ''}
              </div>
              <span class="task-compact-route truncate ${ev.allBlocked ? 'danger' : ''}">${effLabel}</span>
              ${isOpen ? '' : chainHtml}
            </div>
            <div class="task-body">
              <div style="display:flex;gap:6px;margin-bottom:8px">
                <select class="select" style="flex:1;min-width:0" data-task-policy="${tIdx}">
                  <option value="inherit" ${(task.budgetPolicy || 'inherit') === 'inherit' ? 'selected' : ''}>跟随全局</option>
                  <option value="free-only" ${task.budgetPolicy === 'free-only' ? 'selected' : ''}>零费用</option>
                  <option value="low-cost" ${task.budgetPolicy === 'low-cost' ? 'selected' : ''}>低倍率</option>
                  <option value="all" ${task.budgetPolicy === 'all' ? 'selected' : ''}>全渠道</option>
                </select>
                <button class="pill pill-btn ${task.isCore ? 'info' : 'muted'}" data-toggle-core="${tIdx}">${task.isCore ? '核心' : '非核心'}</button>
              </div>
              ${isOpen ? chainHtml : ''}
              <div class="chain-add-row">
                <select class="select" id="add-select-${tIdx}">
                  <option value="">+ 追加子模型…</option>
                  ${availableToAdd.map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.costTag)})</option>`).join('')}
                </select>
                <button class="btn xs primary" data-add-chain="${tIdx}">添加</button>
              </div>
            </div>
          </div>
        `;
      }

      return `
        <div class="task-card ${cardClass} ${isOpen ? '' : 'collapsed'}">
          <div class="task-head">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;flex:1;cursor:pointer" data-toggle-task-card="${esc(task.id)}">
              <span class="chev">▸</span>
              <strong style="font-size:13.5px" title="${esc(task.description || '')}">${esc(task.name)}</strong>
              ${
                ev.allBlocked
                  ? '<span class="pill danger">退回单兵</span>'
                  : ev.fallbackTriggered
                    ? `<span class="pill warn">顺延 #${ev.effectiveIndex + 1}</span>`
                    : '<span class="pill ok">首选直达</span>'
              }
              <button class="pill pill-btn ${task.isCore ? 'info' : 'muted'}" data-toggle-core="${tIdx}" title="核心任务免受软上限自动降级">${task.isCore ? '核心' : '非核心'}</button>
              ${ev.softCapDowngraded ? '<span class="pill warn">软上限降级</span>' : ''}
              ${!isOpen && effNode ? `<span class="muted">→ ${esc(effNode.model?.label || effNode.routeId)}</span>` : ''}
            </div>
            <div class="task-head-controls">
              <select class="select" data-task-policy="${tIdx}" title="任务预算策略">
                <option value="inherit" ${(task.budgetPolicy || 'inherit') === 'inherit' ? 'selected' : ''}>跟随全局</option>
                <option value="free-only" ${task.budgetPolicy === 'free-only' ? 'selected' : ''}>锁定零费用</option>
                <option value="low-cost" ${task.budgetPolicy === 'low-cost' ? 'selected' : ''}>锁定低倍率</option>
                <option value="all" ${task.budgetPolicy === 'all' ? 'selected' : ''}>全渠道放行</option>
              </select>
              <select class="select" data-task-preset="${tIdx}" title="超时档位">
                ${Object.entries(timeoutPresets)
                  .map(([k, p]) => `<option value="${k}" ${task.timeoutPreset === k ? 'selected' : ''}>${esc(p.label)} (${p.totalSeconds}s)</option>`)
                  .join('')}
              </select>
              <button class="btn icon xs danger" data-delete-task="${tIdx}" title="删除任务">×</button>
            </div>
          </div>

          <div class="task-body">
            ${
              ev.allBlocked
                ? `<div class="task-alert-danger">
                    <span>无可用子模型，该任务将由 Antigravity 独立执行</span>
                    ${!isSimulating && !config.enabled ? '<button class="btn xs primary" data-quick-enable-task="1">开启总开关</button>' : ''}
                  </div>`
                : ''
            }
            ${chainHtml}
            <div class="chain-add-row">
              <select class="select" id="add-select-${tIdx}" style="max-width:300px">
                <option value="">+ 追加子模型到回退链…</option>
                ${availableToAdd
                  .map((m) => {
                    const act = checkModelActive(config, m, sim);
                    return `<option value="${esc(m.id)}">[${esc(m.channel)}] ${esc(m.label)} (${esc(m.costTag)})${act.active ? '' : ' [过滤]'}</option>`;
                  })
                  .join('')}
              </select>
              <button class="btn xs primary" data-add-chain="${tIdx}">添加</button>
              <button class="btn xs ghost" style="margin-left:auto" data-edit-hints="${tIdx}">${isEditingHints ? '收起触发规则' : `触发规则 (${hintCount})`}</button>
            </div>

            ${
              isEditingHints
                ? `<div class="task-hints-editor">
                    <div class="policy-field">
                      <label for="rhKw-${tIdx}">关键词（逗号分隔）</label>
                      <input class="input" id="rhKw-${tIdx}" value="${esc((rh.keywords || []).join(', '))}" placeholder="单测, pytest" />
                    </div>
                    <div class="policy-field">
                      <label for="rhGlob-${tIdx}">文件 Glob</label>
                      <input class="input" id="rhGlob-${tIdx}" value="${esc((rh.fileGlobs || []).join(', '))}" placeholder="*.test.*, *.spec.*" />
                    </div>
                    <div class="policy-field">
                      <label for="rhAtt-${tIdx}">附件类型</label>
                      <input class="input" id="rhAtt-${tIdx}" value="${esc((rh.attachTypes || []).join(', '))}" placeholder="image, pdf" />
                    </div>
                    <div style="display:flex;align-items:flex-end;justify-content:flex-end">
                      <button class="btn xs primary" data-save-hints="${tIdx}">保存规则</button>
                    </div>
                  </div>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  if (compact) {
    return `
      <div class="dryrun-panel">
        <div class="dryrun-row" style="flex-direction:row;align-items:center">
          <div class="dryrun-stats num">
            <span class="pill ok">直达 ${statDirect}</span>
            ${statFallback > 0 ? `<span class="pill warn">顺延 ${statFallback}</span>` : ''}
            ${statBlocked > 0 ? `<span class="pill danger">空洞 ${statBlocked}</span>` : ''}
          </div>
          <select class="select" id="simModeSelectCompact" style="max-width:130px" title="试运行模拟">
            <option value="live" ${state.simMode === 'live' ? 'selected' : ''}>当前真实</option>
            <option value="free-only" ${state.simMode === 'free-only' ? 'selected' : ''}>模拟零费用</option>
            <option value="low-cost" ${state.simMode === 'low-cost' ? 'selected' : ''}>模拟低倍率</option>
            <option value="soft-cap" ${state.simMode === 'soft-cap' ? 'selected' : ''}>模拟软上限</option>
            <option value="no-codex" ${state.simMode === 'no-codex' ? 'selected' : ''}>模拟关Codex</option>
            <option value="ofm-offline" ${state.simMode === 'ofm-offline' ? 'selected' : ''}>模拟OFM离线</option>
          </select>
        </div>
        ${
          isSimulating
            ? `<div class="dryrun-sim-banner">
                <span>模拟：<strong>${esc(sim.label)}</strong></span>
                <div style="display:flex;gap:4px">
                  ${state.simMode !== 'ofm-offline' && state.simMode !== 'soft-cap' ? '<button class="btn xs primary" id="btnApplySim">应用</button>' : ''}
                  <button class="btn xs" id="btnExitSim">退出</button>
                </div>
              </div>`
            : ''
        }
      </div>
      ${taskCards}
    `;
  }

  return `
    <div class="dryrun-panel">
      <div class="dryrun-row">
        <div class="dryrun-stats num">
          <span class="pill ok">直达 ${statDirect}</span>
          ${statFallback > 0 ? `<span class="pill warn">顺延 ${statFallback}</span>` : ''}
          ${statBlocked > 0 ? `<span class="pill danger">空洞 ${statBlocked}</span>` : '<span class="pill muted">0 空洞</span>'}
        </div>
        <div class="seg sm" title="实时模拟不同策略下的生效落点，不修改配置">
          ${[
            ['live', '真实'],
            ['free-only', '零费用'],
            ['low-cost', '低倍率'],
            ['soft-cap', '软上限'],
            ['no-codex', '关Codex'],
            ['ofm-offline', 'OFM离线'],
          ]
            .map(([k, lbl]) => `<button class="${state.simMode === k ? 'active' : ''}" data-sim-mode="${k}">${lbl}</button>`)
            .join('')}
        </div>
      </div>
      ${
        isSimulating
          ? `<div class="dryrun-sim-banner">
              <span>试运行模拟：<strong>${esc(sim.label)}</strong>（未修改真实配置）</span>
              <div style="display:flex;gap:6px">
                ${state.simMode !== 'ofm-offline' && state.simMode !== 'soft-cap' ? '<button class="btn xs primary" id="btnApplySim">应用配置</button>' : ''}
                <button class="btn xs" id="btnExitSim">退出模拟</button>
              </div>
            </div>`
          : ''
      }
    </div>

    <div class="toolbar">
      <div class="toolbar-group">
        <button class="btn xs primary" id="btnToggleAddTask">${state.addingTask ? '取消' : '+ 新增任务'}</button>
        <button class="btn xs ${state.hintTesterOpen ? 'primary' : ''}" id="btnToggleHintTester">隐式路由分类测试</button>
        <button class="btn xs ${state.showMdPreview ? 'primary' : ''}" id="btnTogglePreview">team.md</button>
      </div>
      <div class="toolbar-group">
        <button class="btn xs ghost" id="btnExpandAllTasks">全展开</button>
        <button class="btn xs ghost" id="btnCollapseAllTasks">全收起</button>
        <button class="btn xs ghost" id="btnResetDefaults">恢复默认</button>
      </div>
    </div>

    ${
      state.hintTesterOpen
        ? `<div class="card hint-tester-card" id="routeHintTester">
            <div class="hint-tester-row">
              <input class="input" id="hintTestInput" style="flex:1;min-width:180px" placeholder="输入需求或文件名测试分流，如：给 auth.test.ts 补单测" value="${esc(state.hintTestPrompt)}" />
              <select class="select" id="hintTestAttach">
                <option value="" ${!state.hintTestAttach ? 'selected' : ''}>无附件</option>
                <option value="image" ${state.hintTestAttach === 'image' ? 'selected' : ''}>图片</option>
                <option value="pdf" ${state.hintTestAttach === 'pdf' ? 'selected' : ''}>PDF</option>
                <option value="spreadsheet" ${state.hintTestAttach === 'spreadsheet' ? 'selected' : ''}>表格</option>
              </select>
              <button class="btn xs primary" id="btnTestRouteHint">测试</button>
            </div>
            ${
              state.hintTestResult
                ? state.hintTestResult.taskId
                  ? `<div class="hint-tester-result">
                      <span class="pill ok">${esc(state.hintTestResult.taskName)}</span>
                      <span class="pill info num">分值 ${state.hintTestResult.score}</span>
                      ${state.hintTestResult.effectiveLabel ? `<span class="pill ok">→ ${esc(state.hintTestResult.effectiveLabel)}</span>` : '<span class="pill danger">无可用模型</span>'}
                    </div>`
                  : '<div class="hint-tester-result"><span class="muted">未命中显式规则，按语义匹配</span></div>'
                : ''
            }
          </div>`
        : ''
    }

    ${
      state.addingTask
        ? `<div class="card" style="margin-bottom:10px">
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <input class="input" id="newTaskName" style="flex:1;min-width:180px" placeholder="任务名称" value="${esc(state.newTaskName)}" />
              <input class="input" id="newTaskDesc" style="flex:1;min-width:160px" placeholder="简短说明（可选）" value="${esc(state.newTaskDesc)}" />
              <select class="select" id="newTaskPreset">
                ${Object.entries(timeoutPresets)
                  .map(([k, p]) => `<option value="${k}" ${state.newTaskPreset === k ? 'selected' : ''}>${esc(p.label)}</option>`)
                  .join('')}
              </select>
              <button class="btn xs primary" id="btnConfirmAddTask">创建</button>
            </div>
          </div>`
        : ''
    }

    ${
      state.showMdPreview
        ? `<div class="card" style="margin-bottom:10px">
            <div class="card-head" style="margin-bottom:4px">
              <strong class="card-title">~/.agents/team.md</strong>
              <span class="muted">自动同步</span>
            </div>
            <pre class="md-preview">${esc(teamMdPreview)}</pre>
          </div>`
        : ''
    }

    ${taskCards}
  `;
}

/* ==================== Tab 4: Arena / Compare ==================== */

function renderArenaPane(arena, sideObj) {
  const side = sideObj.side;
  const isAdopted = arena.adoptedSide === side;
  const isFaster = arena.fasterSide === side;
  const canSendChat = Boolean(state.hostCaps?.message);

  return `
    <div class="arena-pane ${isAdopted ? 'adopted' : ''} ${sideObj.ok ? '' : 'failed'}">
      <div class="card-head" style="margin-bottom:0">
        <div style="display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap">
          <span class="rank-badge ${side === 'A' ? 'first' : ''}">${side}</span>
          <strong class="truncate">${esc(sideObj.label || sideObj.route)}</strong>
          ${sideObj.ok ? '' : `<span class="pill danger">${esc(sideObj.errorCategory || '失败')}</span>`}
          ${isFaster ? '<span class="pill info">更快</span>' : ''}
          ${isAdopted ? '<span class="pill ok">已采纳</span>' : ''}
        </div>
        <span class="muted num">${fmtSec(sideObj.durationMs)} · ${fmtNum(sideObj.chars)}字</span>
      </div>
      ${
        sideObj.ok
          ? `<pre class="arena-output">${esc(sideObj.content || '')}</pre>`
          : `<div class="task-alert-danger" style="margin:0">${esc(sideObj.errorDetail || '调用未返回有效内容')}</div>`
      }
      ${
        sideObj.ok
          ? `<div style="display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap;margin-top:auto">
              <button class="btn xs ${isAdopted ? '' : 'primary'}" data-adopt-arena="${esc(arena.arenaId)}:${side}:0">${isAdopted ? '复制方案' : `采纳 ${side}`}</button>
              ${canSendChat ? `<button class="btn xs primary" data-adopt-arena="${esc(arena.arenaId)}:${side}:1">采纳并交回对话</button>` : ''}
            </div>`
          : ''
      }
    </div>
  `;
}

function renderArenaTab() {
  initArenaRoutesIfNeeded();
  const { config } = state.data;
  const compact = isCompactView();
  const models = (config.models || []).filter(m => m.channel !== 'free-api');
  const history = state.data.arenas || [];
  const arena = state.currentArena;

  const buildModelOptions = (selectedId) =>
    models
      .map((m) => `<option value="${esc(m.id)}" ${m.id === selectedId ? 'selected' : ''}>${esc(m.label)} (${esc(m.costTag)})</option>`)
      .join('');

  return `
    <div class="card ${compact ? 'tight' : ''}" style="margin-bottom:10px" id="arenaLaunchCard">
      <div class="card-head" style="margin-bottom:8px">
        <h3 class="card-title">双路并发赛马</h3>
        <div style="display:flex;gap:4px">
          <button class="btn xs" data-arena-preset="free">免费</button>
          <button class="btn xs" data-arena-preset="cb">CB</button>
          <button class="btn xs" data-arena-preset="pro">Codex/CB</button>
        </div>
      </div>

      <div class="arena-route-row">
        <div class="policy-field">
          ${!compact ? '<label for="arenaRouteA">路线 A</label>' : ''}
          <select class="select" id="arenaRouteA">${buildModelOptions(state.arenaRouteA)}</select>
        </div>
        ${!compact ? '<button class="btn xs" id="btnSwapArenaRoutes" title="互换" style="margin-bottom:2px">⇄</button>' : ''}
        <div class="policy-field">
          ${!compact ? '<label for="arenaRouteB">路线 B</label>' : ''}
          <select class="select" id="arenaRouteB">${buildModelOptions(state.arenaRouteB)}</select>
        </div>
      </div>

      <div style="margin-top:8px">
        <textarea class="json-area" id="arenaPromptArea" style="min-height:${compact ? '60px' : '74px'}" placeholder="输入需要双路对比的问题…">${esc(state.arenaPrompt)}</textarea>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px">
        <select class="select" id="arenaTimeoutSelect" title="单路超时">
          <option value="60" ${Number(state.arenaTimeout) === 60 ? 'selected' : ''}>60s</option>
          <option value="120" ${Number(state.arenaTimeout) === 120 ? 'selected' : ''}>120s</option>
          <option value="180" ${Number(state.arenaTimeout) === 180 ? 'selected' : ''}>180s</option>
        </select>
        <button class="btn xs primary" id="btnRunArena" ${state.arenaRunning ? 'disabled' : ''}>
          ${state.arenaRunning ? '并发推理中…' : '启动双路对比'}
        </button>
      </div>
    </div>

    ${
      history.length > 0
        ? compact
          ? `<div style="margin-bottom:8px">
              <select class="select" id="arenaHistorySelect" style="width:100%">
                <option value="">历史对比记录 (${history.length})…</option>
                ${history
                  .slice(0, 8)
                  .map((h) => `<option value="${esc(h.arenaId)}" ${arena?.arenaId === h.arenaId ? 'selected' : ''}>${esc(h.taskLabel)} · 相似 ${h.similarityPct ?? '--'}%</option>`)
                  .join('')}
              </select>
            </div>`
          : `<div class="arena-history-strip">
              <span class="muted" style="align-self:center">历史：</span>
              ${history
                .slice(0, 6)
                .map((h) => `<button class="btn xs ${arena?.arenaId === h.arenaId ? 'primary' : ''}" data-load-arena="${esc(h.arenaId)}">${esc(h.taskLabel)}${h.adoptedSide ? ` ✓${h.adoptedSide}` : ''}</button>`)
                .join('')}
            </div>`
        : ''
    }

    ${
      arena
        ? compact
          ? `<div class="arena-summary-bar" id="arenaCompareResult">
              <div style="display:flex;align-items:center;gap:6px;min-width:0;flex:1">
                ${arena.fasterSide ? `<span class="pill ok">快:${arena.fasterSide}</span>` : '<span class="pill danger">均败</span>'}
                <span class="pill info num">相似 ${arena.diff?.similarityPct ?? 0}%</span>
              </div>
              <button class="btn xs danger" data-delete-arena="${esc(arena.arenaId)}">删</button>
            </div>
            <div class="seg sm full" style="margin-bottom:8px">
              <button class="${state.arenaNarrowTab === 'A' ? 'active' : ''}" data-arena-narrow-tab="A">方案 A</button>
              <button class="${state.arenaNarrowTab === 'B' ? 'active' : ''}" data-arena-narrow-tab="B">方案 B</button>
              <button class="${state.arenaNarrowTab === 'diff' ? 'active' : ''}" data-arena-narrow-tab="diff">核心差异 Diff</button>
            </div>
            ${
              state.arenaNarrowTab === 'diff'
                ? `<div class="card tight">
                    <div class="arena-diff-box">
                      ${(arena.diff?.diffLines || [])
                        .map((line) => `<div class="diff-line ${line.type}">${esc((line.type === 'a-only' ? '[A] ' : line.type === 'b-only' ? '[B] ' : '    ') + line.text)}</div>`)
                        .join('') || '<div class="muted">无差异文本</div>'}
                    </div>
                  </div>`
                : renderArenaPane(arena, state.arenaNarrowTab === 'A' ? arena.sideA : arena.sideB)
            }`
          : `<div class="arena-summary-bar" id="arenaCompareResult">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <strong>${esc(arena.taskLabel)}</strong>
                ${arena.fasterSide ? `<span class="pill ok num">更快：${arena.fasterSide}${arena.speedDeltaMs > 0 ? ` (-${fmtSec(arena.speedDeltaMs)})` : ''}</span>` : '<span class="pill danger">双路均失败</span>'}
                <span class="pill info num">相似度 ${arena.diff?.similarityPct ?? 0}%</span>
                <span class="pill muted num">独有 A:${arena.diff?.onlyInACount ?? 0} / B:${arena.diff?.onlyInBCount ?? 0}</span>
              </div>
              <div style="display:flex;gap:6px;align-items:center">
                <div class="seg sm">
                  <button class="${state.arenaViewMode === 'split' ? 'active' : ''}" data-arena-view="split">左右分栏</button>
                  <button class="${state.arenaViewMode === 'diff' ? 'active' : ''}" data-arena-view="diff">核心差异 Diff</button>
                </div>
                <button class="btn xs danger" data-delete-arena="${esc(arena.arenaId)}">删</button>
              </div>
            </div>
            ${
              state.arenaViewMode === 'split'
                ? `<div class="arena-split">${renderArenaPane(arena, arena.sideA)}${renderArenaPane(arena, arena.sideB)}</div>`
                : `<div class="card">
                    <div class="card-head" style="margin-bottom:6px">
                      <span class="section-label">蓝 = A 独有 · 琥珀 = B 独有</span>
                      <span class="muted num">相似度 ${arena.diff?.similarityPct ?? 0}%</span>
                    </div>
                    <div class="arena-diff-box">
                      ${(arena.diff?.diffLines || [])
                        .map((line) => `<div class="diff-line ${line.type}">${esc((line.type === 'a-only' ? '[A] ' : line.type === 'b-only' ? '[B] ' : '    ') + line.text)}</div>`)
                        .join('') || '<div class="muted">无差异文本</div>'}
                    </div>
                  </div>`
            }`
        : ''
    }
  `;
}

/* ==================== Tab 5: Health & Policies ==================== */

function renderHealthTab() {
  const compact = isCompactView();
  const routes = Object.entries(state.data.health?.routes || {});
  const rp = state.data.config?.redactionPolicy || { enabled: true, scope: 'all', restoreOnReturn: true, redactPii: false };
  const cp = state.data.config?.contextPolicy || { enabled: true, lightCharThreshold: 32000, sliceTargetChars: 24000, strategy: 'auto' };
  const ep = state.data.config?.envelopePolicy || { enabled: true, mode: 'write-and-complex', enableFileLocks: true };
  const rtp = state.data.config?.routingPolicy || { enableRouteHints: true, enableStickyAvoidance: true, stickyThreshold: 2, stickyTtlMinutes: 240 };
  const activeLocks = state.data.activeLocks || [];
  const stickyList = state.data.stickyAvoidance || [];
  const preview = state.redactPreview;
  const openSec = state.openPolicySection;

  const stickyCatLabels = {
    'context-length-exceeded': '超长',
    'format-error': '格式错',
    'empty-output': '空回包',
  };

  const strategyShort = { auto: '智能', slice: '切片', 'skip-light': '顺延', 'warn-only': '仅告警' };
  const epModeShort = { 'write-and-complex': '写任务', always: '全部', off: '关闭' };

  return `
    <div class="card ${compact ? 'tight' : ''}" style="margin-bottom:10px">
      <div class="card-head" style="margin-bottom:6px">
        <h3 class="card-title">安全与调度策略</h3>
        <span class="muted">点击展开参数</span>
      </div>

      <div class="policy-list">
        ${renderCodexPolicy(openSec === 'codex')}
        <!-- 1. Sticky Avoidance & Route Hints -->
        <div class="policy-row" id="stickyAvoidanceCard">
          <div class="policy-row-head">
            <div class="policy-row-left" data-toggle-policy-sec="routing">
              <span class="chev">${openSec === 'routing' ? '▾' : '▸'}</span>
              <strong>同会话避坑记忆</strong>
              <span class="policy-row-meta muted">${stickyList.length > 0 ? `${stickyList.length} 条屏蔽` : `阈值 ${rtp.stickyThreshold ?? 2} 次`}</span>
            </div>
            <div class="policy-row-right">
              ${stickyList.length > 0 ? '<button class="btn xs ghost" id="btnClearAllSticky">清空</button>' : ''}
              <label class="switch-wrap" id="toggleStickyAvoidance">
                <span class="switch sm ${rtp.enableStickyAvoidance ? 'on' : ''}"></span>
              </label>
            </div>
          </div>
          ${
            openSec === 'routing'
              ? `<div class="policy-row-body">
                  <div class="policy-grid">
                    <div class="policy-field">
                      <label>隐式路由提示</label>
                      <label class="switch-wrap" id="toggleRouteHints" style="padding:4px 0">
                        <span class="switch sm ${rtp.enableRouteHints ? 'on' : ''}"></span>
                        <span class="muted">${rtp.enableRouteHints ? '自动推断' : '仅手动'}</span>
                      </label>
                    </div>
                    <div class="policy-field">
                      <label for="rtpThreshold">触发次数</label>
                      <input class="input" id="rtpThreshold" type="number" min="1" max="5" step="1" value="${esc(rtp.stickyThreshold ?? 2)}" />
                    </div>
                    <div class="policy-field">
                      <label for="rtpTtl">记忆窗口 (分)</label>
                      <input class="input" id="rtpTtl" type="number" min="15" max="1440" step="30" value="${esc(rtp.stickyTtlMinutes ?? 240)}" />
                    </div>
                  </div>
                  <div style="display:flex;justify-content:flex-end;margin-top:8px">
                    <button class="btn xs primary" id="btnSaveRoutingPolicy">保存</button>
                  </div>
                  ${
                    stickyList.length > 0
                      ? `<div class="tbl-wrap" style="margin-top:8px">
                          <table class="tbl">
                            <thead><tr><th>路线</th><th>范围</th><th>原因</th><th>操作</th></tr></thead>
                            <tbody>
                              ${stickyList
                                .map(
                                  (s) => `<tr>
                                  <td class="mono">${esc(s.route)}</td>
                                  <td>${esc(s.taskScope)}</td>
                                  <td>${esc(stickyCatLabels[s.category] || s.category)} (${s.hits})</td>
                                  <td><button class="btn xs" data-clear-sticky="${esc(s.key)}">解除</button></td>
                                </tr>`,
                                )
                                .join('')}
                            </tbody>
                          </table>
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>

        <!-- 2. Task Envelope & File Locks -->
        <div class="policy-row">
          <div class="policy-row-head">
            <div class="policy-row-left" data-toggle-policy-sec="envelope">
              <span class="chev">${openSec === 'envelope' ? '▾' : '▸'}</span>
              <strong>任务信封与文件锁</strong>
              <span class="policy-row-meta muted">${epModeShort[ep.mode] || '写任务'} · 锁${ep.enableFileLocks ? '开' : '关'}${activeLocks.length > 0 ? ` (${activeLocks.length})` : ''}</span>
            </div>
            <div class="policy-row-right">
              <label class="switch-wrap" id="toggleEnvelopePolicy">
                <span class="switch sm ${ep.enabled ? 'on' : ''}"></span>
              </label>
            </div>
          </div>
          ${
            openSec === 'envelope'
              ? `<div class="policy-row-body">
                  <div class="policy-grid">
                    <div class="policy-field">
                      <label for="epMode">信封注入范围</label>
                      <select class="select" id="epMode">
                        <option value="write-and-complex" ${(ep.mode || 'write-and-complex') === 'write-and-complex' ? 'selected' : ''}>写文件 / 显式启用</option>
                        <option value="always" ${ep.mode === 'always' ? 'selected' : ''}>全部任务</option>
                        <option value="off" ${ep.mode === 'off' ? 'selected' : ''}>关闭</option>
                      </select>
                    </div>
                    <div class="policy-field">
                      <label>原子路径锁</label>
                      <label class="switch-wrap" id="toggleFileLocks" style="padding:4px 0">
                        <span class="switch sm ${ep.enableFileLocks ? 'on' : ''}"></span>
                        <span class="muted">${ep.enableFileLocks ? '已开启' : '已关闭'}</span>
                      </label>
                    </div>
                  </div>
                  ${
                    activeLocks.length > 0
                      ? `<div class="muted" style="margin-top:6px">占用锁：${activeLocks.map((l) => `<span class="pill info">${esc(l.filePath)}</span>`).join(' ')}</div>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>

        <!-- 3. Context Slicing -->
        <div class="policy-row">
          <div class="policy-row-head">
            <div class="policy-row-left" data-toggle-policy-sec="context">
              <span class="chev">${openSec === 'context' ? '▾' : '▸'}</span>
              <strong>上下文瘦身</strong>
              <span class="policy-row-meta muted num">${Math.round((cp.lightCharThreshold ?? 32000) / 1000)}K · ${strategyShort[cp.strategy] || '智能'}</span>
            </div>
            <div class="policy-row-right">
              <label class="switch-wrap" id="toggleContextPolicy">
                <span class="switch sm ${cp.enabled ? 'on' : ''}"></span>
              </label>
            </div>
          </div>
          ${
            openSec === 'context'
              ? `<div class="policy-row-body">
                  <div class="policy-grid">
                    <div class="policy-field">
                      <label for="cpThreshold">轻量档字符阈值</label>
                      <input class="input" id="cpThreshold" type="number" min="4000" step="2000" value="${esc(cp.lightCharThreshold ?? 32000)}" />
                    </div>
                    <div class="policy-field">
                      <label for="cpSliceTarget">切片保留字符</label>
                      <input class="input" id="cpSliceTarget" type="number" min="2000" step="2000" value="${esc(cp.sliceTargetChars ?? 24000)}" />
                    </div>
                    <div class="policy-field">
                      <label for="cpStrategy">超限策略</label>
                      <select class="select" id="cpStrategy">
                        <option value="auto" ${(cp.strategy || 'auto') === 'auto' ? 'selected' : ''}>智能（顺延优先）</option>
                        <option value="slice" ${cp.strategy === 'slice' ? 'selected' : ''}>强制结构化切片</option>
                        <option value="skip-light" ${cp.strategy === 'skip-light' ? 'selected' : ''}>仅顺延高上下文</option>
                        <option value="warn-only" ${cp.strategy === 'warn-only' ? 'selected' : ''}>仅告警</option>
                      </select>
                    </div>
                  </div>
                  <div style="display:flex;justify-content:flex-end;margin-top:8px">
                    <button class="btn xs primary" id="btnSaveContextPolicy">保存</button>
                  </div>
                </div>`
              : ''
          }
        </div>

        <!-- 4. Sensitive Data Redaction -->
        <div class="policy-row">
          <div class="policy-row-head">
            <div class="policy-row-left" data-toggle-policy-sec="redaction">
              <span class="chev">${openSec === 'redaction' ? '▾' : '▸'}</span>
              <strong>敏感信息脱敏</strong>
              <span class="policy-row-meta muted">${rp.scope === 'free-public-only' ? '仅免费池' : '全渠道'} · ${rp.restoreOnReturn ? '自动还原' : '不还原'}</span>
            </div>
            <div class="policy-row-right">
              <label class="switch-wrap" id="toggleRedaction">
                <span class="switch sm ${rp.enabled ? 'on' : ''}"></span>
              </label>
            </div>
          </div>
          ${
            openSec === 'redaction'
              ? `<div class="policy-row-body">
                  <div class="policy-grid">
                    <div class="policy-field">
                      <label for="rpScope">生效范围</label>
                      <select class="select" id="rpScope">
                        <option value="all" ${(rp.scope || 'all') === 'all' ? 'selected' : ''}>全部子 Agent</option>
                        <option value="free-public-only" ${rp.scope === 'free-public-only' ? 'selected' : ''}>仅免费 / 公开网关</option>
                      </select>
                    </div>
                    <div class="policy-field">
                      <label>回包自动还原</label>
                      <label class="switch-wrap" id="toggleRestoreReturn" style="padding:4px 0">
                        <span class="switch sm ${rp.restoreOnReturn ? 'on' : ''}"></span>
                        <span class="muted">${rp.restoreOnReturn ? '本地还原' : '保持脱敏'}</span>
                      </label>
                    </div>
                    <div class="policy-field">
                      <label>附加 PII（手机/邮箱）</label>
                      <label class="switch-wrap" id="toggleRedactPii" style="padding:4px 0">
                        <span class="switch sm ${rp.redactPii ? 'on' : ''}"></span>
                        <span class="muted">${rp.redactPii ? '已开启' : '仅密钥'}</span>
                      </label>
                    </div>
                  </div>
                  <div class="profile-io-box" style="margin-top:8px">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
                      <span class="section-label">离线脱敏校验</span>
                      <button class="btn xs primary" id="btnTestRedaction">试跑校验</button>
                    </div>
                    <textarea class="json-area" id="redactSampleArea" style="min-height:56px">${esc(state.redactSample)}</textarea>
                    ${
                      preview
                        ? `<div style="font-size:11.5px;margin-top:4px">
                            <span class="pill ${preview.count > 0 ? 'ok' : 'muted'}">命中 ${preview.count} 处</span>
                            <span class="pill ${preview.roundtripExact ? 'ok' : 'warn'}">${preview.roundtripExact ? '还原一致' : '存在差异'}</span>
                            <pre class="md-preview" style="max-height:96px">${esc(preview.redactedText)}</pre>
                          </div>`
                        : ''
                    }
                  </div>
                </div>`
              : ''
          }
        </div>
      </div>
    </div>

    <div class="card ${compact ? 'tight' : ''}">
      <div class="card-head">
        <h3 class="card-title">熔断与冷却状态</h3>
        ${routes.length > 0 ? '<button class="btn xs primary" id="btnClearAllHealth">全部清除</button>' : ''}
      </div>
      ${
        routes.length === 0
          ? '<div style="display:flex;align-items:center;gap:6px" class="muted"><span class="dot ok"></span><span>所有启用路线健康，无冷却记录</span></div>'
          : compact
            ? `<div class="trace-list">
                ${routes
                  .map(([route]) => {
                    const cd = getCooldown(route);
                    const hs = getHealthScore(route);
                    const shortRoute = route.replace(/^our-free-model\//, '');
                    return `
                      <div class="trace-compact-row">
                        <span class="dot ${cd ? 'warn' : hs?.needsRecheck ? 'danger' : 'ok'}"></span>
                        <span class="mono truncate" style="flex:1">${esc(shortRoute)}</span>
                        ${cd ? `<span class="pill warn num" data-cd-route="${esc(route)}">${fmtCooldownMmSs(cd.remainingSec)}</span>` : hs?.needsRecheck ? '<span class="pill danger">待复检</span>' : '<span class="pill ok">正常</span>'}
                        <button class="btn xs ${cd ? 'primary' : ''}" data-reset-route="${esc(route)}">${cd ? '立即解封' : '清'}</button>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
            : `<div class="tbl-wrap">
                <table class="tbl">
                  <thead><tr><th>路线</th><th>状态</th><th>近10次</th><th>连败</th><th>操作</th></tr></thead>
                  <tbody>
                    ${routes
                      .map(([route, info]) => {
                        const cd = getCooldown(route);
                        const hs = getHealthScore(route);
                        const statusBadge = cd
                          ? `<span class="pill warn num" data-cd-route="${esc(route)}">冷却 ${fmtCooldownMmSs(cd.remainingSec)}</span>`
                          : hs?.needsRecheck
                            ? '<span class="pill danger">待复检</span>'
                            : '<span class="pill ok">正常</span>';
                        return `<tr>
                          <td class="mono">${esc(route)}</td>
                          <td>${statusBadge}</td>
                          <td class="num">${hs && hs.sampleCount > 0 ? `${hs.successRatePct}% (${hs.sampleCount})` : '-'}</td>
                          <td class="num">${info.consecutiveFailures || 0}</td>
                          <td><button class="btn xs ${cd || hs?.needsRecheck ? 'primary' : ''}" data-reset-route="${esc(route)}">${cd ? '立即解封' : hs?.needsRecheck ? '恢复' : '清除'}</button></td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>`
      }
    </div>
  `;
}

function renderCodexPolicy(expanded) {
  const policy = { ...state.data.config.codexPolicy, ...state.codexPolicyDraft };
  const durations = [
    ['firstSeconds', '首事件（秒）', 120],
    ['idleSeconds', '空闲（秒）', 300],
    ['totalSeconds', '总上限（秒）', 900],
  ];
  return `
    <div class="policy-row">
      <div class="policy-row-head">
        <button type="button" class="btn ghost policy-row-left" data-toggle-policy-sec="codex" aria-expanded="${expanded}">
          <span class="chev">${expanded ? '▾' : '▸'}</span>
          <strong>Codex 高级策略</strong>
        </button>
      </div>
      ${expanded ? `<form class="policy-row-body" id="codexPolicyForm">
        <div class="policy-grid">
          <label class="policy-field">思考深度
            <select class="input" name="reasoningEffort">
              ${['low', 'medium', 'high', 'xhigh', 'max'].map((effort) =>
                `<option value="${effort}" ${(policy.reasoningEffort ?? 'high') === effort ? 'selected' : ''}>${effort}</option>`).join('')}
            </select>
          </label>
          ${durations.map(([key, label, defaultValue]) => `
            <label class="policy-field">${label}
              <input class="input" type="number" name="${key}" min="1" max="1800" value="${esc(policy[key] ?? defaultValue)}" required />
            </label>`).join('')}
          <label><input type="checkbox" name="fastMode" ${policy.fastMode ? 'checked' : ''} /> Fast 模式 <span class="muted">开启消耗 2× 额度</span></label>
          <label><input type="checkbox" name="strictNoRepeatOnProgress" ${policy.strictNoRepeatOnProgress !== false ? 'checked' : ''} /> 产生进展后禁止重跑</label>
        </div>
        <div class="policy-actions">
          <button type="submit" class="btn xs primary" id="btnSaveCodexPolicy" ${state.saving ? 'disabled' : ''}>保存 Codex 策略</button>
        </div>
      </form>` : ''}
    </div>
  `;
}

/* ==================== Root Render ==================== */

function render() {
  syncCodexPolling?.();
  const root = document.getElementById('app');
  if (!state.data) {
    root.innerHTML = '<div class="shell"><div class="card muted">正在加载…</div></div>';
    return;
  }

  const compact = isCompactView();
  const { config, summary, quotas } = state.data;
  const coolingTotal = Object.keys(state.data.health?.routes || {}).filter((k) => Boolean(getCooldown(k))).length;
  const liveGwOverrides = quotas.ofm.gatewayOnline === false ? { ofmGatewayOnline: false } : {};
  const liveBlockedCount = config.tasks.filter((t) => evaluateTaskClient(config, t, liveGwOverrides).allBlocked).length;

  const budgetShort = { all: '全渠道', 'free-only': '零费用', 'low-cost': '低倍率' }[config.budgetMode] || config.budgetMode;
  const anomalyCount = liveBlockedCount + coolingTotal;
  const traceCount = (state.data.traces || []).length;
  const profiles = state.data.profiles || [];
  const activeProfileId = config.activeProfileId || '';
  root.setAttribute('data-profile-theme', activeProfileId);
  const offsets = ['.an-scroll', '.an-tabs', '.an-detail pre', '.active-runs-grid'].map(selector => {
    const el = root.querySelector(selector);
    return [selector, el?.scrollLeft || 0, el?.scrollTop || 0];
  });
  const graphScroll = new Map([...root.querySelectorAll('.dag-scroll')].map(el =>
    [el.parentElement.dataset.dagId, [el.scrollLeft, el.scrollTop]]));

  root.innerHTML = `
    <div class="shell ${compact ? 'is-compact is-narrow' : ''}${state.densityOverride === 'detailed' ? ' force-detailed' : ''}">
      <div class="hero">
        <!-- Compact / Sidebar Header -->
        <div class="hero-narrow-bar">
          <div class="hero-narrow-left">
            <label class="switch-wrap" id="masterToggleNarrow" title="一键开关多 Agent 协作">
              <span class="brand-dot ${config.enabled ? '' : 'off'}"></span>
              <span class="switch sm ${config.enabled ? 'on' : ''}"></span>
            </label>
            <button class="pill info pill-btn" id="btnCycleBudgetNarrow" title="点击切换预算模式">${esc(budgetShort)}</button>
            <button class="pill ${config.autoDelegate !== false ? 'ok' : 'muted'} pill-btn" id="btnToggleAutoDelegateNarrow" title="点击切换新对话默认自动派单/仅按需">${config.autoDelegate !== false ? '自动协同' : '仅按需'}</button>
            ${
              anomalyCount > 0
                ? `<button class="pill pill-btn ${liveBlockedCount > 0 ? 'danger' : 'warn'} num" id="btnJumpAnomalyNarrow" title="异常/冷却项">! ${anomalyCount}</button>`
                : ''
            }
          </div>
          <div class="hero-narrow-right">
            ${state.data.hud?.supported ? `<button class="btn xs ${state.data.hud?.running ? 'primary' : 'ghost'}" id="btnToggleHudNarrow" ${state.togglingHud ? 'disabled' : ''} title="开关桌面置顶悬浮窗">浮窗</button>` : ''}
            <button class="btn xs ghost" id="btnRefreshNarrow" ${state.busy ? 'disabled' : ''} title="刷新额度">${state.busy ? '…' : '↻'}</button>
            <button class="btn xs ghost" id="btnNarrowDrawer" title="更多控制">${state.narrowMenuOpen ? '▴' : '▾'}</button>
          </div>
        </div>
        <div class="narrow-drawer ${state.narrowMenuOpen ? 'open' : ''}">
          <select class="select" id="quickProfileSelectNarrow" style="width:100%">
            <option value="">切换场景预设…</option>
            ${profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === activeProfileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button class="btn xs ${state.profileDrawerOpen ? 'primary' : ''}" id="btnProfileDrawerNarrow">预设/备份</button>
            <button class="btn xs ${state.traceDrawerOpen ? 'primary' : ''}" id="btnTraceDrawerNarrow">流水线 (${traceCount})</button>
            ${coolingTotal > 0 ? '<button class="btn xs" id="btnHeaderResetNarrow">清冷却</button>' : ''}
            <button class="btn xs ghost" style="margin-left:auto" id="btnToggleDensityNarrow">详细视图</button>
          </div>
        </div>

        <!-- Global / Detailed Header -->
        <div class="hero-top">
          <div class="brand">
            <span class="brand-dot ${config.enabled ? '' : 'off'}"></span>
            <h1>Nagi Team</h1>
            <span class="ver">v2.5</span>
            <span class="muted num">${summary.activeModels}/${summary.totalModels} 模型 · ${summary.taskCount} 路由</span>
            ${liveBlockedCount > 0 ? `<button class="pill pill-btn danger num" id="jumpBlockedTasks">${liveBlockedCount} 空洞</button>` : ''}
            ${coolingTotal > 0 ? `<span class="pill warn num">冷却 ${coolingTotal}</span>` : ''}
          </div>
          <div class="hero-controls">
            <select class="select profile-select" id="quickProfileSelect" title="场景预设">
              <option value="">场景预设…</option>
              ${profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === activeProfileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
            <div class="seg sm" title="预算过滤">
              ${[
                ['all', '全渠道'],
                ['free-only', '零费用'],
                ['low-cost', '低倍率'],
              ]
                .map(([k, lbl]) => `<button class="${config.budgetMode === k ? 'active' : ''}" data-budget="${k}">${lbl}</button>`)
                .join('')}
            </div>
            <label class="switch-wrap" id="masterToggle" title="多 Agent 协作总开关">
              <span class="master-label">${config.enabled ? '已开启' : '已关闭'}</span>
              <span class="switch ${config.enabled ? 'on' : ''}"></span>
            </label>
          </div>
        </div>

        ${
          !config.enabled
            ? `<div class="banner-off"><span>${esc(COPY.masterOffHint)}</span><button class="btn xs primary" id="btnQuickEnable">开启</button></div>`
            : ''
        }

        <div class="hero-sub">
          <div class="hero-meta muted num">
            快照 ${esc((quotas.collectedAt || '').slice(11, 19))}${state.saving ? ' · 保存中…' : ''}
          </div>
            <div class="hero-actions">
            <button class="btn xs ${config.autoDelegate !== false ? 'primary' : 'ghost'}" id="btnToggleAutoDelegate" title="开启后无需口头要求，新对话达到门槛自动派单；自动同步 AGENTS.md">${config.autoDelegate !== false ? '默认自动: 开' : '默认自动: 关'}</button>
            ${state.data.hud?.supported ? `<button class="btn xs ${state.data.hud?.running ? 'primary' : 'ghost'}" id="btnToggleHud" ${state.togglingHud ? 'disabled' : ''} title="开启/关闭桌面置顶悬浮窗">${state.data.hud?.running ? '浮窗: 开' : '浮窗'}</button>` : ''}
            <button class="btn xs ghost ${state.profileDrawerOpen ? 'primary' : ''}" id="btnProfileDrawer">预设 / 导入</button>
            <button class="btn xs ghost ${state.traceDrawerOpen ? 'primary' : ''}" id="btnTraceDrawer">流水线 (${traceCount})</button>
            <button class="btn xs ghost" id="btnRefresh" ${state.busy ? 'disabled' : ''}>${state.busy ? '刷新中…' : '刷新'}</button>
            ${coolingTotal > 0 ? '<button class="btn xs" id="btnHeaderReset">清冷却</button>' : ''}
            <button class="btn xs ghost" id="btnToggleDensity" title="切换精简/详细界面">${compact ? '详细视图' : '精简视图'}</button>
          </div>
        </div>
      </div>

      ${renderShutdownBanners()}
      ${renderActiveRunsBar()}
      ${renderProfileDrawer()}
      ${renderTraceDrawer()}

      <div class="tabs">
        ${[
          ['quotas', '额度总览', '总览', '', ''],
          ['agents', '子模型', '模型', `${summary.activeModels}`, ''],
          ['tasks', '任务路由', '路由', liveBlockedCount > 0 ? `${liveBlockedCount}` : `${summary.taskCount}`, liveBlockedCount > 0 ? 'danger' : ''],
          ['arena', '双路对比', '对比', '', ''],
          ['health', '防护与策略', '策略', coolingTotal > 0 ? `${coolingTotal}` : '', coolingTotal > 0 ? 'warn' : ''],
        ]
          .map(
            ([id, label, shortLabel, badge, badgeCls]) =>
              `<button class="tab ${state.tab === id ? 'active' : ''}" data-tab="${id}"><span class="tab-long">${label}</span><span class="tab-short">${shortLabel}</span>${badge && (!compact || badgeCls) ? `<span class="count ${badgeCls} num">${badge}</span>` : ''}</button>`,
          )
          .join('')}
      </div>

      <div id="tabBody">
        ${state.tab === 'quotas' ? renderQuotasTab() : ''}
        ${state.tab === 'agents' ? renderAgentsTab() : ''}
        ${state.tab === 'tasks' ? renderTasksTab() : ''}
        ${state.tab === 'arena' ? renderArenaTab() : ''}
        ${state.tab === 'health' ? renderHealthTab() : ''}
      </div>

      <div class="footer-tip">
        <span>${esc(COPY.weakAcceptanceTip)}</span>
        <span class="mono">~/.agents/team-config.json → ~/.agents/team.md</span>
      </div>
    </div>
    <div id="toast" class="toast"></div>
  `;

  bindEvents();
  const ui = state.agentNetwork;
  function changeNetwork(patch) {
    Object.assign(ui, patch);
    render();
  }
  bindAgentNetworkEvents(root, {
    onSelectNode: (id, batchId) => changeNetwork({
      batchId, selectedId: ui.batchId === batchId && ui.selectedId === id ? null : id, evidence: null,
    }),
    onSwitchBatch: batchId => changeNetwork({ batchId, selectedId: null, evidence: null }),
    onFilter: runningOnly => changeNetwork({ runningOnly }),
    onToggleLocks: () => changeNetwork({ locks: !ui.locks }),
    onKillRun: killRun,
    async onLoadEvidence(runId, batchId) {
      const evidence = { runId, text: '正在读取…' };
      changeNetwork({ evidence });
      const parts = [];
      try {
        const payload = { batchId: batchId || runId, includeTicket: true };
        if (batchId) payload.nodeId = runId.slice(batchId.length + 1);
        const result = await invokeServerTool('nagi_runtime_ops', { op: 'get_dag_collab', payload });
        if (result.isError) throw new Error(result.content?.[0]?.text);
        if (result.content?.[1]?.text) parts.push(result.content[1].text);
        if (batchId) parts.push(JSON.stringify(result.structuredContent, null, 2));
      } catch (err) { parts.push('读取工单或协作事件失败：' + err.message); }
      evidence.text = parts.join('\n\n') || '暂无工单';
      if (ui.evidence === evidence) render();
    },
  });
  for (const [selector, x, y] of offsets) root.querySelector(selector)?.scrollTo(x, y);
  requestAnimationFrame(() => drawAgentNetworkEdges(root));
  for (const el of root.querySelectorAll('.dag-scroll')) {
    const offset = graphScroll.get(el.parentElement.dataset.dagId);
    if (offset) el.scrollTo(...offset);
  }
  if (state.matrixModel) positionModelPopover();
}

/* ==================== Event Bindings ==================== */

function cloneConfig() {
  return JSON.parse(JSON.stringify(state.data.config));
}

function bindEvents() {
  const on = (id, ev, fn) => document.getElementById(id)?.addEventListener(ev, fn);

  const toggleMaster = () => {
    const cur = state.data?.config;
    if (!cur) return;
    const activeRuns = state.data?.activeRuns || [];
    if (cur.enabled && activeRuns.length > 0) {
      state.shutdownGuardOpen = true;
      render();
      return;
    }
    const nextEnabled = !cur.enabled;
    state.shutdownGuardOpen = false;
    patchConfig(
      { op: 'set-master-enabled', enabled: nextEnabled },
      (cfg) => { cfg.enabled = nextEnabled; },
      nextEnabled ? '已开启多 Agent 协作' : COPY.masterOffHint,
    );
  };
  on('masterToggle', 'click', toggleMaster);
  on('masterToggleNarrow', 'click', toggleMaster);
  on('btnToggleHud', 'click', toggleDesktopHud);
  on('btnToggleHudNarrow', 'click', toggleDesktopHud);
  on('btnToggleRunsList', 'click', () => {
    state.activeRunsExpanded = state.activeRunsExpanded === false;
    render();
  });
  on('btnKillAllRuns', 'click', killAllRuns);
  on('btnDagHistory', 'click', toggleDagHistory);
  document.querySelectorAll('[data-resume-run]').forEach((btn) =>
    btn.addEventListener('click', () => resumeRun(btn.dataset.resumeRun)),
  );
  on('btnDrainShutdown', 'click', () => execSafeShutdown('drain'));
  on('btnForceShutdown', 'click', () => execSafeShutdown('force-kill'));
  on('btnCancelDrain', 'click', () => execSafeShutdown('cancel-drain'));
  on('btnDismissShutdownGuard', 'click', () => {
    state.shutdownGuardOpen = false;
    render();
  });
  on('btnNarrowDrawer', 'click', () => {
    state.narrowMenuOpen = !state.narrowMenuOpen;
    render();
  });
  on('btnCycleBudgetNarrow', 'click', () => {
    const order = ['all', 'free-only', 'low-cost'];
    const labels = { all: '全渠道', 'free-only': '零费用', 'low-cost': '低倍率' };
    const curMode = state.data?.config?.budgetMode || 'all';
    const next = order[(order.indexOf(curMode) + 1) % order.length];
    patchConfig(
      { op: 'set-budget-mode', budgetMode: next },
      (cfg) => { cfg.budgetMode = next; },
      `预算模式：${labels[next]}`,
    );
  });
  const toggleAutoDelegate = () => {
    const nextAuto = state.data?.config?.autoDelegate === false;
    patchConfig(
      { op: 'set-auto-delegate', autoDelegate: nextAuto },
      (cfg) => { cfg.autoDelegate = nextAuto; },
      nextAuto ? '已开启默认自动协同（已同步 AGENTS.md）' : '已切换为仅按需派单（已同步 AGENTS.md）',
    );
  };
  on('btnToggleAutoDelegate', 'click', toggleAutoDelegate);
  on('btnToggleAutoDelegateNarrow', 'click', toggleAutoDelegate);
  on('btnSyncCodexModels', 'click', async () => {
    state.syncingCodex = true;
    render();
    try {
      const res = await callTool('nagi_registry_ops', { op: 'sync_codex_models', payload: { promoteFlagship: true } });
      const info = res?.structuredContent?.codexSyncInfo;
      toast(`Codex 同步完成 · 新增 ${info?.added?.length || 0} · 提升 ${info?.promotedTasks?.length || 0} 条路线`);
    } catch (err) {
      toast(`同步失败：${err.message || err}`);
    } finally {
      state.syncingCodex = false;
      render();
    }
  });
  on('btnJumpAnomalyNarrow', 'click', () => {
    const liveGw = state.data.quotas.ofm.gatewayOnline === false ? { ofmGatewayOnline: false } : {};
    const hasBlocked = state.data.config.tasks.some((t) => evaluateTaskClient(state.data.config, t, liveGw).allBlocked);
    userSelectedTab = true;
    state.tab = hasBlocked ? 'tasks' : 'health';
    render();
  });
  on('btnToggleDensity', 'click', () => {
    state.densityOverride = isCompactView() ? 'detailed' : 'compact';
    state.openChannels = null;
    state.openTasks = null;
    render();
  });
  on('btnToggleDensityNarrow', 'click', () => {
    state.densityOverride = 'detailed';
    state.narrowMenuOpen = false;
    state.openChannels = null;
    state.openTasks = null;
    render();
  });
  on('btnRefresh', 'click', refreshQuotas);
  on('btnRefreshNarrow', 'click', refreshQuotas);
  on('btnCaptureCb', 'click', () => updateCbAccount('capture_cb_account'));
  on('btnCbCheckin', 'click', () => toggleCheckinPanel());
  on('btnCheckinAll', 'click', () => updateCbAccount('cb_checkin_all', { openBrowser: true }));
  document.querySelectorAll('[data-checkin-slot]').forEach(form => form.addEventListener('submit', event => {
    event.preventDefault();
    const payload = { slotId: form.dataset.checkinSlot, expectedDate: form.dataset.expectedDate };
    for (const field of ['pointsGained', 'officialRemaining']) {
      const input = form.elements.namedItem(field);
      if (input.value !== '') payload[field] = input.valueAsNumber;
    }
    updateCbAccount('cb_checkin_mark', payload);
  }));
  document.querySelectorAll('[data-switch-cb-account]').forEach(btn =>
    btn.addEventListener('click', () => updateCbAccount('switch_cb_account', { slotId: btn.dataset.switchCbAccount })),
  );
  const accountForm = document.getElementById('cbAccountForm');
  const labelInput = document.getElementById('cbLabel');
  document.querySelectorAll('[data-remove-cb-account], [data-rename-cb-account]').forEach(btn => {
    btn.addEventListener('click', () => {
      const remove = Boolean(btn.dataset.removeCbAccount);
      const slotId = btn.dataset.removeCbAccount || btn.dataset.renameCbAccount;
      const account = state.data.quotas.codebuddy.accounts.find(a => a.id === slotId);
      if (!account) return;
      accountForm.dataset.slotId = slotId;
      accountForm.dataset.op = remove ? 'remove_cb_account' : 'rename_cb_account';
      const question = document.getElementById('cbRemoveQuestion');
      question.hidden = !remove;
      question.textContent = remove ? `删除「${account.label}」及其本地快照？` : '';
      labelInput.hidden = labelInput.disabled = remove;
      labelInput.value = account.label;
      const submit = document.getElementById('btnConfirmAccount');
      submit.textContent = remove ? '确认删除' : '保存';
      submit.className = remove ? 'btn xs danger' : 'btn xs primary';
      accountForm.hidden = false;
      if (remove) document.getElementById('btnCancelAccount').focus();
      else labelInput.select();
    });
  });
  on('btnCancelAccount', 'click', () => { accountForm.hidden = true; });
  on('cbAccountForm', 'submit', event => {
    event.preventDefault();
    const { slotId, op } = accountForm.dataset;
    const payload = { slotId };
    if (op === 'rename_cb_account') {
      payload.label = labelInput.value.trim();
      if (!payload.label || Array.from(payload.label).length > 24) return toast('请输入 1 至 24 个字符的账号名称');
    }
    updateCbAccount(op, payload);
  });
  on('btnCalibrateCb', 'click', () => {
    document.getElementById('cbCalibrationForm').hidden = false;
    document.getElementById('cbRemaining').focus();
  });
  on('btnCancelCb', 'click', () => { document.getElementById('cbCalibrationForm').hidden = true; });
  on('cbCalibrationForm', 'submit', (event) => {
    event.preventDefault();
    const officialRemaining = document.getElementById('cbRemaining').valueAsNumber;
    if (!Number.isFinite(officialRemaining) || officialRemaining < 0 || state.saving || inFlightMutations) return;
    const slotId = state.data.quotas.codebuddy.activeSlot ?? undefined;
    enqueueMutation(async () => {
      state.saving = true;
      try {
        await callTool('nagi_config_manage', {
          action: 'calibrate_cb_quota', payload: { officialRemaining, slotId },
        }, { isMutation: true });
      } catch (err) {
        toast(`校准失败：${err.message || err}`);
        return;
      } finally {
        state.saving = false;
      }
      render();
      toast('CodeBuddy 余额已校准');
    });
  });
  on('btnHeaderReset', 'click', () => resetHealth());
  on('btnHeaderResetNarrow', 'click', () => resetHealth());
  on('btnClearAllHealth', 'click', () => resetHealth());
  on('btnTraceDrawer', 'click', () => {
    state.traceDrawerOpen = !state.traceDrawerOpen;
    render();
  });
  on('btnTraceDrawerNarrow', 'click', () => {
    state.traceDrawerOpen = !state.traceDrawerOpen;
    state.narrowMenuOpen = false;
    render();
  });
  on('btnOpenTracesFromOverview', 'click', () => {
    state.traceDrawerOpen = true;
    render();
  });
  on('btnCloseTraceDrawer', 'click', () => {
    state.traceDrawerOpen = false;
    render();
  });
  on('btnProfileDrawer', 'click', () => {
    state.profileDrawerOpen = !state.profileDrawerOpen;
    render();
  });
  on('btnProfileDrawerNarrow', 'click', () => {
    state.profileDrawerOpen = !state.profileDrawerOpen;
    state.narrowMenuOpen = false;
    render();
  });
  on('btnCloseProfileDrawer', 'click', () => {
    state.profileDrawerOpen = false;
    render();
  });
  on('quickProfileSelect', 'change', (e) => {
    if (e.target.value) applyProfile(e.target.value);
  });
  on('quickProfileSelectNarrow', 'change', (e) => {
    if (e.target.value) applyProfile(e.target.value);
  });
  on('newProfileName', 'input', (e) => {
    state.newProfileName = e.target.value;
  });
  on('newProfileDesc', 'input', (e) => {
    state.newProfileDesc = e.target.value;
  });
  on('btnSaveProfile', 'click', saveCurrentAsProfile);
  on('ioJsonArea', 'input', (e) => {
    state.ioJsonText = e.target.value;
  });
  on('btnExportJson', 'click', exportConfigJson);
  on('btnImportJson', 'click', importConfigJson);
  on('btnDownloadJson', 'click', () => {
    try {
      const blob = new Blob([state.ioJsonText], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `nagi-team-config-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch {
      toast('请直接复制文本框内容');
    }
  });
  on('btnQuickEnable', 'click', () => {
    const cfg = cloneConfig();
    cfg.enabled = true;
    persistConfig(cfg, '已开启多 Agent 协作');
  });
  on('jumpBlockedTasks', 'click', () => {
    userSelectedTab = true;
    state.tab = 'tasks';
    render();
  });
  on('btnToggleQuotaPolicyBody', 'click', () => {
    state.quotaPolicyExpanded = !state.quotaPolicyExpanded;
    render();
  });
  on('btnToggleAllTraces', 'click', () => {
    state.showAllTraces = !state.showAllTraces;
    render();
  });

  document.querySelectorAll('[data-apply-profile]').forEach((btn) =>
    btn.addEventListener('click', () => applyProfile(btn.dataset.applyProfile)),
  );
  document.querySelectorAll('[data-delete-profile]').forEach((btn) =>
    btn.addEventListener('click', () => deleteProfile(btn.dataset.deleteProfile)),
  );
  document.querySelectorAll('[data-kill-run]').forEach((btn) =>
    btn.addEventListener('click', () => killRun(btn.dataset.killRun)),
  );
  document.querySelectorAll('[data-budget]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const cfg = cloneConfig();
      cfg.budgetMode = btn.dataset.budget;
      persistConfig(cfg, `预算模式：${btn.textContent}`);
    }),
  );
  document.querySelectorAll('[data-tab]').forEach((btn) =>
    btn.addEventListener('click', () => {
      userSelectedTab = true;
      state.tab = btn.dataset.tab;
      render();
    }),
  );

  // Quota Policy
  on('toggleQuotaPolicy', 'click', () => {
    const cfg = cloneConfig();
    cfg.quotaPolicy = cfg.quotaPolicy || {
      enabled: true,
      dailyCreditsCap: 50,
      weeklyCreditsCap: 200,
      codexMinRemainingPct: 15,
      downgradeTarget: 'free-only',
    };
    cfg.quotaPolicy.enabled = !cfg.quotaPolicy.enabled;
    persistConfig(cfg, `软上限自动降级已${cfg.quotaPolicy.enabled ? '开启' : '关闭'}`);
  });
  on('btnSaveQuotaPolicy', 'click', () => {
    const cfg = cloneConfig();
    const daily = Math.max(0, Number(document.getElementById('qpDaily')?.value || 0));
    const weekly = Math.max(0, Number(document.getElementById('qpWeekly')?.value || 0));
    const codexPct = Math.min(100, Math.max(0, Number(document.getElementById('qpCodexPct')?.value || 0)));
    const target = document.getElementById('qpTarget')?.value === 'low-cost' ? 'low-cost' : 'free-only';
    cfg.quotaPolicy = {
      enabled: cfg.quotaPolicy?.enabled ?? true,
      dailyCreditsCap: Number.isFinite(daily) ? daily : 50,
      weeklyCreditsCap: Number.isFinite(weekly) ? weekly : 200,
      codexMinRemainingPct: Number.isFinite(codexPct) ? codexPct : 15,
      downgradeTarget: target,
    };
    persistConfig(cfg, '已保存软上限规则');
  });

  // Agents Tab
  bindModelMatrix(state, render);
  on('agentSearch', 'input', (e) => {
    state.matrixModel = null;
    state.search = e.target.value;
    render();
    const el = document.getElementById('agentSearch');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });
  document.querySelectorAll('[data-agent-filter]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.agentFilter = btn.dataset.agentFilter;
      state.matrixModel = null;
      render();
    }),
  );
  document.querySelectorAll('[data-accordion-channel]').forEach((hdr) =>
    hdr.addEventListener('click', (e) => {
      if (e.target.closest('[data-toggle-channel]')) return;
      initOpenChannelsIfNeeded();
      const chId = hdr.dataset.accordionChannel;
      if (state.openChannels.has(chId)) state.openChannels.delete(chId);
      else state.openChannels.add(chId);
      render();
    }),
  );
  document.querySelectorAll('[data-expand-model]').forEach((el) =>
    el.addEventListener('click', () => {
      const id = el.dataset.expandModel;
      state.expandedModelId = state.expandedModelId === id ? null : id;
      render();
    }),
  );
  on('btnExpandAllCh', 'click', () => {
    state.openChannels = new Set(Object.keys(state.data.config.channels || {}));
    render();
  });
  on('btnCollapseAllCh', 'click', () => {
    state.openChannels = new Set();
    render();
  });
  on('btnScanOfmModels', 'click', runOfmScan);
  on('btnRescanOfm', 'click', runOfmScan);
  on('btnCloseScanWizard', 'click', () => {
    state.scanWizardOpen = false;
    render();
  });
  on('btnApplyScanned', 'click', applySelectedScanModels);
  document.querySelectorAll('[data-scan-check]').forEach((cb) =>
    cb.addEventListener('change', () => {
      const id = cb.dataset.scanCheck;
      if (cb.checked) state.scanSelectedIds.add(id);
      else state.scanSelectedIds.delete(id);
      render();
    }),
  );
  document.querySelectorAll('[data-free-api-provider]').forEach(btn => btn.addEventListener('click', () => {
    const providerId = btn.dataset.freeApiProvider;
    const enabled = btn.getAttribute('aria-checked') !== 'true';
    patchConfig({ op: 'set-free-api-enabled', providerId, enabled }, cfg => {
      cfg.freeApiProviders.find(p => p.id === providerId).enabled = enabled;
    });
  }));
  document.querySelectorAll('[data-toggle-channel]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const chId = el.dataset.toggleChannel;
      const cur = state.data?.config?.channels?.[chId];
      if (!cur) return;
      const nextEnabled = !cur.enabled;
      patchConfig(
        { op: 'set-channel-enabled', channelId: chId, enabled: nextEnabled },
        (cfg) => { if (cfg.channels?.[chId]) cfg.channels[chId].enabled = nextEnabled; },
        `${cur.label} 已${nextEnabled ? '开启' : '关闭'}`,
      );
    }),
  );
  document.querySelectorAll('[data-toggle-model]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const mId = el.dataset.toggleModel;
      const cur = (state.data?.config?.models || []).find((m) => m.id === mId);
      if (!cur) return;
      const nextEnabled = !cur.enabled;
      patchConfig(
        { op: 'set-model-enabled', modelId: mId, enabled: nextEnabled },
        (cfg) => {
          const t = (cfg.models || []).find((m) => m.id === mId);
          if (t) t.enabled = nextEnabled;
        },
        `${cur.label} 已${nextEnabled ? '开启' : '关闭'}`,
      );
    }),
  );
  document.querySelectorAll('[data-reset-route]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (btn.dataset.resetRoute?.trim()) resetHealth(btn.dataset.resetRoute);
    }),
  );
  document.querySelectorAll('[data-probe-route]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      probeModel(btn.dataset.probeRoute);
    }),
  );

  // Tasks Tab
  document.querySelectorAll('[data-sim-mode]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.simMode = btn.dataset.simMode;
      render();
    }),
  );
  on('simModeSelectCompact', 'change', (e) => {
    state.simMode = e.target.value;
    render();
  });
  on('btnExitSim', 'click', () => {
    state.simMode = 'live';
    render();
  });
  on('btnApplySim', 'click', () => {
    const cfg = cloneConfig();
    if (state.simMode === 'free-only' || state.simMode === 'low-cost') cfg.budgetMode = state.simMode;
    else if (state.simMode === 'no-codex') cfg.channels.codex.enabled = false;
    state.simMode = 'live';
    persistConfig(cfg, '已应用模拟条件');
  });
  document.querySelectorAll('[data-quick-enable-task]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const cfg = cloneConfig();
      cfg.enabled = true;
      persistConfig(cfg, '已开启多 Agent 协作');
    }),
  );
  document.querySelectorAll('[data-toggle-task-card]').forEach((hdr) =>
    hdr.addEventListener('click', (e) => {
      if (e.target.closest('button, select')) return;
      initOpenTasksIfNeeded();
      const tid = hdr.dataset.toggleTaskCard;
      if (state.openTasks.has(tid)) state.openTasks.delete(tid);
      else state.openTasks.add(tid);
      render();
    }),
  );
  on('btnExpandAllTasks', 'click', () => {
    state.openTasks = new Set((state.data.config.tasks || []).map((t) => t.id));
    render();
  });
  on('btnCollapseAllTasks', 'click', () => {
    state.openTasks = new Set();
    render();
  });
  on('btnTogglePreview', 'click', () => {
    state.showMdPreview = !state.showMdPreview;
    render();
  });
  on('btnToggleAddTask', 'click', () => {
    state.addingTask = !state.addingTask;
    render();
  });
  on('btnToggleHintTester', 'click', () => {
    state.hintTesterOpen = !state.hintTesterOpen;
    render();
  });
  on('newTaskName', 'input', (e) => {
    state.newTaskName = e.target.value;
  });
  on('newTaskDesc', 'input', (e) => {
    state.newTaskDesc = e.target.value;
  });
  on('newTaskPreset', 'change', (e) => {
    state.newTaskPreset = e.target.value;
  });
  on('btnConfirmAddTask', 'click', () => {
    const name = state.newTaskName.trim();
    if (!name) {
      toast('请输入任务名称');
      return;
    }
    const cfg = cloneConfig();
    const preset = state.data.timeoutPresets[state.newTaskPreset] || state.data.timeoutPresets.coding;
    const newId = `custom-${Date.now()}`;
    cfg.tasks.push({
      id: newId,
      name,
      description: state.newTaskDesc.trim() || '自定义任务路由',
      timeoutPreset: state.newTaskPreset,
      timeouts: { ...preset },
      chain: ['codebuddy/hy4flash-free'],
    });
    state.addingTask = false;
    state.newTaskName = '';
    state.newTaskDesc = '';
    if (state.openTasks) state.openTasks.add(newId);
    persistConfig(cfg, `已新增：${name}`);
  });
  on('btnResetDefaults', 'click', async () => {
    try {
      const res = await callTool('nagi_config_manage', { action: 'reset_defaults', payload: {} });
      if (!res?.structuredContent?.shutdownBlocked) {
        state.codexPolicyDraft = {};
        toast('已恢复默认配置');
      }
      render();
    } catch (err) {
      toast(`恢复失败：${err.message || err}`);
    }
  });
  on('hintTestInput', 'input', (e) => {
    state.hintTestPrompt = e.target.value;
  });
  on('hintTestAttach', 'change', (e) => {
    state.hintTestAttach = e.target.value;
  });
  on('btnTestRouteHint', 'click', async () => {
    try {
      const res = await invokeServerTool('nagi_config_manage', {
        action: 'test_route_hint',
        payload: {
          prompt: state.hintTestPrompt,
          attachments: state.hintTestAttach ? [state.hintTestAttach] : [],
        },
      });
      state.hintTestResult = res?.structuredContent || null;
      render();
    } catch (err) {
      toast(`测试失败：${err.message || err}`);
    }
  });
  document.querySelectorAll('[data-edit-hints]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.editHints);
      state.editingHintTaskIdx = state.editingHintTaskIdx === idx ? null : idx;
      render();
    }),
  );
  document.querySelectorAll('[data-save-hints]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.saveHints);
      const splitCsv = (id) =>
        String(document.getElementById(id)?.value || '')
          .split(/[,，、;\n]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      const cfg = cloneConfig();
      cfg.tasks[idx].routeHints = {
        keywords: splitCsv(`rhKw-${idx}`),
        fileGlobs: splitCsv(`rhGlob-${idx}`),
        attachTypes: splitCsv(`rhAtt-${idx}`),
      };
      state.editingHintTaskIdx = null;
      persistConfig(cfg, '已保存触发规则');
    }),
  );
  document.querySelectorAll('[data-task-policy]').forEach((sel) =>
    sel.addEventListener('change', () => {
      const tIdx = Number(sel.dataset.taskPolicy);
      const cfg = cloneConfig();
      cfg.tasks[tIdx].budgetPolicy = sel.value;
      persistConfig(cfg, '已更新任务策略');
    }),
  );
  document.querySelectorAll('[data-toggle-core]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const tIdx = Number(btn.dataset.toggleCore);
      const cfg = cloneConfig();
      cfg.tasks[tIdx].isCore = !cfg.tasks[tIdx].isCore;
      persistConfig(cfg, cfg.tasks[tIdx].isCore ? '已设为核心任务' : '已设为非核心任务');
    }),
  );
  document.querySelectorAll('[data-task-preset]').forEach((sel) =>
    sel.addEventListener('change', () => {
      const tIdx = Number(sel.dataset.taskPreset);
      const cfg = cloneConfig();
      const preset = state.data.timeoutPresets[sel.value];
      if (!preset) return;
      cfg.tasks[tIdx].timeoutPreset = sel.value;
      cfg.tasks[tIdx].timeouts = { ...preset };
      persistConfig(cfg, '已更新超时档位');
    }),
  );
  document.querySelectorAll('[data-delete-task]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const tIdx = Number(btn.dataset.deleteTask);
      const cfg = cloneConfig();
      const removed = cfg.tasks.splice(tIdx, 1)[0];
      persistConfig(cfg, `已删除：${removed?.name || ''}`);
    }),
  );
  document.querySelectorAll('[data-move-top]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const [tIdx, cIdx] = btn.dataset.moveTop.split(':').map(Number);
      if (cIdx <= 0) return;
      const cfg = cloneConfig();
      const chain = cfg.tasks[tIdx].chain;
      const [item] = chain.splice(cIdx, 1);
      chain.unshift(item);
      persistConfig(cfg, '已置顶为 #1');
    }),
  );
  document.querySelectorAll('[data-move-up]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const [tIdx, cIdx] = btn.dataset.moveUp.split(':').map(Number);
      if (cIdx <= 0) return;
      const cfg = cloneConfig();
      const chain = cfg.tasks[tIdx].chain;
      [chain[cIdx - 1], chain[cIdx]] = [chain[cIdx], chain[cIdx - 1]];
      persistConfig(cfg, '已调高优先级');
    }),
  );
  document.querySelectorAll('[data-move-down]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const [tIdx, cIdx] = btn.dataset.moveDown.split(':').map(Number);
      const cfg = cloneConfig();
      const chain = cfg.tasks[tIdx].chain;
      if (cIdx >= chain.length - 1) return;
      [chain[cIdx], chain[cIdx + 1]] = [chain[cIdx + 1], chain[cIdx]];
      persistConfig(cfg, '已调低优先级');
    }),
  );
  document.querySelectorAll('[data-remove-chain]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const [tIdx, cIdx] = btn.dataset.removeChain.split(':').map(Number);
      const cfg = cloneConfig();
      cfg.tasks[tIdx].chain.splice(cIdx, 1);
      persistConfig(cfg, '已移出链路');
    }),
  );
  document.querySelectorAll('[data-add-chain]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const tIdx = Number(btn.dataset.addChain);
      const sel = document.getElementById(`add-select-${tIdx}`);
      const val = sel?.value;
      if (!val) {
        toast('请先选择模型');
        return;
      }
      const cfg = cloneConfig();
      if (cfg.tasks[tIdx].chain.includes(val)) return;
      cfg.tasks[tIdx].chain.push(val);
      persistConfig(cfg, '已追加到链路');
    }),
  );

  // Drag & Drop inside task chain
  document.querySelectorAll('[data-drag-task]').forEach((item) => {
    item.addEventListener('dragstart', (e) => {
      state.drag = { taskIdx: Number(item.dataset.dragTask), fromIdx: Number(item.dataset.dragIdx) };
      item.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    item.addEventListener('dragend', () => {
      item.classList.remove('dragging');
      document.querySelectorAll('.drag-over').forEach((el) => el.classList.remove('drag-over'));
      state.drag = null;
    });
    item.addEventListener('dragover', (e) => {
      if (!state.drag || state.drag.taskIdx !== Number(item.dataset.dragTask)) return;
      e.preventDefault();
      item.classList.add('drag-over');
    });
    item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
    item.addEventListener('drop', (e) => {
      e.preventDefault();
      item.classList.remove('drag-over');
      if (!state.drag) return;
      const toTask = Number(item.dataset.dragTask);
      const toIdx = Number(item.dataset.dragIdx);
      if (toTask !== state.drag.taskIdx || toIdx === state.drag.fromIdx) return;
      const cfg = cloneConfig();
      const chain = cfg.tasks[toTask].chain;
      const [moved] = chain.splice(state.drag.fromIdx, 1);
      chain.splice(toIdx, 0, moved);
      persistConfig(cfg, '已更新优先级');
    });
  });

  // Arena Tab
  on('arenaRouteA', 'change', (e) => {
    state.arenaRouteA = e.target.value;
  });
  on('arenaRouteB', 'change', (e) => {
    state.arenaRouteB = e.target.value;
  });
  on('arenaPromptArea', 'input', (e) => {
    state.arenaPrompt = e.target.value;
  });
  on('arenaTimeoutSelect', 'change', (e) => {
    state.arenaTimeout = Number(e.target.value) || 120;
  });
  on('btnSwapArenaRoutes', 'click', () => {
    [state.arenaRouteA, state.arenaRouteB] = [state.arenaRouteB, state.arenaRouteA];
    render();
  });
  on('btnRunArena', 'click', runArenaCompare);
  on('arenaHistorySelect', 'change', (e) => {
    if (e.target.value) loadArenaById(e.target.value);
  });
  document.querySelectorAll('[data-arena-preset]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const p = btn.dataset.arenaPreset;
      if (p === 'free') {
        state.arenaRouteA = 'our-free-model/meta/muse-ember-1.1:free';
        state.arenaRouteB = 'our-free-model/nvidia/nemotron-3.5-lightning:free';
      } else if (p === 'cb') {
        state.arenaRouteA = 'codebuddy/mimo-v2.6-pro';
        state.arenaRouteB = 'codebuddy/deepseek-v4.1-flash';
      } else if (p === 'pro') {
        state.arenaRouteA = 'codex/gpt-6.2-sol';
        state.arenaRouteB = 'codebuddy/minimax-m4';
      }
      render();
    }),
  );
  document.querySelectorAll('[data-load-arena]').forEach((btn) =>
    btn.addEventListener('click', () => loadArenaById(btn.dataset.loadArena)),
  );
  document.querySelectorAll('[data-arena-view]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.arenaViewMode = btn.dataset.arenaView;
      render();
    }),
  );
  document.querySelectorAll('[data-arena-narrow-tab]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.arenaNarrowTab = btn.dataset.arenaNarrowTab;
      render();
    }),
  );
  document.querySelectorAll('[data-adopt-arena]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const [arenaId, side, sendFlag] = btn.dataset.adoptArena.split(':');
      adoptArenaSide(arenaId, side, sendFlag === '1');
    }),
  );
  document.querySelectorAll('[data-delete-arena]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await callTool('nagi_arena_ops', { op: 'delete', payload: { arenaId: btn.dataset.deleteArena } });
        state.currentArena = null;
        toast('已删除记录');
        render();
      } catch (err) {
        toast(`删除失败：${err.message || err}`);
      }
    }),
  );

  // Health / Policies Accordion
  on('codexPolicyForm', 'input', (event) => {
    const field = event.target;
    state.codexPolicyDraft[field.name] = field.type === 'checkbox' ? field.checked : field.value;
  });
  on('codexPolicyForm', 'submit', async (event) => {
    event.preventDefault();
    const fields = event.currentTarget.elements;
    const cfg = cloneConfig();
    cfg.codexPolicy = {
      ...cfg.codexPolicy,
      reasoningEffort: fields.reasoningEffort.value,
      fastMode: fields.fastMode.checked,
      firstSeconds: fields.firstSeconds.valueAsNumber,
      idleSeconds: fields.idleSeconds.valueAsNumber,
      totalSeconds: fields.totalSeconds.valueAsNumber,
      strictNoRepeatOnProgress: fields.strictNoRepeatOnProgress.checked,
    };
    if (await persistConfig(cfg, '已保存 Codex 策略')) {
      state.codexPolicyDraft = {};
      render();
    }
  });
  document.querySelectorAll('[data-toggle-policy-sec]').forEach((el) =>
    el.addEventListener('click', () => {
      const sec = el.dataset.togglePolicySec;
      state.openPolicySection = state.openPolicySection === sec ? null : sec;
      render();
    }),
  );

  const updateEnvelope = (mutator, msg) => {
    const cfg = cloneConfig();
    cfg.envelopePolicy = cfg.envelopePolicy || { enabled: true, mode: 'write-and-complex', enableFileLocks: true };
    mutator(cfg.envelopePolicy);
    persistConfig(cfg, msg);
  };
  on('toggleEnvelopePolicy', 'click', () => updateEnvelope((ep) => { ep.enabled = !ep.enabled; }, '已更新任务信封'));
  on('epMode', 'change', (e) => updateEnvelope((ep) => { ep.mode = e.target.value; }, '已更新注入策略'));
  on('toggleFileLocks', 'click', () => updateEnvelope((ep) => { ep.enableFileLocks = !ep.enableFileLocks; }, '已更新文件锁'));

  on('toggleStickyAvoidance', 'click', () => {
    const cfg = cloneConfig();
    cfg.routingPolicy = cfg.routingPolicy || { enableRouteHints: true, enableStickyAvoidance: true, stickyThreshold: 2, stickyTtlMinutes: 240 };
    cfg.routingPolicy.enableStickyAvoidance = !cfg.routingPolicy.enableStickyAvoidance;
    persistConfig(cfg, `同会话避坑已${cfg.routingPolicy.enableStickyAvoidance ? '开启' : '关闭'}`);
  });
  on('toggleRouteHints', 'click', () => {
    const cfg = cloneConfig();
    cfg.routingPolicy = cfg.routingPolicy || { enableRouteHints: true, enableStickyAvoidance: true, stickyThreshold: 2, stickyTtlMinutes: 240 };
    cfg.routingPolicy.enableRouteHints = !cfg.routingPolicy.enableRouteHints;
    persistConfig(cfg, `隐式路由提示已${cfg.routingPolicy.enableRouteHints ? '开启' : '关闭'}`);
  });
  on('btnSaveRoutingPolicy', 'click', () => {
    const cfg = cloneConfig();
    const thr = Math.min(5, Math.max(1, Number(document.getElementById('rtpThreshold')?.value || 2)));
    const ttl = Math.min(1440, Math.max(15, Number(document.getElementById('rtpTtl')?.value || 240)));
    cfg.routingPolicy = {
      enableRouteHints: cfg.routingPolicy?.enableRouteHints ?? true,
      enableStickyAvoidance: cfg.routingPolicy?.enableStickyAvoidance ?? true,
      stickyThreshold: Number.isFinite(thr) ? thr : 2,
      stickyTtlMinutes: Number.isFinite(ttl) ? ttl : 240,
    };
    persistConfig(cfg, '已保存避坑规则');
  });
  on('btnClearAllSticky', 'click', async () => {
    try {
      await callTool('nagi_registry_ops', { op: 'clear_sticky_avoidance', payload: { all: true } });
      toast('已清空避坑记录');
      render();
    } catch (err) {
      toast(`清除失败：${err.message || err}`);
    }
  });
  document.querySelectorAll('[data-clear-sticky]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await callTool('nagi_registry_ops', { op: 'clear_sticky_avoidance', payload: { key: btn.dataset.clearSticky } });
        toast('已解除避坑');
        render();
      } catch (err) {
        toast(`解除失败：${err.message || err}`);
      }
    }),
  );

  on('toggleContextPolicy', 'click', () => {
    const cfg = cloneConfig();
    cfg.contextPolicy = cfg.contextPolicy || { enabled: true, lightCharThreshold: 32000, sliceTargetChars: 24000, strategy: 'auto' };
    cfg.contextPolicy.enabled = !cfg.contextPolicy.enabled;
    persistConfig(cfg, `上下文瘦身已${cfg.contextPolicy.enabled ? '开启' : '关闭'}`);
  });
  on('btnSaveContextPolicy', 'click', () => {
    const cfg = cloneConfig();
    const threshold = Math.max(4000, Number(document.getElementById('cpThreshold')?.value || 32000));
    const sliceTarget = Math.max(2000, Number(document.getElementById('cpSliceTarget')?.value || 24000));
    const strategy = document.getElementById('cpStrategy')?.value || 'auto';
    cfg.contextPolicy = {
      enabled: cfg.contextPolicy?.enabled ?? true,
      lightCharThreshold: Number.isFinite(threshold) ? threshold : 32000,
      sliceTargetChars: Math.min(Number.isFinite(sliceTarget) ? sliceTarget : 24000, threshold),
      strategy,
    };
    persistConfig(cfg, '已保存上下文规则');
  });

  const updateRedaction = (mutator, msg) => {
    const cfg = cloneConfig();
    cfg.redactionPolicy = cfg.redactionPolicy || { enabled: true, scope: 'all', restoreOnReturn: true, redactPii: false };
    mutator(cfg.redactionPolicy);
    persistConfig(cfg, msg);
  };
  on('toggleRedaction', 'click', () => updateRedaction((rp) => { rp.enabled = !rp.enabled; }, '已切换脱敏网关'));
  on('rpScope', 'change', (e) => updateRedaction((rp) => { rp.scope = e.target.value; }, '已更新脱敏范围'));
  on('toggleRestoreReturn', 'click', () => updateRedaction((rp) => { rp.restoreOnReturn = !rp.restoreOnReturn; }, '已更新回包还原'));
  on('toggleRedactPii', 'click', () => updateRedaction((rp) => { rp.redactPii = !rp.redactPii; }, '已更新 PII 脱敏'));
  on('redactSampleArea', 'input', (e) => {
    state.redactSample = e.target.value;
  });
  on('btnTestRedaction', 'click', async () => {
    try {
      const rp = state.data.config?.redactionPolicy || {};
      const res = await invokeServerTool('nagi_config_manage', {
        action: 'test_redaction',
        payload: { sampleText: state.redactSample, redactPii: Boolean(rp.redactPii) },
      });
      state.redactPreview = res?.structuredContent || null;
      toast(`命中 ${state.redactPreview?.count ?? 0} 处`);
      render();
    } catch (err) {
      toast(`试跑失败：${err.message || err}`);
    }
  });
}

/* ==================== Lifecycle & Boot ==================== */

app.ontoolinput = () => {
  if (activeBridgeMode !== 'mcp-app') return;
  if (!state.data) render();
};
app.ontoolresult = (result) => {
  if (activeBridgeMode !== 'mcp-app') return;
  if (result?.structuredContent && applyServerState(result.structuredContent, { isMutation: false })) {
    applyInitialTabOnce(result.structuredContent.initialTab);
    render();
  }
};
app.onhostcontextchanged = (ctx) => {
  if (activeBridgeMode !== 'mcp-app') return;
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  const onPointerDown = (e) => {
    if (state.matrixModel && !e.target.closest('.model-popover,[data-matrix-model]')) closeModelPopover(state);
  };
  const onKeyDown = (e) => {
    if (state.matrixModel && e.key === 'Escape') closeModelPopover(state);
  };
  const onScroll = () => { if (state.matrixModel) positionModelPopover(); };
  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', positionModelPopover);
  const updateWidthMode = () => {
    const w = document.documentElement?.clientWidth || window.innerWidth;
    const nextNarrow = w < COMPACT_BREAKPOINT;
    if (nextNarrow !== state.isNarrow) {
      state.isNarrow = nextNarrow;
      if (!state.densityOverride) {
        state.openChannels = null;
        state.openTasks = null;
      }
      render();
    }
  };
  window.addEventListener('resize', updateWidthMode);
  let widthObserver = null;
  if (typeof ResizeObserver !== 'undefined' && document.body) {
    widthObserver = new ResizeObserver(updateWidthMode);
    widthObserver.observe(document.body);
  }

  // Only check the small live snapshot between normal run polls.
  let checkingCodex = false;
  let panelDisposed = false;
  let codexPollGen = 0;
  const editingBalance = () => document.querySelector('#cbCalibrationForm:not([hidden]), #cbAccountForm:not([hidden]), #cbCheckinPanel:not([hidden])');
  let codexQuotaTimer = null;
  const hasCodexCard = () => !panelDisposed && state.tab === 'quotas' &&
    String(state.data?.config?.masterChannel || 'antigravity').trim().toLowerCase() !== 'codex' &&
    Boolean(state.data?.quotas?.codex);
  const canRefreshQuota = () => hasCodexCard() && !document.hidden && !inFlightMutations && !state.busy &&
    !editingBalance() && !document.activeElement?.matches('input,select,textarea');
  const pollCodex = async () => {
    const cx = state.data?.quotas?.codex;
    if (!cx?.primaryWindow || !cx.secondaryWindow || checkingCodex || activeBridgeMode === 'disconnected' || !canRefreshQuota()) return;
    const myGen = codexPollGen;
    checkingCodex = true;
    try {
      const res = await invokeServerTool('nagi_runtime_ops', {
        op: 'poll_runs',
        payload: {
          codexOnly: true, since: cx.lastSnapshotAt,
          five: cx.primaryWindow.remainingPercent, week: cx.secondaryWindow.remainingPercent,
          limitReached: Boolean(cx.lastLimitError),
        },
      });
      const update = res?.structuredContent;
      if (!panelDisposed && myGen === codexPollGen && update?.codex && state.data?.quotas?.codex === cx && canRefreshQuota()) {
        state.data.quotas.codex = update.codex;
        state.data.quotaState = update.quotaState;
        render();
      }
    } catch {
      // Retry at the next visible tick.
    } finally {
      checkingCodex = false;
    }
  };
  syncCodexPolling = () => {
    if (hasCodexCard()) {
      codexQuotaTimer ??= setInterval(pollCodex, 450);
    } else if (codexQuotaTimer != null) {
      codexPollGen += 1;
      clearInterval(codexQuotaTimer);
      codexQuotaTimer = null;
    }
  };

  // Live 1s ticker: fast 3s polling while active/draining, lightweight 15s discovery polling when idle & visible
  let pollTicks = 0;
  let idleTicks = 0;
  let inFlightPoll = false;
  const mainPollTimer = setInterval(async () => {
    if (!state.data || activeBridgeMode === 'disconnected') return;
    const runs = state.data.activeRuns || [];
    const routes = state.data.health?.routes || {};
    const hasCooling = Object.keys(routes).some((k) => Boolean(getCooldown(k)));

    for (const r of runs) {
      const el = document.querySelector(`[data-run-elapsed="${CSS.escape(r.runId)}"]`);
      if (el) {
        const sec = Math.max(0, Math.floor((Date.now() - Date.parse(r.startedAt || Date.now())) / 1000));
        el.textContent = `${sec}s`;
      }
    }
    if (hasCooling) {
      document.querySelectorAll('[data-cd-route]').forEach((el) => {
        const cd = getCooldown(el.dataset.cdRoute);
        if (cd) el.textContent = isCompactView() ? fmtCooldownMmSs(cd.remainingSec) : `冷却 ${fmtCooldownMmSs(cd.remainingSec)}`;
        else el.textContent = '就绪';
      });
    }
    if (state.tab === 'agents' && !state.modelTable &&
        [...document.querySelectorAll('.model-capsule.is-cooling')].some(el => !getCooldown(el.dataset.matrixModel))) render();
    // Update rings in place. Resolve the whole chain only when a route leaves cooldown.
    if (state.tab === 'tasks') {
      let expired = false;
      document.querySelectorAll('[data-pipeline-cd]').forEach(signal => {
        const cd = getCooldown(signal.dataset.pipelineCd);
        if (!cd) {
          expired = true;
          return;
        }
        signal.style.setProperty('--remaining', cd.percent + '%');
        signal.title = cooldownTitle(cd);
      });
      if (expired && !state.drag && !document.activeElement?.matches('input,select,textarea')) render();
    }

    const isActivePhase = runs.length > 0 || state.data.config.draining;
    let shouldPoll = false;
    if (isActivePhase) {
      idleTicks = 0;
      pollTicks += 1;
      shouldPoll = pollTicks % 3 === 0;
    } else if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      idleTicks += 1;
      shouldPoll = idleTicks % 15 === 0;
    }

    if (shouldPoll && !inFlightPoll && !state.saving && inFlightMutations === 0) {
      inFlightPoll = true;
      try {
        const res = await invokeServerTool('nagi_runtime_ops', { op: 'poll_runs', payload: {} });
        if (res?.structuredContent) {
          const prevCount = (state.data.activeRuns || []).length;
          const prevTraceId = state.data.traces?.[0]?.runId || '';
          const { enabled, draining, tasks } = state.data.config;
          const routeChanged = state.tab === 'agents'
            ? JSON.stringify(routes) !== JSON.stringify(res.structuredContent.health?.routes || {})
            : state.tab === 'tasks' && tasks.some(task =>
              task.chain.some(id => routes[id]?.cooldownUntil !== res.structuredContent.health?.routes?.[id]?.cooldownUntil));
          state.data.activeRuns = res.structuredContent.activeRuns;
          state.data.traces = res.structuredContent.traces;
          state.data.health = res.structuredContent.health;
          state.data.hud = res.structuredContent.hud;
          const pollRev = Number(res.structuredContent.revision || 0);
          const externalChange = pollRev > Number(state.data.config.revision || 0);
          if (inFlightMutations === 0 && (pollRev === 0 || pollRev >= appliedRevision)) {
            if (pollRev > appliedRevision) appliedRevision = pollRev;
            state.data.config.enabled = res.structuredContent.enabled ?? state.data.config.enabled;
            state.data.config.draining = res.structuredContent.draining ?? state.data.config.draining;
          }
          const checkinDate = state.data.quotas.codebuddy.checkin?.date;
          const newDay = checkinDate && checkinDate !== new Date().toLocaleDateString('sv-SE');
          const refreshConfig = (externalChange || newDay) && !inFlightMutations && !state.drag && !editingBalance() &&
            !document.activeElement?.matches('input,select,textarea');
          if (refreshConfig) {
            if (newDay) await callTool('nagi_registry_ops', { op: 'cb_checkin_status' });
            else await callTool('nagi_config_manage', { action: 'get_state' });
          }
          const changed =
            refreshConfig || isActivePhase || routeChanged ||
            enabled !== state.data.config.enabled || draining !== state.data.config.draining ||
            (state.data.activeRuns || []).length !== prevCount ||
            (state.data.traces?.[0]?.runId || '') !== prevTraceId;
          if (changed && !state.drag && !document.activeElement?.closest('#codexPolicyForm') && !editingBalance()) render();
        }
      } catch {
      } finally {
        inFlightPoll = false;
      }
    }
  }, 1000);

  let lastOpenAiToolOutput = null;
  let heightObserver = null;
  let heightRaf = null;
  let initFallbackTimer = null;
  const syncOpenAiGlobals = (event) => {
    if (activeBridgeMode !== 'openai') return;
    const oa = typeof window !== 'undefined' ? window.openai : null;
    if (!oa) return;
    const changedGlobals = event?.detail?.globals;
    const hasFilter = Boolean(changedGlobals && typeof changedGlobals === 'object');
    if (!hasFilter || 'theme' in changedGlobals) {
      if (oa.theme) applyDocumentTheme(oa.theme);
    }
    if (!hasFilter || 'toolOutput' in changedGlobals || 'toolResponseMetadata' in changedGlobals) {
      const initial = extractInitialOpenAiState(window);
      if (initial && initial !== lastOpenAiToolOutput) {
        lastOpenAiToolOutput = initial;
        if (applyServerState(initial, { isMutation: false })) {
          applyInitialTabOnce(initial.initialTab);
          render();
        }
      }
    }
  };

  const disposeLifecycle = () => {
    panelDisposed = true;
    codexPollGen += 1;
    syncCodexPolling = null;
    clearInterval(codexQuotaTimer);
    codexQuotaTimer = null;
    clearInterval(mainPollTimer);
    if (initFallbackTimer) clearTimeout(initFallbackTimer);
    if (heightRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(heightRaf);
    if (heightObserver) heightObserver.disconnect();
    if (widthObserver) widthObserver.disconnect();
    document.removeEventListener('pointerdown', onPointerDown);
    document.removeEventListener('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', positionModelPopover);
      window.removeEventListener('resize', updateWidthMode);
      window.removeEventListener('openai:set_globals', syncOpenAiGlobals);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', disposeLifecycle, { once: true });
  }
  app.onteardown = async () => {
    disposeLifecycle();
    return {};
  };

  render();
  if (IS_HTTP_FALLBACK) {
    applyInitialTabOnce(new URLSearchParams(window.location.search).get('tab'));
    try {
      if (window.location.search) {
        window.history.replaceState(null, '', window.location.pathname);
      }
    } catch {}
    try {
      await callTool('nagi_config_manage', { action: 'get_state', payload: {} });
      render();
    } catch (err) {
      const root = document.getElementById('app');
      if (root) root.innerHTML = `<div class="shell"><div class="card">初始化失败：${esc(err.message || err)}</div></div>`;
    }
    return;
  }

  const bridge = await connectHostBridge({ app, win: typeof window !== 'undefined' ? window : null });
  activeBridgeMode = bridge.mode;
  state.hostCaps = bridge.hostCaps || {};
  if (bridge.hostContext?.theme) applyDocumentTheme(bridge.hostContext.theme);
  if (bridge.hostContext?.styles?.variables) applyHostStyleVariables(bridge.hostContext.styles.variables);

  if (activeBridgeMode === 'openai') {
    if (typeof window !== 'undefined') {
      window.addEventListener('openai:set_globals', syncOpenAiGlobals);
    }
    syncOpenAiGlobals(null);
    const appContainer = document.getElementById('app');
    if (
      typeof window !== 'undefined' &&
      typeof window.openai?.notifyIntrinsicHeight === 'function' &&
      typeof ResizeObserver !== 'undefined' &&
      appContainer
    ) {
      let lastReportedHeight = 0;
      const reportHeight = () => {
        heightRaf = null;
        const rawH = Math.ceil(appContainer.getBoundingClientRect().height || appContainer.scrollHeight || 0);
        const clampedH = Math.min(4096, Math.max(320, rawH));
        if (rawH > 0 && clampedH !== lastReportedHeight && Math.abs(clampedH - lastReportedHeight) >= 8) {
          lastReportedHeight = clampedH;
          try { window.openai.notifyIntrinsicHeight(clampedH); } catch {}
        }
      };
      const scheduleHeight = () => {
        if (heightRaf != null) return;
        heightRaf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(reportHeight) : (reportHeight(), null);
      };
      heightObserver = new ResizeObserver(scheduleHeight);
      heightObserver.observe(appContainer);
      scheduleHeight();
    }
  }

  if (activeBridgeMode === 'disconnected') {
    const root = document.getElementById('app');
    const detail = bridge.connectError?.message || '未检测到可用宿主桥接';
    if (root) root.innerHTML = `<div class="shell"><div class="card">初始化失败：${esc(detail)}</div></div>`;
    return;
  }

  initFallbackTimer = setTimeout(async () => {
    if (!state.data && activeBridgeMode !== 'disconnected') {
      try {
        await callTool('nagi_config_manage', { action: 'get_state', payload: {} });
        render();
      } catch (err) {
        const root = document.getElementById('app');
        const detail = bridge.connectError ? `${err.message || err}（${bridge.connectError.message}）` : (err.message || err);
        if (root) root.innerHTML = `<div class="shell"><div class="card">初始化失败：${esc(detail)}</div></div>`;
      }
    }
  }, 200);
}

boot().catch((err) => {
  const root = document.getElementById('app');
  if (root) root.innerHTML = `<div class="shell"><div class="card">初始化异常：${esc(err?.message || err)}</div></div>`;
});
