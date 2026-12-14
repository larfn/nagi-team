import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const pluginDir =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');
const mcpDir = path.join(pluginDir, 'mcp');
const requireFromMcp = createRequire(path.join(mcpDir, 'package.json'));

const { Client } = await import(`file:///${requireFromMcp.resolve('@modelcontextprotocol/sdk/client/index.js').replaceAll('\\', '/')}`);
const { StdioClientTransport } = await import(`file:///${requireFromMcp.resolve('@modelcontextprotocol/sdk/client/stdio.js').replaceAll('\\', '/')}`);
const configStore = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'config-store.mjs').replaceAll('\\', '/')}`);
const quotaProbe = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'quota-probe.mjs').replaceAll('\\', '/')}`);
const runTracker = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'run-tracker.mjs').replaceAll('\\', '/')}`);
const redactor = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'redactor.mjs').replaceAll('\\', '/')}`);
const resilience = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'resilience.mjs').replaceAll('\\', '/')}`);
const ofmScanner = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'ofm-scanner.mjs').replaceAll('\\', '/')}`);
const contextSlicer = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'context-slicer.mjs').replaceAll('\\', '/')}`);
const taskEnvelope = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'task-envelope.mjs').replaceAll('\\', '/')}`);
const routeLearning = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'route-learning.mjs').replaceAll('\\', '/')}`);
const arenaRunner = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'arena-runner.mjs').replaceAll('\\', '/')}`);

test('config-store creates defaults, renders team.md, and enforces enabled/budget filters', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');

  const cfg = configStore.createDefaultConfig();
  assert.equal(cfg.models.length, 45);
  assert.equal(cfg.tasks.length, 7);

  // Master toggle off blocks all models
  cfg.enabled = false;
  configStore.saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: true });
  assert.equal(configStore.isModelActive(cfg, 'codebuddy/hy4flash-free').active, false);
  const offMd = fs.readFileSync(mdPath, 'utf8');
  assert.match(offMd, /已关闭（单兵模式）/);

  // Re-enable in free-only mode
  cfg.enabled = true;
  cfg.budgetMode = 'free-only';
  configStore.saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: true });
  assert.equal(configStore.isModelActive(cfg, 'codebuddy/hy4flash-free').active, true);
  assert.equal(configStore.isModelActive(cfg, 'codex/gpt-6.2-astra').active, false);
  assert.equal(configStore.isModelActive(cfg, 'our-free-model/meta/muse-ember-1.1:free').active, true);
});

test('dispatchers enforce master toggle disabled (exit 4)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-gate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const taskPath = path.join(tmp, 'task.md');
  const cfg = configStore.createDefaultConfig();
  cfg.enabled = false;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  fs.writeFileSync(taskPath, 'test', 'utf8');

  const env = { ...process.env, NAGI_TEAM_CONFIG_PATH: cfgPath };
  const ofmRes = spawnSync(
    process.execPath,
    [path.join(pluginDir, 'scripts', 'ofm-dispatch.mjs'), '--task', taskPath, '--model', 'our-free-model/meta/muse-ember-1.1:free', '--out-dir', path.join(tmp, 'o1')],
    { env, encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(ofmRes.status, 4, ofmRes.stderr);

  const codexRes = spawnSync(
    process.execPath,
    [path.join(pluginDir, 'scripts', 'codex-dispatch.mjs'), '--task', taskPath, '--model', 'gpt-6.2-sol', '--out-dir', path.join(tmp, 'o2')],
    { env, encoding: 'utf8', timeout: 10000 },
  );
  assert.equal(codexRes.status, 4, codexRes.stderr);
});

test('quota-probe reads live local Codex, CodeBuddy, and DSH OFM snapshots cleanly', async () => {
  const quotas = await quotaProbe.collectAllQuotas({ activeProbe: false });
  assert.equal(quotas.codex.channel, 'codex');
  assert.equal(quotas.codex.authenticated, true);
  assert.equal(quotas.codebuddy.channel, 'codebuddy');
  assert.equal(quotas.codebuddy.installed, true);
  assert.equal(quotas.ofm.confirmedTotal, 26);
  assert.equal(quotas.ofm.kiloConfirmed, 11);
  assert.equal(quotas.ofm.eacConfirmed, 13);
  assert.equal(quotas.ofm.minimaxConfirmed, 2);
});

test('MCP App server exposes ui:// resource, Antigravity entrypoints, and supports full save/reload cycle', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-mcp-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const healthPath = path.join(tmp, 'health.json');
  const ledgerPath = path.join(tmp, 'ledger.json');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(mcpDir, 'server.mjs')],
    env: {
      ...process.env,
      NAGI_UI_HTML: process.env.NAGI_UI_HTML || path.join(mcpDir, 'ui', 'dist', 'app.html'),
      NAGI_TEAM_CONFIG_PATH: cfgPath,
      NAGI_TEAM_MD_PATH: mdPath,
      NAGI_PROFILES_PATH: path.join(tmp, 'profiles.json'),
      NAGI_RUNTIME_DIR: tmp,
      NAGI_USAGE_LEDGER_PATH: ledgerPath,
    },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => { await client.close(); });

  // 1. Check resources
  const resList = await client.listResources();
  const uiRes = resList.resources.find((r) => r.uri === 'ui://nagi-team/control-panel.html');
  assert.ok(uiRes, 'UI resource must be listed');
  assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

  const readRes = await client.readResource({ uri: 'ui://nagi-team/control-panel.html' });
  assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(readRes.contents[0].text, /Nagi Team 控制中心/);
  assert.match(readRes.contents[0].text, /hero-narrow-bar/);
  assert.match(readRes.contents[0].text, /data-move-top/);
  assert.match(readRes.contents[0].text, /chain-arrow|route-pipeline/);
  assert.match(readRes.contents[0].text, /data-accordion-channel/);
  assert.match(readRes.contents[0].text, /active-runs-bar/);
  assert.match(readRes.contents[0].text, /trace-drawer/);
  assert.match(readRes.contents[0].text, /data-kill-run/);
  assert.match(readRes.contents[0].text, /立即解封/);
  assert.match(readRes.contents[0].text, /profileDrawer/);
  assert.match(readRes.contents[0].text, /quickProfileSelect/);
  assert.match(readRes.contents[0].text, /btnSaveQuotaPolicy/);
  assert.match(readRes.contents[0].text, /data-task-policy/);
  assert.match(readRes.contents[0].text, /btnTestRedaction/);
  assert.match(readRes.contents[0].text, /toggleRedaction/);
  assert.match(readRes.contents[0].text, /efficiencyKpiCard/);
  assert.match(readRes.contents[0].text, /本周省钱 & 提速战报/);
  assert.match(readRes.contents[0].text, /btnScanOfmModels/);
  assert.match(readRes.contents[0].text, /待复检/);
  assert.match(readRes.contents[0].text, /btnSaveContextPolicy/);
  assert.match(readRes.contents[0].text, /toggleContextPolicy/);
  assert.match(readRes.contents[0].text, /toggleEnvelopePolicy/);
  assert.match(readRes.contents[0].text, /toggleFileLocks/);
  assert.ok(Buffer.byteLength(readRes.contents[0].text, 'utf8') < 10 * 1024 * 1024);

  // 2. Check tools & Antigravity entrypoints metadata
  const toolList = await client.listTools();
  const openTool = toolList.tools.find((x) => x.name === 'open_nagi_team_panel');
  assert.ok(openTool, 'open_nagi_team_panel must be registered');
  assert.equal(openTool._meta?.ui?.resourceUri, 'ui://nagi-team/control-panel.html');
  const epTypes = (openTool._meta?.['com.google.antigravity/ui']?.entrypoints || []).map((e) => e.type);
  assert.deepEqual(epTypes, ['aux_pane', 'global']);

  // Extract injected panel session token from UI resource (verifying P2-04 independent UI auth)
  const panelToken = readRes.contents[0].text.match(/<meta name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(panelToken && panelToken.length >= 32, 'UI resource must inject a session panelToken');

  // 3. Call open_nagi_team_panel with empty {} (as Antigravity entrypoints do)
  const opened = await client.callTool({ name: 'open_nagi_team_panel', arguments: {} });
  assert.ok(opened.structuredContent?.config);
  assert.equal(opened.structuredContent.config.enabled, true);

  // 4. Save modified config via authorized app-only gateway & verify team.md sync
  const nextCfg = structuredClone(opened.structuredContent.config);
  nextCfg.enabled = false;
  nextCfg.tasks[0].chain.reverse();
  const saved = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'save_config', payload: { config: nextCfg }, panelToken },
  });
  assert.equal(saved.structuredContent.config.enabled, false);
  assert.match(fs.readFileSync(mdPath, 'utf8'), /已关闭（单兵模式）/);

  // 5. Reset defaults
  const reset = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'reset_defaults', payload: {}, panelToken },
  });
  assert.equal(reset.structuredContent.config.enabled, true);
  assert.ok(reset.structuredContent.dryRun?.summary, 'dryRun summary must be included in dashboard payload');
  assert.ok(Array.isArray(reset.structuredContent.activeRuns), 'activeRuns array must be present');
  assert.ok(Array.isArray(reset.structuredContent.traces), 'traces array must be present');

  // 6. Verify nagi_runtime_ops.poll_runs works
  const polled = await client.callTool({
    name: 'nagi_runtime_ops',
    arguments: { op: 'poll_runs', payload: {}, panelToken },
  });
  assert.ok(Array.isArray(polled.structuredContent?.activeRuns));
  assert.ok(Array.isArray(polled.structuredContent?.traces));

  // 7. Verify Profiles (apply built-in, save custom, export, import, delete)
  const appliedFree = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'apply_profile', payload: { profileId: 'free-daily' }, panelToken },
  });
  assert.equal(appliedFree.structuredContent.config.budgetMode, 'free-only');
  assert.equal(appliedFree.structuredContent.config.channels.codex.enabled, false);
  assert.equal(appliedFree.structuredContent.dryRun.summary.allBlocked, 0, 'free-daily preset should have 0 hollow routes');

  const savedSnap = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'save_profile', payload: { name: '测试自定义快照', description: '单测验证' }, panelToken },
  });
  const custom = savedSnap.structuredContent.profiles.find((p) => p.name === '测试自定义快照');
  assert.ok(custom && !custom.builtin);

  const exported = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'export_config', payload: {}, panelToken },
  });
  assert.match(exported.structuredContent.exportedJson, /测试自定义快照/);

  const appliedOffline = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'apply_profile', payload: { profileId: 'offline-solo' }, panelToken },
  });
  assert.equal(appliedOffline.structuredContent.config.enabled, false);

  const imported = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'import_config', payload: { jsonText: exported.structuredContent.exportedJson }, panelToken },
  });
  assert.equal(imported.structuredContent.config.enabled, true);
  assert.equal(imported.structuredContent.config.budgetMode, 'free-only');

  const deleted = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'delete_profile', payload: { profileId: custom.id }, panelToken },
  });
  assert.equal(deleted.structuredContent.profiles.some((p) => p.id === custom.id), false);

  // 8. Verify test_redaction offline action
  const redTest = await client.callTool({
    name: 'nagi_config_manage',
    arguments: {
      action: 'test_redaction',
      payload: { sampleText: 'KEY=sk-proj-secret1234567890abcdef1234', redactPii: false },
      panelToken,
    },
  });
  assert.equal(redTest.structuredContent.count, 1);
  assert.equal(redTest.structuredContent.roundtripExact, true);
  assert.doesNotMatch(redTest.structuredContent.redactedText, /secret1234567890/);
});

test('run-tracker tracks live processes, kills child tree cleanly, and formats multi-attempt traces', async (t) => {
  const { spawn } = await import('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-runtracker-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Spawn a real long-running dummy child process and kill it via killActiveRun
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { windowsHide: true });
  t.after(() => { try { sleeper.kill('SIGKILL'); } catch {} });

  const run = runTracker.createActiveRun({
    channel: 'codex',
    route: 'codex/gpt-6.2-sol',
    model: 'gpt-6.2-sol',
    taskLabel: '局部重构测试',
    phase: '等待首事件',
    childPid: sleeper.pid,
  }, tmp);

  const active = runTracker.listActiveRuns(tmp);
  assert.equal(active.length, 1);
  assert.equal(active[0].runId, run.runId);
  assert.equal(active[0].taskLabel, '局部重构测试');

  const killRes = runTracker.killActiveRun(run.runId, tmp);
  assert.equal(killRes.ok, true);
  assert.equal(run.isCancelled(), true);
  assert.equal(killRes.exitCodeExpected, 130);

  // Wait briefly for sleeper process to exit
  await new Promise((resolve) => {
    if (sleeper.exitCode !== null || sleeper.signalCode !== null) return resolve();
    sleeper.once('close', resolve);
    setTimeout(resolve, 2000);
  });
  assert.ok(sleeper.exitCode !== null || sleeper.signalCode !== null, 'child process must be terminated');
  run.cleanup();
  assert.equal(runTracker.listActiveRuns(tmp).length, 0);

  // 2. Verify trace recording and fallback chainSummary formatting
  const saved = runTracker.recordDispatchTrace({
    channel: 'ofm-kilo',
    taskLabel: 'JSON 提取',
    state: 'completed',
    ok: true,
    durationMs: 3420,
    firstOutputMs: 980,
    inputChars: 840,
    outputChars: 215,
    hitRoute: 'our-free-model/nvidia/nemotron-3.5-lightning:free',
    attempts: [
      { index: 1, route: 'our-free-model/meta/muse-ember-1.1:free', state: 'rejected', ok: false, errorCategory: 'rate-limited', durationMs: 420 },
      { index: 2, route: 'our-free-model/nvidia/nemotron-3.5-lightning:free', state: 'completed', ok: true, durationMs: 2900 },
    ],
  }, tmp);
  assert.match(saved.chainSummary, /#1 meta\/muse-ember-1\.1:free 429 → 自动切换 #2 nvidia\/nemotron-3\.5-lightning:free 成功/);
  const loaded = runTracker.loadDispatchTraces(tmp, 10);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].inputChars, 840);
  assert.equal(loaded[0].outputChars, 215);
});

test('Dry-Run evaluator detects effective primary, fallback shift, cooldown skip, and hollow routes', () => {
  const cfg = configStore.createDefaultConfig();
  const complexTask = cfg.tasks.find((t) => t.id === 'complex-code');
  const lightTask = cfg.tasks.find((t) => t.id === 'light-text');
  const now = Date.now();

  // 1. Default: configured #1 is directly effective
  const r1 = configStore.evaluateTaskRoute(cfg, complexTask, { nowMs: now });
  assert.equal(r1.allBlocked, false);
  assert.equal(r1.fallbackTriggered, false);
  assert.equal(r1.effectiveIndex, 0);
  assert.equal(r1.effectiveRoute, 'codex/gpt-6.3-astra');

  // 2. Simulate Codex disabled -> complex-code shifts cleanly to #4 codebuddy/step-5
  const r2 = configStore.evaluateTaskRoute(cfg, complexTask, {
    nowMs: now,
    overrides: { disabledChannels: ['codex'] },
  });
  assert.equal(r2.allBlocked, false);
  assert.equal(r2.fallbackTriggered, true);
  assert.equal(r2.effectiveIndex, 3);
  assert.equal(r2.effectiveRoute, 'codebuddy/step-5');
  assert.equal(r2.nodes[0].status, 'disabled');
  assert.equal(r2.nodes[3].status, 'effective');

  // 3. Simulate free-only -> complex-code has ALL nodes paid => allBlocked warning!
  const r3 = configStore.evaluateTaskRoute(cfg, complexTask, {
    nowMs: now,
    overrides: { budgetMode: 'free-only' },
  });
  assert.equal(r3.allBlocked, true);
  assert.equal(r3.effectiveRoute, null);

  // 4. Cooldown on #1 of light-text -> shifts to #2 Kilo free even when OFM gateway is offline
  const fakeHealth = {
    routes: {
      'codebuddy/hy4flash-free': {
        lastCategory: 'rate-limited',
        cooldownUntil: new Date(now + 120_000).toISOString(),
      },
    },
  };
  const r4 = configStore.evaluateTaskRoute(cfg, lightTask, {
    health: fakeHealth,
    nowMs: now,
    overrides: { ofmGatewayOnline: false },
  });
  assert.equal(r4.allBlocked, false);
  assert.equal(r4.fallbackTriggered, true);
  assert.equal(r4.nodes[0].status, 'cooling-down');
  assert.equal(r4.effectiveRoute, 'our-free-model/meta/muse-ember-1.1:free');

  // 5. Evaluate all tasks summary under free-only
  const allFree = configStore.evaluateAllTasks(cfg, {
    nowMs: now,
    overrides: { budgetMode: 'free-only' },
  });
  assert.ok(allFree.summary.allBlocked > 0, 'some paid-only tasks should warn allBlocked in free-only mode');
  assert.equal(allFree.summary.total, cfg.tasks.length);
});

test('per-task budget policy and soft-cap auto-downgrade protect core tasks while downgrading non-core tasks', () => {
  const cfg = configStore.createDefaultConfig();
  cfg.budgetMode = 'low-cost';
  const now = Date.now();
  const todayKey = new Date(now).toISOString().slice(0, 10);

  const complexTask = cfg.tasks.find((t) => t.id === 'complex-code'); // budgetPolicy='all', isCore=true
  const analysisTask = cfg.tasks.find((t) => t.id === 'analysis');    // budgetPolicy='inherit', isCore=false

  // 1. Even under global low-cost, complex-code locked 'all' keeps codex/gpt-6.3-astra!
  const beforeCapComplex = configStore.evaluateTaskRoute(cfg, complexTask, { nowMs: now });
  assert.equal(beforeCapComplex.effectiveRoute, 'codex/gpt-6.3-astra');
  assert.equal(beforeCapComplex.softCapDowngraded, false);

  // 2. Daily credits hit cap (52 >= 50) -> triggers soft-cap auto-downgrade
  const heavyLedger = { dailyCredits: { [todayKey]: 52 } };
  const qState = configStore.evaluateQuotaPolicy(cfg, { ledger: heavyLedger, nowMs: now });
  assert.equal(qState.downgradeActive, true);
  assert.equal(qState.triggers.length, 1);

  // Non-core 'analysis' auto-downgrades to free-only -> skips paid mimo/codex/minimax and lands on free EAC Mistral!
  const afterCapAnalysis = configStore.evaluateTaskRoute(cfg, analysisTask, { nowMs: now, quotaState: qState });
  assert.equal(afterCapAnalysis.softCapDowngraded, true);
  assert.equal(afterCapAnalysis.effectiveBudgetMode, 'free-only');
  assert.equal(afterCapAnalysis.effectiveRoute, 'our-free-model/mistralai/mistral-large-4-1t-a52b');

  // Core 'complex-code' stays protected!
  const afterCapComplex = configStore.evaluateTaskRoute(cfg, complexTask, { nowMs: now, quotaState: qState });
  assert.equal(afterCapComplex.softCapDowngraded, false);
  assert.equal(afterCapComplex.effectiveRoute, 'codex/gpt-6.3-astra');

  // 3. Codex 5h remaining <= 15% also triggers soft-cap
  const lowCodexQ = configStore.evaluateQuotaPolicy(cfg, {
    ledger: { dailyCredits: {} },
    quotas: { codex: { primaryWindow: { remainingPercent: 12 } } },
    nowMs: now,
  });
  assert.equal(lowCodexQ.downgradeActive, true);
  assert.match(lowCodexQ.triggers[0], /Codex 5h/);
});

test('redactor masks high-risk secrets, ignores placeholders, restores tolerant variants, and protects outbound CLI stdin', (t) => {
  const sample = [
    'OPENAI_API_KEY=sk-proj-AbCdEf1234567890XyZ987654',
    'GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuv',
    'Authorization: Bearer mySuperSecretBearerToken99887766',
    'DATABASE_URL=postgres://admin:S3cr3tP4ss!@db.internal:5432/app',
    'SAFE_ENV=${OPENAI_API_KEY}',
    'SAFE_CODE=process.env.OPENAI_API_KEY',
  ].join('\n');

  const r = redactor.redactText(sample);
  assert.equal(r.count, 4);
  assert.doesNotMatch(r.text, /AbCdEf1234567890/);
  assert.doesNotMatch(r.text, /ghp_1234567890/);
  assert.doesNotMatch(r.text, /mySuperSecretBearerToken/);
  assert.doesNotMatch(r.text, /S3cr3tP4ss!/);
  // Safe placeholders remain untouched!
  assert.match(r.text, /\$\{OPENAI_API_KEY\}/);
  assert.match(r.text, /process\.env\.OPENAI_API_KEY/);

  // Exact roundtrip
  assert.equal(redactor.restoreText(r.text, r.map), sample);
  // Tolerant restoration when an LLM wraps placeholder with spaces / full-width brackets
  const mangled = 'Fixed key: 【 REDACTED_API_KEY_1 】';
  assert.equal(redactor.restoreText(mangled, r.map), 'Fixed key: sk-proj-AbCdEf1234567890XyZ987654');

  // End-to-end CodeBuddy wrapper test: child sees placeholder, final result restores secret, status.json has no raw secret!
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-redact-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const pkg = path.join(profile, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codebuddy: 'bin/codebuddy' } }));
  fs.writeFileSync(path.join(pkg, 'bin/codebuddy'), `
    const fs = require('node:fs');
    const seen = fs.readFileSync(0, 'utf8');
    fs.writeFileSync(process.env.SEEN_OUT, seen, 'utf8');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ECHO:' + seen }));
  `);
  const seenFile = path.join(root, 'seen-by-model.txt');
  const secretVal = 'sk-proj-LiveSecret998877665544332211';
  fs.writeFileSync(path.join(root, 'task.md'), `Check key ${secretVal}`, 'utf8');
  const res = spawnSync(
    process.execPath,
    [path.join(pluginDir, 'scripts', 'codebuddy-text.cjs'), '--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'out'],
    { cwd: root, env: { ...process.env, USERPROFILE: profile, SEEN_OUT: seenFile }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const modelSaw = fs.readFileSync(seenFile, 'utf8');
  assert.doesNotMatch(modelSaw, /LiveSecret998877/, 'external CLI must never see raw secret');
  assert.match(modelSaw, /\[REDACTED_API_KEY_1\]/);
  const finalJson = JSON.parse(fs.readFileSync(path.join(root, 'out', 'result.json'), 'utf8'));
  assert.match(finalJson.result, /LiveSecret998877/, 'local returned result must restore secret cleanly');
  const statusRaw = fs.readFileSync(path.join(root, 'out', 'status.json'), 'utf8');
  assert.doesNotMatch(statusRaw, /LiveSecret998877/, 'status.json must never leak secret');
  assert.equal(JSON.parse(statusRaw).redactedCount, 1);
});

test('computeEfficiencyStats computes weekly free offload savings and rolling 7-call TTFT averages', () => {
  const cfg = configStore.createDefaultConfig();
  const now = Date.now();
  const recent = [];
  for (let i = 0; i < 9; i++) {
    recent.push({
      at: new Date(now - i * 60_000).toISOString(),
      channel: 'codebuddy',
      route: 'codebuddy/hy4flash-free',
      model: 'hy4flash-free',
      ok: true,
      durationMs: 2000 + i * 100,
      firstOutputMs: 900 + i * 50,
      inputTokens: 1000,
      outputTokens: 200,
      estimatedCredits: 0,
    });
  }
  recent.push({
    at: new Date(now - 30_000).toISOString(),
    channel: 'ofm-kilo',
    route: 'our-free-model/meta/muse-ember-1.1:free',
    model: 'meta/muse-ember-1.1:free',
    ok: true,
    durationMs: 1400,
    firstOutputMs: 600,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCredits: 0,
  });
  recent.push({
    at: new Date(now - 10_000).toISOString(),
    channel: 'codebuddy',
    route: 'codebuddy/deepseek-v4.1-flash',
    model: 'deepseek-v4.1-flash',
    ok: true,
    durationMs: 4200,
    firstOutputMs: 1800,
    inputTokens: 2000,
    outputTokens: 400,
    estimatedCredits: 0.03,
  });

  const stats = configStore.computeEfficiencyStats(cfg, { models: {}, recent }, [], now);
  assert.equal(stats.weeklyTotalCalls, 11);
  assert.equal(stats.weeklyFreeCalls, 10);
  assert.equal(stats.freeSharePct, 91);
  assert.ok(stats.estimatedCreditsSaved > 0.5);
  assert.equal(stats.fastestModel.route, 'our-free-model/meta/muse-ember-1.1:free');
  // Rolling window caps at latest 7 samples!
  assert.equal(stats.modelLatencies['codebuddy/hy4flash-free'].sampleCount, 7);
  assert.equal(stats.modelLatencies['codebuddy/hy4flash-free'].avgDurationMs, 2300);
  assert.equal(stats.modelLatencies['codebuddy/hy4flash-free'].avgTtftMs, 1050);
});

test('sliding-window health demotes 3x failing routes and OFM scanner discovers, probes, and imports new free models', async (t) => {
  const http = await import('node:http');
  const { once } = await import('node:events');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-scan-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Sliding window health score & auto-demotion after 3 consecutive failures
  const healthPath = path.join(tmp, 'health.json');
  const h = resilience.loadHealth(healthPath);
  const t0 = Date.now() - 60 * 60_000; // old failures so cooldown expired, testing demotion specifically
  resilience.recordRouteSuccess(h, 'route-bad', t0);
  resilience.recordRouteFailure(h, 'route-bad', { category: 'empty-output', nowMs: t0 + 1000 });
  resilience.recordRouteFailure(h, 'route-bad', { category: 'empty-output', nowMs: t0 + 2000 });
  const r3 = resilience.recordRouteFailure(h, 'route-bad', { category: 'empty-output', nowMs: t0 + 3000 });
  assert.equal(r3.needsRecheck, true);
  assert.equal(h.routes['route-bad'].successRatePct, 25); // 1 success / 4 outcomes

  const ordered = resilience.orderRoutesByHealth(['route-bad', 'route-good'], h, { nowMs: Date.now() });
  assert.deepEqual(ordered.active, ['route-good', 'route-bad'], '3x failing route must be demoted to tail');
  assert.deepEqual(ordered.demoted, ['route-bad']);

  // 2. Mock upstream Kilo catalog + chat completions server for scanner
  const server = http.createServer(async (req, res) => {
    if (req.url === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'vendor/new-fast-model:free', name: 'Vendor: New Fast (free)', pricing: { prompt: '0', completion: '0' }, context_length: 128000 },
          { id: 'vendor/new-429-model:free', name: 'Vendor: Busy (free)', pricing: { prompt: '0', completion: '0' } },
          { id: 'meta/muse-ember-1.1:free', name: 'Meta: Muse Ember 1.1 (free)', pricing: { prompt: '0', completion: '0' } },
        ],
      }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    if (model === 'vendor/new-429-model:free') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'RATE_LIMIT', message: 'busy' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const cfg = configStore.createDefaultConfig();
  configStore.saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: true });

  const scan = await ofmScanner.scanUpstreamFreeModels({
    config: cfg,
    healthPath,
    kiloCatalogUrl: `${base}/models`,
    kiloChatUrl: `${base}/chat/completions`,
    localGatewayBase: 'http://127.0.0.1:1',
    probeLimit: 5,
    timeoutMs: 3000,
  });
  assert.equal(scan.newCount, 2);
  assert.equal(scan.healthyNewCount, 1);
  const newFast = scan.candidates.find((c) => c.modelId === 'vendor/new-fast-model:free');
  const new429 = scan.candidates.find((c) => c.modelId === 'vendor/new-429-model:free');
  assert.equal(newFast.probeOk, true);
  assert.equal(new429.probeOk, false);
  assert.equal(new429.probeStatus, 'rate-limited');

  const applied = ofmScanner.applyScannedModelsToConfig([newFast], { configPath: cfgPath, teamMdPath: mdPath, healthPath });
  assert.equal(applied.added, 1);
  const reloadedCfg = configStore.loadConfig(cfgPath);
  assert.ok(reloadedCfg.models.some((m) => m.id === 'our-free-model/vendor/new-fast-model:free'));
  assert.match(fs.readFileSync(mdPath, 'utf8'), /vendor\/new-fast-model:free/);
});

test('context-slicer estimates bilingual tokens, escalates oversized light routes, and preserves head/tail/outline when slicing', () => {
  const head = '# 任务目标\n请分析核心模块。\n';
  const middle = Array.from({ length: 400 }, (_, i) =>
    i === 120 ? '## 中间关键章节\nexport async function computeImportantRule(x) { return x * 2; }\n' : `背景日志行 ${i}: ${'x'.repeat(90)}\n`,
  ).join('');
  const tail = '\n## 最终输出格式\n只返回 JSON 结果。';
  const hugePrompt = head + middle + tail;
  assert.ok(hugePrompt.length > 36000);

  const metrics = contextSlicer.estimatePromptMetrics(hugePrompt);
  assert.ok(metrics.estimatedTokens > 9000);

  // 1. Auto escalates light route when high-context fallback is available
  const escalated = contextSlicer.applyContextPolicy({
    prompt: hugePrompt,
    routes: ['codebuddy/hy4flash-free', 'codebuddy/minimax-m4'],
    policy: { enabled: true, lightCharThreshold: 32000, sliceTargetChars: 24000, strategy: 'auto' },
  });
  assert.equal(escalated.action, 'escalated');
  assert.equal(escalated.routes[0], 'codebuddy/minimax-m4');
  assert.equal(escalated.prompt.length, hugePrompt.length);

  // 2. Auto smart-slices when ONLY light routes are available (no escalation target)
  const sliced = contextSlicer.applyContextPolicy({
    prompt: hugePrompt,
    routes: ['our-free-model/meta/muse-ember-1.1:free'],
    policy: { enabled: true, lightCharThreshold: 32000, sliceTargetChars: 12000, strategy: 'auto' },
  });
  assert.equal(sliced.action, 'sliced');
  assert.ok(sliced.prompt.length < 13000);
  assert.match(sliced.prompt, /# 任务目标/);
  assert.match(sliced.prompt, /只返回 JSON 结果/);
  assert.match(sliced.prompt, /中间关键章节|computeImportantRule/);

  // 3. High-context primary route passes untouched
  const passHigh = contextSlicer.applyContextPolicy({
    prompt: hugePrompt,
    routes: ['codebuddy/minimax-m4'],
    policy: { enabled: true, lightCharThreshold: 32000, sliceTargetChars: 24000, strategy: 'auto' },
  });
  assert.equal(passHigh.action, 'pass');
});

test('atomic file locks block concurrent writes, reap dead locks, and task-envelope tracks touched files', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-lock-env-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const targetFile = path.join(tmp, 'src', 'index.js');

  // 1. Acquire lock, verify second concurrent acquire throws NAGI_FILE_LOCKED
  const lock1 = resilience.acquireFileLocks([targetFile], { ownerRoute: 'codex/gpt-6.2-sol', runtimeDir: tmp });
  assert.equal(resilience.listActiveFileLocks(tmp).length, 1);
  assert.throws(
    () => resilience.acquireFileLocks([targetFile], { ownerRoute: 'codebuddy/step-5', runtimeDir: tmp }),
    (err) => err?.code === 'NAGI_FILE_LOCKED',
  );
  lock1.release();
  assert.equal(resilience.listActiveFileLocks(tmp).length, 0);

  // 2. Stale dead-PID lock is automatically reaped
  const staleLockDir = resilience.getFileLocksDir(tmp);
  fs.mkdirSync(staleLockDir, { recursive: true });
  fs.writeFileSync(
    path.join(staleLockDir, 'stale.lock.json'),
    JSON.stringify({ filePath: targetFile, pid: 9999999, ownerRoute: 'dead-agent' }),
  );
  assert.equal(resilience.listActiveFileLocks(tmp).length, 0);

  // 3. Task Envelope injection & idempotency + directory diff snapshot
  const wrapped = taskEnvelope.wrapWithTaskEnvelope('请修复排序 Bug', { allowedFiles: [targetFile], isWritable: true });
  assert.equal(wrapped.injected, true);
  assert.match(wrapped.text, /修改文件清单/);
  assert.equal(taskEnvelope.wrapWithTaskEnvelope(wrapped.text).injected, false);

  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const before = taskEnvelope.snapshotDirectoryState(workDir);
  fs.writeFileSync(path.join(workDir, 'a.js'), 'console.log(1);');
  fs.writeFileSync(path.join(workDir, 'b.md'), '# doc');
  const diff = taskEnvelope.diffDirectorySnapshots(before, taskEnvelope.snapshotDirectoryState(workDir));
  assert.deepEqual(diff, ['a.js', 'b.md']);
  assert.deepEqual(
    taskEnvelope.extractTouchedFilesFromEnvelope('1. 修改文件清单：src/app.js, docs/guide.md\n2. 变更摘要：完成'),
    ['src/app.js', 'docs/guide.md'],
  );
});

test('route-learning matches implicit Route Hints, renders to team.md, and enforces Session Sticky Avoidance', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-learn-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stickyPath = path.join(tmp, 'session-avoidance.json');
  const cfg = configStore.createDefaultConfig();

  // 1. Implicit Route Hint matching
  const mTest = routeLearning.matchTaskRouteHint({ prompt: '请帮我给 src/auth.test.ts 补单测' }, cfg);
  assert.equal(mTest.taskId, 'standard-code');
  assert.ok(mTest.score >= 7, `expected glob+keyword score >= 7, got ${mTest.score}`);

  const mVision = routeLearning.matchTaskRouteHint({ prompt: '看一下这张报错截图 error.png', attachments: ['image/png'] }, cfg);
  assert.equal(mVision.taskId, 'vision');
  assert.ok(mVision.score >= 12);

  const mDoc = routeLearning.matchTaskRouteHint({ prompt: '把这两份 PRD 和 report.pdf 整理成周报' }, cfg);
  assert.equal(mDoc.taskId, 'long-doc');

  // Markdown sync includes Route Hints & routing policy line
  const md = configStore.renderTeamMarkdown(cfg);
  assert.match(md, /智能路由与同会话避坑/);
  assert.match(md, /\*\.test\.\*/);

  // 2. Failure classification for sticky modes
  assert.equal(resilience.classifyFailure({ message: 'Error: maximum context length exceeded' }), 'context-length-exceeded');
  assert.equal(resilience.classifyFailure({ message: 'SyntaxError: invalid JSON schema error' }), 'format-error');

  // 3. Session Sticky Avoidance lifecycle
  const sid = 'sess-test-1';
  const r1 = routeLearning.recordStickyOutcome({
    route: 'our-free-model/meta/muse-ember-1.1:free',
    taskScope: 'long-doc',
    category: 'context-length-exceeded',
    ok: false,
    sessionId: sid,
    filePath: stickyPath,
  });
  assert.equal(r1.avoided, true, 'context-length-exceeded should trigger avoidance immediately');

  // Format error requires threshold=2 hits
  const f1 = routeLearning.recordStickyOutcome({
    route: 'codebuddy/hy4flash-free',
    taskScope: 'standard-code',
    category: 'format-error',
    ok: false,
    sessionId: sid,
    filePath: stickyPath,
  });
  assert.equal(f1.avoided, false);
  const f2 = routeLearning.recordStickyOutcome({
    route: 'codebuddy/hy4flash-free',
    taskScope: 'standard-code',
    category: 'format-error',
    ok: false,
    sessionId: sid,
    filePath: stickyPath,
  });
  assert.equal(f2.avoided, true);

  // Filter skips avoided route & keeps healthy backup
  const filtered = routeLearning.filterRoutesByStickyAvoidance(
    ['codebuddy/hy4flash-free', 'codebuddy/deepseek-v4.1-flash'],
    { taskScope: 'standard-code', sessionId: sid, filePath: stickyPath },
  );
  assert.deepEqual(filtered.active, ['codebuddy/deepseek-v4.1-flash']);
  assert.equal(filtered.avoided.length, 1);

  // Fallback protection: if ALL candidates are avoided, keeps least-hit candidate instead of empty
  const allAvoided = routeLearning.filterRoutesByStickyAvoidance(
    ['codebuddy/hy4flash-free'],
    { taskScope: 'standard-code', sessionId: sid, filePath: stickyPath },
  );
  assert.deepEqual(allAvoided.active, ['codebuddy/hy4flash-free']);
  assert.equal(allAvoided.fallbackKept, true);

  // Success clears sticky avoidance for that route+scope
  routeLearning.recordStickyOutcome({
    route: 'codebuddy/hy4flash-free',
    taskScope: 'standard-code',
    ok: true,
    sessionId: sid,
    filePath: stickyPath,
  });
  const afterSuccess = routeLearning.filterRoutesByStickyAvoidance(
    ['codebuddy/hy4flash-free', 'codebuddy/deepseek-v4.1-flash'],
    { taskScope: 'standard-code', sessionId: sid, filePath: stickyPath },
  );
  assert.deepEqual(afterSuccess.active, ['codebuddy/hy4flash-free', 'codebuddy/deepseek-v4.1-flash']);

  // Clear all works
  assert.equal(routeLearning.listActiveStickyAvoidance({ filePath: stickyPath }).length, 1);
  const cleared = routeLearning.clearStickyAvoidance({ filePath: stickyPath });
  assert.equal(cleared.removed, 1);
  assert.equal(routeLearning.listActiveStickyAvoidance({ filePath: stickyPath }).length, 0);

  // 4. UI bundle contains Route Hint Tester & Sticky Avoidance card
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || path.join(mcpDir, 'ui', 'dist', 'app.html'), 'utf8');
  assert.match(html, /隐式路由分类测试/);
  assert.match(html, /同会话避坑记忆/);
});

test('arena-runner executes concurrent dual-route race, computes LCS line diff, persists, and adopts winner', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-arena-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. LCS diff summary accuracy
  const diff = arenaRunner.computeTextDiffSummary(
    '# 方案\n- 保持现有缓存\n- 使用 Redis 锁\n- 返回 200',
    '# 方案\n- 保持现有缓存\n- 使用 Postgres Advisory Lock\n- 返回 200',
  );
  assert.equal(diff.sameCount, 3);
  assert.equal(diff.onlyInACount, 1);
  assert.equal(diff.onlyInBCount, 1);
  assert.equal(diff.similarityPct, 60);
  assert.ok(diff.diffLines.some((l) => l.type === 'a-only' && /Redis/.test(l.text)));
  assert.ok(diff.diffLines.some((l) => l.type === 'b-only' && /Postgres/.test(l.text)));

  // 2. Concurrent race + persistence + adoption handoff
  const startedOrder = [];
  const race = await arenaRunner.runArenaRace({
    prompt: '请对比 Redis 锁与 Postgres Advisory Lock 的权衡',
    routeA: 'codebuddy/mimo-v2.6-pro',
    routeB: 'our-free-model/meta/muse-ember-1.1:free',
    runtimeDir: tmp,
    runnerOverride: async ({ side, route, label }) => {
      startedOrder.push(side);
      const delay = side === 'A' ? 60 : 15;
      await new Promise((r) => setTimeout(r, delay));
      const content =
        side === 'A'
          ? '# 建议方案\n- 优先 Redis 分布式锁\n- 性能高'
          : '# 建议方案\n- 优先 Postgres Advisory Lock\n- 无额外运维依赖';
      return {
        side,
        route,
        label,
        channel: side === 'A' ? 'codebuddy' : 'ofm',
        ok: true,
        exitCode: 0,
        state: 'completed',
        errorCategory: null,
        durationMs: delay * 10,
        firstOutputMs: delay * 3,
        chars: content.length,
        content,
      };
    },
  });

  assert.equal(startedOrder.length, 2);
  assert.equal(race.fasterSide, 'B');
  assert.ok(race.speedDeltaMs > 0);
  assert.equal(arenaRunner.listArenaRuns(tmp).length, 1);
  assert.equal(arenaRunner.getArenaRun(race.arenaId, tmp)?.arenaId, race.arenaId);

  const adopted = arenaRunner.adoptArenaResult({ arenaId: race.arenaId, side: 'B', runtimeDir: tmp });
  assert.equal(adopted.adoptedSide, 'B');
  assert.ok(fs.existsSync(adopted.handoffPath));
  assert.match(fs.readFileSync(adopted.handoffPath, 'utf8'), /Postgres Advisory Lock/);
  assert.equal(arenaRunner.getArenaRun(race.arenaId, tmp)?.adoptedSide, 'B');

  assert.equal(arenaRunner.deleteArenaRun(race.arenaId, tmp), true);
  assert.equal(arenaRunner.listArenaRuns(tmp).length, 0);

  // 3. UI bundle contains Arena controls
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || path.join(mcpDir, 'ui', 'dist', 'app.html'), 'utf8');
  assert.match(html, /双路并发赛马/);
  assert.match(html, /核心差异 Diff/);
});
