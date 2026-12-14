import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const pluginDir =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');
const mcpDir = path.join(pluginDir, 'mcp');
const requireFromMcp = createRequire(path.join(mcpDir, 'package.json'));

const { Client } = await import(`file:///${requireFromMcp.resolve('@modelcontextprotocol/sdk/client/index.js').replaceAll('\\', '/')}`);
const { StdioClientTransport } = await import(`file:///${requireFromMcp.resolve('@modelcontextprotocol/sdk/client/stdio.js').replaceAll('\\', '/')}`);
const graceMod = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'grace-timeout.mjs').replaceAll('\\', '/')}`);
const ticketMod = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'ticket-engine.mjs').replaceAll('\\', '/')}`);
const configStore = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'config-store.mjs').replaceAll('\\', '/')}`);
const runTracker = await import(`file:///${path.join(pluginDir, 'scripts', 'lib', 'run-tracker.mjs').replaceAll('\\', '/')}`);
const nagiDispatch = await import(`file:///${path.join(pluginDir, 'scripts', 'nagi-dispatch.mjs').replaceAll('\\', '/')}`);

test('grace-timeout enters grace period, extends on activity, and hard-times-out when stagnant', async () => {
  // 1. Stagnant run -> grace -> hard timeout
  let entered = 0;
  let hardTimedOut = 0;
  await new Promise((resolve) => {
    const t = graceMod.createGracefulTimer({
      softMs: 60,
      graceMs: 120,
      pollMs: 30,
      maxExtensions: 1,
      checkActivity: async () => ({ active: false }),
      onEnterGrace: () => { entered += 1; },
      onHardTimeout: () => { hardTimedOut += 1; t.stop(); resolve(); },
    });
  });
  assert.equal(entered, 1);
  assert.equal(hardTimedOut, 1);

  // 2. Active run during grace -> auto-extends without killing!
  let extended = 0;
  let killed = 0;
  await new Promise((resolve) => {
    let calls = 0;
    const t = graceMod.createGracefulTimer({
      softMs: 60,
      graceMs: 150,
      pollMs: 30,
      maxExtensions: 1,
      checkActivity: async () => {
        calls += 1;
        return calls === 1 ? { active: true, reason: 'cpu-active' } : { active: false };
      },
      onExtend: () => {
        extended += 1;
        t.stop();
        resolve();
      },
      onHardTimeout: () => { killed += 1; resolve(); },
    });
  });
  assert.equal(extended, 1);
  assert.equal(killed, 0);
});

test('ticket-engine expands @file slices, enforces ROI gate, strips CodeBuddy bloat, and formats Nagi Ticket v1', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-ticket-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sampleFile = path.join(tmp, 'demo.js');
  fs.writeFileSync(sampleFile, 'line1\nline2-target\nline3-target\nline4\n', 'utf8');

  const exp = ticketMod.expandCompactTaskPrompt({
    goal: '检查目标行',
    prompt: `请分析 @file:${sampleFile}#L2-L3 的逻辑`,
    cwd: tmp,
  });
  assert.match(exp.text, /line2-target/);
  assert.match(exp.text, /line3-target/);
  assert.doesNotMatch(exp.text, /line4/);
  assert.equal(exp.resolvedRefs.length, 1);

  // ROI gate: tiny prompt -> SELF_HANDLE; explicit force or hard problem -> DELEGATE
  const roiSmall = ticketMod.evaluateDelegationRoi({ prompt: '帮我把变量 a 改名为 b' });
  assert.equal(roiSmall.verdict, 'SELF_HANDLE');
  const roiForced = ticketMod.evaluateDelegationRoi({ prompt: '帮我把变量 a 改名为 b', forceDelegate: true });
  assert.equal(roiForced.verdict, 'DELEGATE');
  const roiHard = ticketMod.evaluateDelegationRoi({ prompt: '定位死锁', isHardProblem: true });
  assert.equal(roiHard.verdict, 'DELEGATE');

  // Clean CodeBuddy answer extraction
  const fakeCbJson = path.join(tmp, 'result.json');
  fs.writeFileSync(
    fakeCbJson,
    JSON.stringify([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<system-reminder>HUGE NOISE</system-reminder>' }] },
      { type: 'reasoning', rawContent: [{ type: 'reasoning_text', text: 'LONG THINKING...' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CLEAN_FINAL_ANSWER' }] },
    ]),
    'utf8',
  );
  const ansPath = path.join(tmp, 'answer.md');
  const clean = ticketMod.extractCleanCodeBuddyAnswer(fakeCbJson, ansPath);
  assert.equal(clean.text, 'CLEAN_FINAL_ANSWER');
  assert.equal(fs.readFileSync(ansPath, 'utf8').trim(), 'CLEAN_FINAL_ANSWER');

  // Savings + Fixed Ticket v1
  const savings = ticketMod.computeRunSavings({
    channel: 'ofm-kilo',
    route: 'our-free-model/meta/muse-ember-1.1:free',
    free: true,
    inputTokens: 1200,
    outputTokens: 800,
    ok: true,
  });
  assert.equal(savings.isFree, true);
  assert.equal(savings.savedAgTokens, 2300);
  const { ticket, markdown } = ticketMod.formatDeliveryTicket({
    status: 'OK',
    hitRoute: 'our-free-model/meta/muse-ember-1.1:free',
    durationMs: 2400,
    fallbackCount: 1,
    savings,
    summary: '已完成分析',
  });
  assert.equal(ticket.schema, 'nagi-ticket/v1');
  assert.match(markdown, /\[NAGI-TICKET v1/);
  assert.match(markdown, /净省 AG 1950 tok/);
});

test('nagi-dispatch auto-relays across Codex -> CodeBuddy -> OFM on failures and enforces drain shutdown', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-unified-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const healthPath = path.join(tmp, 'health.json');
  const ledgerPath = path.join(tmp, 'ledger.json');
  const cfg = configStore.createDefaultConfig();
  configStore.saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: true });

  const visited = [];
  const res = await nagiDispatch.runUnifiedDispatch({
    prompt: '请全面分析这份复杂架构并给出详细重构对比方案与落地步骤',
    routes: [
      'codex/gpt-6.2-sol',
      'codebuddy/deepseek-v4.1-flash',
      'our-free-model/meta/muse-ember-1.1:free',
    ],
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath,
    ledgerPath,
    runtimeDir: tmp,
    runnerOverride: async ({ routeId }) => {
      visited.push(routeId);
      if (routeId.startsWith('codex/')) {
        return { ok: false, route: routeId, state: 'rejected', errorCategory: 'quota-exceeded', durationMs: 120, content: '' };
      }
      if (routeId.startsWith('codebuddy/')) {
        return { ok: false, route: routeId, state: 'timed-out', errorCategory: 'timed-out', durationMs: 200, content: '' };
      }
      return {
        ok: true,
        route: routeId,
        channel: 'ofm-kilo',
        model: 'meta/muse-ember-1.1:free',
        state: 'completed',
        durationMs: 310,
        inputTokens: 900,
        outputTokens: 600,
        content: 'CROSS_CHANNEL_RELAY_SUCCESS',
      };
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(visited, [
    'codex/gpt-6.2-sol',
    'codebuddy/deepseek-v4.1-flash',
    'our-free-model/meta/muse-ember-1.1:free',
  ]);
  assert.equal(res.ticket.fallbackCount, 2);
  assert.equal(res.content, 'CROSS_CHANNEL_RELAY_SUCCESS');
  assert.ok(fs.existsSync(res.answerPath));

  // Verify draining blocks new dispatches cleanly
  cfg.draining = true;
  configStore.saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: false });
  const blocked = await nagiDispatch.runUnifiedDispatch({
    prompt: '任意新任务',
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath,
    ledgerPath,
    runtimeDir: tmp,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 4);
  assert.equal(blocked.verdict, 'BLOCKED');
});

test('MCP server exposes confirmation-free tools, active-run shutdown guard, and valid WPF HUD script', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v23-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(mcpDir, 'server.mjs')],
    env: {
      ...process.env,
      NAGI_UI_HTML: process.env.NAGI_UI_HTML || path.join(mcpDir, 'ui', 'dist', 'app.html'),
      NAGI_TEAM_CONFIG_PATH: path.join(tmp, 'team-config.json'),
      NAGI_TEAM_MD_PATH: path.join(tmp, 'team.md'),
      NAGI_PROFILES_PATH: path.join(tmp, 'profiles.json'),
      NAGI_RUNTIME_DIR: tmp,
      NAGI_USAGE_LEDGER_PATH: path.join(tmp, 'ledger.json'),
    },
  });
  const client = new Client({ name: 'test-v23', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => { await client.close(); });

  const toolNames = new Set((await client.listTools()).tools.map((x) => x.name));
  for (const required of ['nagi_dispatch', 'nagi_dispatch_batch', 'nagi_run_status', 'nagi_read_result', 'nagi_toggle_hud', 'nagi_runtime_ops']) {
    assert.ok(toolNames.has(required), `Missing MCP tool: ${required}`);
  }

  // Status check works with zero shell commands
  const st = await client.callTool({ name: 'nagi_run_status', arguments: {} });
  assert.ok(st.structuredContent?.summary);
  assert.equal(st.structuredContent.hud.supported, process.platform === 'win32');

  // Spawn dummy active run to test shutdown protection (Item #7)
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { windowsHide: true });
  t.after(() => { try { sleeper.kill('SIGKILL'); } catch {} });
  const activeRun = runTracker.createActiveRun(
    { channel: 'codebuddy', route: 'codebuddy/hy4flash-free', model: 'hy4flash-free', taskLabel: '停机保护测试', childPid: sleeper.pid },
    tmp,
  );
  t.after(() => activeRun.cleanup());

  const uiRes = await client.readResource({ uri: 'ui://nagi-team/control-panel.html' });
  const panelToken = uiRes.contents[0].text.match(/<meta name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(panelToken, 'panelToken must be present in UI HTML');

  const opened = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'get_state', payload: {}, panelToken },
  });
  const offCfg = structuredClone(opened.structuredContent.config);
  offCfg.enabled = false;
  const blockedSave = await client.callTool({
    name: 'nagi_config_manage',
    arguments: { action: 'save_config', payload: { config: offCfg }, panelToken },
  });
  assert.ok(blockedSave.structuredContent?.shutdownBlocked, 'Hard shutdown must be blocked while active run exists');
  assert.equal(blockedSave.structuredContent.config.enabled, true);

  // Enter graceful drain
  const drained = await client.callTool({
    name: 'nagi_runtime_ops',
    arguments: { op: 'safe_shutdown', payload: { mode: 'drain' }, panelToken },
  });
  assert.equal(drained.structuredContent.config.draining, true);
  assert.equal(drained.structuredContent.config.enabled, true);

  // Cancel drain
  const cancelledDrain = await client.callTool({
    name: 'nagi_runtime_ops',
    arguments: { op: 'safe_shutdown', payload: { mode: 'cancel-drain' }, panelToken },
  });
  assert.equal(cancelledDrain.structuredContent.config.draining, false);

  // Validate PowerShell WPF HUD syntax cleanly (zero parse errors!)
  const hudPath = path.join(pluginDir, 'scripts', 'nagi-hud.ps1');
  const psCheck = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${hudPath}', [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Host 'PS_SYNTAX_OK' }`],
    { encoding: 'utf8', timeout: 8000, windowsHide: true },
  );
  assert.equal(psCheck.status, 0, psCheck.stderr);
  assert.match(psCheck.stdout, /PS_SYNTAX_OK/);

  // Verify UI bundle contains v2.3 controls
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || path.join(mcpDir, 'ui', 'dist', 'app.html'), 'utf8');
  assert.match(html, /btnToggleHud/);
  assert.match(html, /btnKillAllRuns/);
  assert.match(html, /btnDrainShutdown/);
  assert.match(html, /btnSyncCodexModels/);
  assert.match(html, /btnToggleAutoDelegate/);
  assert.match(html, /今日净省 AG 等效/);
});

test('v2.3.1: Codex cache auto-sync, AGENTS.md mode linkage, and rw anti-overwrite guard', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v231-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const codexSync = await import(pathToFileURL(path.join(pluginDir, 'scripts', 'lib', 'codex-sync.mjs')).href);

  // 1. Codex models_cache sync promotes newly released flagship Astra without clobbering user toggles
  const fakeCachePath = path.join(tmp, 'models_cache.json');
  fs.writeFileSync(
    fakeCachePath,
    JSON.stringify({
      fetched_at: '2026-12-12T07:00:00Z',
      client_version: '0.180.0',
      models: [
        { slug: 'gpt-6.4-astra', display_name: 'GPT-6.4-Astra', visibility: 'list', supported_in_api: true, priority: 1, context_window: 300000, description: 'Next flagship.' },
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', supported_in_api: true, priority: 2, context_window: 500000, description: 'Go-to.' },
      ],
    }),
    'utf8',
  );
  const cfg = configStore.createDefaultConfig();
  cfg.models.find((m) => m.id === 'codex/gpt-6.2-sol').enabled = false; // user toggle must survive sync
  const synced = codexSync.syncCodexModelsIntoConfig(cfg, { cachePath: fakeCachePath });
  assert.equal(synced.changed, true);
  assert.ok(synced.added.includes('codex/gpt-6.4-astra'));
  assert.equal(synced.config.models.find((m) => m.id === 'codex/gpt-6.2-sol').enabled, false);
  assert.equal(synced.config.tasks.find((x) => x.id === 'complex-code').chain[0], 'codex/gpt-6.4-astra');

  // 2. AGENTS.md auto-sync reflects enabled/autoDelegate/off states cleanly
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const agentsPath = path.join(tmp, 'AGENTS.md');
  fs.mkdirSync(path.dirname(agentsPath), { recursive: true });
  configStore.saveConfig({ ...cfg, enabled: true, autoDelegate: true }, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });
  const autoRules = fs.readFileSync(agentsPath, 'utf8');
  assert.match(autoRules, /默认自动协同/);
  assert.match(autoRules, /无需用户口头要求/);

  configStore.saveConfig({ ...cfg, enabled: false }, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });
  const offRules = fs.readFileSync(agentsPath, 'utf8');
  assert.match(offRules, /总开关已关闭/);

  // 3. Anti-duplicate-overwrite guard stops blind relay when a writable attempt already touched files
  configStore.saveConfig({ ...cfg, enabled: true, autoDelegate: true }, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });
  const visited = [];
  const rwRes = await nagiDispatch.runUnifiedDispatch({
    prompt: '在 output/ 编写完整脚本',
    mode: 'rw',
    scope: ['output/demo.py'],
    routes: ['codebuddy/minimax-m4', 'codebuddy/step-5'],
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath: path.join(tmp, 'health.json'),
    ledgerPath: path.join(tmp, 'ledger.json'),
    runtimeDir: tmp,
    runnerOverride: async ({ routeId }) => {
      visited.push(routeId);
      return {
        ok: false,
        route: routeId,
        channel: 'codebuddy',
        model: routeId.split('/')[1],
        exitCode: 124,
        state: 'timed-out',
        errorCategory: 'timed-out',
        durationMs: 360000,
        touchedFiles: ['output/demo.py'],
        content: '',
      };
    },
  });
  assert.deepEqual(visited, ['codebuddy/minimax-m4'], 'Must NOT relay blindly when files were already written');
  assert.equal(rwRes.ticket.status, 'PARTIAL');

  // 4. Cat-Rides-Dragon built-in profile routes all 7 tasks purely to Codex with zero hollow routes
  const profiles = configStore.getBuiltInProfiles();
  const dragon = profiles.find((p) => p.id === 'cat-rides-dragon');
  assert.ok(dragon, 'cat-rides-dragon profile must exist');
  assert.equal(dragon.config.enabled, true);
  assert.equal(dragon.config.autoDelegate, true);
  assert.equal(dragon.config.channels.codex.enabled, true);
  assert.equal(dragon.config.channels.codebuddy.enabled, false);
  const dragonEval = configStore.evaluateAllTasks(dragon.config);
  assert.equal(dragonEval.summary.allBlocked, 0);
  assert.ok(dragonEval.tasks.every((x) => String(x.effectiveRoute || '').startsWith('codex/')));
});
