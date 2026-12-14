import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const plugin =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  [new URL('../../plugin/', import.meta.url), new URL('../nagi-team/', import.meta.url)]
    .map((u) => fileURLToPath(u))
    .find((p) => fs.existsSync(path.join(p, 'scripts', 'lib', 'config-store.mjs'))) ||
  fileURLToPath(new URL('../../plugin/', import.meta.url));
const file = name => path.join(plugin, name);
const load = name => import(pathToFileURL(file(name)).href);
const { createDefaultConfig } = await load('scripts/lib/config-store.mjs');
const { bindModelMatrix, renderModelMatrix, renderModelViewToggle } = await load('mcp/ui-src/components/model-matrix.js');
const { liveDagNodes, parseDagTicket, renderDagHistory, renderDagMonitor } = await load('mcp/ui-src/components/dag-monitor.js');
const now = Date.parse('2026-12-13T12:00:00Z');
const iso = delta => new Date(now + delta).toISOString();

test('默认模型池按三渠道展示，点击胶囊和切换视图沿用原模型操作', () => {
  const config = createDefaultConfig();
  const id = 'codebuddy/hy4flash-free';
  config.models.at(-1).enabled = false;
  config.models.at(-1).label = '<unsafe>';
  const data = {
    config,
    health: { routes: { [id]: { cooldownUntil: iso(45000), recentOutcomes: [1, 0, 1, 1] } } },
    efficiency: { modelLatencies: { [id]: { sampleCount: 4, avgDurationMs: 1200 } } },
  };
  const state = {};
  const view = () => renderModelViewToggle(state.modelTable) + (state.modelTable ? '' :
    renderModelMatrix(data, { selected: state.matrixModel, now }));
  let html = view();
  assert.equal(html.match(/data-matrix-model=/g).length, 45);
  assert.equal(html.match(/class="matrix-group"/g).length, 3);
  assert.match(html, /Codex[\s\S]+CodeBuddy[\s\S]+DSH OFM/);
  for (const tone of ['free', 'low', 'flagship', 'disabled', 'cooling']) {
    assert.ok(html.includes('model-capsule matrix-mark is-' + tone));
  }
  assert.match(html, /展开完整表格/);
  assert.doesNotMatch(html, /model-popover|<unsafe>/);
  const pill = Object.assign(new EventTarget(), { dataset: { matrixModel: id } });
  const toggle = new EventTarget();
  bindModelMatrix(state, () => { html = view(); }, {
    getElementById: key => key === 'btnToggleModelView' ? toggle : null,
    querySelectorAll: selector => selector === '[data-matrix-model]' ? [pill] : [],
    querySelector: () => null,
  });
  pill.dispatchEvent(new Event('click'));
  for (const key of ['data-probe-route', 'data-reset-route', 'data-toggle-model']) {
    assert.ok(html.includes(`${key}="${id}"`));
  }
  assert.match(html, /model-popover[\s\S]+1\.2s · 成功率 75%/);
  assert.doesNotMatch(renderModelMatrix(data, { selected: id, now: now + 46000 }), /data-reset-route/);
  toggle.dispatchEvent(new Event('click'));
  assert.match(html, /切回点阵视图/);
  assert.doesNotMatch(html, /model-matrix/);
  toggle.dispatchEvent(new Event('click'));
  assert.match(html, /model-matrix/);
  assert.doesNotMatch(html, /model-popover/);
});

test('DAG 依赖层级与连线、心跳时效、并发等待和失败短路', () => {
  const batch = {
    runId: 'dag-1-abcdef', channel: 'dag', phase: 'DAG 0/5 完成 · 运行中: T1,T2', updatedAt: iso(-500),
    nodes: [
      { id: 'T3', dependsOn: ['T1', 'T2'] },
      { id: 'T1', dependsOn: [] }, { id: 'T2', dependsOn: [] },
      { id: 'T4', dependsOn: [], status: 'FAIL' },
      { id: 'T5', dependsOn: ['T4'], status: 'SKIPPED' },
    ],
  };
  const runs = [{ runId: batch.runId + '-T1', updatedAt: iso(-40000) }];
  const nodes = liveDagNodes(batch, runs, []);
  const html = renderDagMonitor({ ...batch, nodes }, { now });
  assert.equal(html.match(/class="dag-edge"/g).length, 3);
  assert.equal(html.match(/dag-node is-running/g).length, 2);
  assert.equal(html.match(/dag-heartbeat is-fresh/g).length, 1);
  assert.match(html, /最近更新 40 秒前/);
  assert.match(html, /dag-node is-waiting" style="left:172px;[\s\S]+⏳ 等 T1, T2/);
  assert.match(html, /dag-node is-failed/);
  assert.match(html, /dag-node is-skipped[\s\S]+⛔ 已跳过/);
  const partial = liveDagNodes({ ...batch, nodes: undefined }, runs, [{ runId: batch.runId + '-A', state: 'completed', ok: true }]);
  assert.match(renderDagMonitor({ nodes: partial }), /✓ 已完成/);
  assert.doesNotMatch(renderDagMonitor({ nodes: partial }), /dag-edge/);
  assert.match(renderDagMonitor({ nodes: partial, phase: 'DAG 1/5 完成 · 运行中: T1,T2' }), /2 个节点待调度/);
});

test('最近 DAG 由批次工单还原依赖，折叠时隐藏图', () => {
  const nodes = parseDagTicket([
    '| `A` | L0 | - | **OK** | codex/a | 1s | - |',
    '| `B` | L1 | A | **FAIL** | x | 1s | - |',
    '| `C` | L2 | A, B | **SKIPPED** | - | - | - |',
  ].join('\n'));
  assert.deepEqual(nodes[2].dependsOn, ['A', 'B']);
  const trace = { runId: 'dag-1', taskLabel: '<script>' };
  assert.doesNotMatch(renderDagHistory(trace), /dag-monitor|<script>/);
  const html = renderDagHistory(trace, { id: trace.runId, nodes });
  assert.match(html, /dag-monitor/);
  assert.equal(html.match(/class="dag-edge"/g).length, 3);
  assert.match(html, /✓ 已完成/);
});

test('单文件面板包含五种场景、流光、点阵及原有回归入口', () => {
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || file('mcp/ui/dist/app.html'), 'utf8');
  const js = html.split('<script type="module">')[1];
  for (const key of ['data-profile-theme', 'model-matrix', 'model-popover', 'dag-monitor', 'dag-heartbeat',
    'btnDagHistory', 'btnToggleModelView', 'nagi_read_result', 'kill_run', 'probe_model', 'data-kill-run',
    'data-resume-run', 'data-toggle-model', 'data-probe-route', 'data-reset-route', 'data-accordion-channel']) {
    assert.ok(js.includes(key), key);
  }
  const ids = `activeRunsBar btnToggleRunsList btnKillAllRuns btnCancelDrain btnForceShutdown btnDrainShutdown
    btnDismissShutdownGuard profileDrawer btnCloseProfileDrawer newProfileName newProfileDesc btnSaveProfile
    btnExportJson btnDownloadJson btnImportJson ioJsonArea traceDrawer btnCloseTraceDrawer ofmScanWizard
    btnCloseScanWizard btnRescanOfm btnApplyScanned toggleQuotaPolicy btnOpenTracesFromOverview btnToggleQuotaPolicyBody
    qpDaily qpWeekly qpCodexPct qpTarget btnSaveQuotaPolicy btnToggleAllTraces agentSearch btnSyncCodexModels
    btnScanOfmModels btnExpandAllCh btnCollapseAllCh simModeSelectCompact btnApplySim btnExitSim btnToggleAddTask
    btnToggleHintTester btnTogglePreview btnExpandAllTasks btnCollapseAllTasks btnResetDefaults routeHintTester hintTestInput
    hintTestAttach btnTestRouteHint newTaskName newTaskDesc newTaskPreset btnConfirmAddTask arenaLaunchCard arenaRouteA
    btnSwapArenaRoutes arenaRouteB arenaPromptArea arenaTimeoutSelect btnRunArena arenaHistorySelect arenaCompareResult
    stickyAvoidanceCard btnClearAllSticky toggleStickyAvoidance toggleRouteHints rtpThreshold rtpTtl btnSaveRoutingPolicy
    toggleEnvelopePolicy epMode toggleFileLocks toggleContextPolicy cpThreshold cpSliceTarget cpStrategy btnSaveContextPolicy
    toggleRedaction rpScope toggleRestoreReturn toggleRedactPii btnTestRedaction redactSampleArea btnClearAllHealth
    codexPolicyForm btnSaveCodexPolicy masterToggleNarrow btnCycleBudgetNarrow btnToggleAutoDelegateNarrow
    btnJumpAnomalyNarrow btnToggleHudNarrow btnRefreshNarrow btnNarrowDrawer quickProfileSelectNarrow btnProfileDrawerNarrow
    btnTraceDrawerNarrow btnHeaderResetNarrow btnToggleDensityNarrow jumpBlockedTasks quickProfileSelect masterToggle
    btnQuickEnable btnToggleAutoDelegate btnToggleHud btnProfileDrawer btnTraceDrawer btnRefresh btnHeaderReset
    btnToggleDensity tabBody toast btnCaptureCb btnCalibrateCb cbCalibrationForm cbRemaining btnCancelCb efficiencyKpiCard`;
  for (const id of ids.split(/\s+/)) assert.ok(js.includes(`id="${id}"`), id);
  for (const key of ['@keyframes dag-flow', '@keyframes dag-pulse', 'border-style: dashed', 'prefers-reduced-motion']) {
    assert.ok(html.includes(key), key);
  }
  const hud = fs.readFileSync(file('scripts/nagi-hud.ps1'), 'utf8');
  for (const profile of ['cat-rides-dragon', 'free-daily', 'balanced-cb', 'sprint-full', 'offline-solo']) {
    assert.ok(html.includes(`[data-profile-theme="${profile}"]`) && hud.includes(profile));
  }
});

test('HUD 加锁切预设和托管槽位，错误参数不会误触总开关', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-phase4-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 }));
  const config = path.join(root, 'team-config.json');
  const pool = path.join(root, 'cb-accounts/pool.json');
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, NAGI_RUNTIME_DIR: root, NAGI_PARENT_RUN_ID: '',
    NAGI_TEAM_CONFIG_PATH: config, NAGI_TEAM_MD_PATH: path.join(root, 'team.md'),
    NAGI_AGENTS_MD_PATH: path.join(root, 'AGENTS.md'), NAGI_PROFILES_PATH: path.join(root, 'profiles.json'),
    NAGI_USAGE_LEDGER_PATH: path.join(root, 'ledger.json'),
  };
  const invoke = (...args) => {
    const run = spawnSync(process.execPath, [file('scripts/hud-toggle.mjs'), ...args],
      { env, windowsHide: true, stdio: 'ignore', timeout: 8000 });
    assert.ifError(run.error);
    return run.status;
  };
  const read = name => JSON.parse(fs.readFileSync(name, 'utf8'));
  const cfg = createDefaultConfig();
  cfg.models[0].enabled = false;
  fs.writeFileSync(config, JSON.stringify(cfg));
  fs.mkdirSync(path.dirname(pool));
  fs.writeFileSync(pool, JSON.stringify({ activeSlot: 'S1', slots: { S1: { id: 'S1' }, S2: { id: 'S2' } } }));
  assert.equal(invoke('--profile', 'free-daily'), 0);
  assert.equal(read(config).activeProfileId, 'free-daily');
  assert.equal(read(config).budgetMode, 'free-only');
  assert.equal(read(config).models[0].enabled, false);
  assert.equal(invoke('--switch-cb-slot'), 0);
  assert.equal(read(pool).activeSlot, 'S2');
  assert.equal(invoke('--switch-cb-slot', 'S1'), 0);
  assert.notEqual(invoke('--switch-cb-slot', 'unknown'), 0);
  assert.notEqual(invoke('--profile'), 0);
  assert.equal(read(pool).activeSlot, 'S1');
  assert.equal(read(config).enabled, true);
  assert.equal(invoke('--kill-all'), 0);
  const active = path.join(root, 'active-runs/test.json');
  fs.mkdirSync(path.dirname(active), { recursive: true });
  fs.writeFileSync(active, JSON.stringify({ runId: 'test', wrapperPid: process.pid }));
  assert.notEqual(invoke('--profile', 'offline-solo'), 0);
  assert.equal(read(config).activeProfileId, 'free-daily');
  assert.equal(invoke(), 0);
  assert.equal(read(config).draining, true);
  fs.unlinkSync(active);
  assert.equal(invoke(), 0);
  assert.equal(read(config).draining, false);
  assert.equal(invoke(), 0);
  assert.equal(read(config).enabled, false);
  assert.ok(!fs.existsSync(pool + '.lock') && !fs.existsSync(config + '.lock'));
});

test('WPF 药丸保留 UTF-8 BOM，PowerShell 解析及 Windows XAML 加载通过', () => {
  const hud = file('scripts/nagi-hud.ps1');
  const buf = fs.readFileSync(hud);
  assert.deepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  for (const key of ['activeProfileId', 'Add_MouseEnter', 'Add_MouseLeave', '--profile free-daily', '--switch-cb-slot',
    '--kill-all', 'LblMiniSlot', 'LblMiniSaved', 'Visibility="Collapsed"']) assert.ok(buf.toString().includes(key), key);
  assert.doesNotMatch(buf.toString(), /WriteAllText\(\$ConfigPath/);
  const win = process.platform === 'win32';
  const command = `
    $ErrorActionPreference = 'Stop'
    $errs = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($env:HUD_PATH, [ref]$null, [ref]$errs)
    if ($errs.Count) { throw ($errs -join ' ') }
    if ($env:OS -eq 'Windows_NT') {
      Add-Type -AssemblyName PresentationFramework
      $source = [IO.File]::ReadAllText($env:HUD_PATH)
      $start = $source.IndexOf('[xml]$xaml')
      . ([scriptblock]::Create($source.Substring($start, $source.IndexOf('$script:isExpanded =') - $start)))
      if (!$btnSwitchSlot -or !$btnKillAll -or !$btnFreeDaily -or !$lblMiniSlot) { throw 'XAML controls missing' }
      $window.Close()
    }`;
  const ps = spawnSync(win ? 'powershell.exe' : 'pwsh', ['-NoProfile', '-NonInteractive', '-Command', command],
    { env: { ...process.env, HUD_PATH: hud }, stdio: 'inherit', windowsHide: true, timeout: 10000 });
  assert.ifError(ps.error);
  assert.equal(ps.status, 0);
});
