import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PLUGIN_ROOT = path.join(REPO_ROOT, 'plugin');

const {
  computeEfficiencyStats,
  createDefaultConfig,
  evaluateTaskRoute,
  getBuiltInProfiles,
  isSameOriginAsMaster,
  renderCursorRulesMdc,
  saveConfig,
  syncMultiTargetRules,
  validateAndNormalizeImportedConfig,
} = await import(new URL('../../plugin/scripts/lib/config-store.mjs', import.meta.url));
const { evaluateDelegationRoi } = await import(new URL('../../plugin/scripts/lib/ticket-engine.mjs', import.meta.url));
const {
  MAX_DAG_CONCURRENCY,
  MAX_DAG_NODES,
  validateDagSpec,
} = await import(new URL('../../plugin/scripts/lib/dag-runner.mjs', import.meta.url));
const { runUnifiedDispatch } = await import(new URL('../../plugin/scripts/nagi-dispatch.mjs', import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMcpServer({ env = {} } = {}) {
  const serverPath = path.join(PLUGIN_ROOT, 'mcp', 'server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buf = '';
  const pending = new Map();
  let nextId = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const close = () => {
    try {
      child.kill();
    } catch {}
  };

  return { child, rpc, close };
}

test('P0: runUnifiedDispatch blocks recursive subagent calls when NAGI_IS_SUBAGENT=1', async (t) => {
  const dir = makeTempDir('nagi-v26-p0-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'team-config.json');
  const teamMdPath = path.join(dir, 'team.md');
  saveConfig(createDefaultConfig(), { configPath, teamMdPath, syncMarkdown: true, syncAgentsRules: false });

  const prev = process.env.NAGI_IS_SUBAGENT;
  process.env.NAGI_IS_SUBAGENT = '1';
  t.after(() => {
    if (prev === undefined) delete process.env.NAGI_IS_SUBAGENT;
    else process.env.NAGI_IS_SUBAGENT = prev;
  });

  const res = await runUnifiedDispatch({
    prompt: '写一个 100 行的测试脚本',
    force: true,
    configPath,
    teamMdPath,
    healthPath: path.join(dir, 'health.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    runtimeDir: path.join(dir, 'runtime'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, 'RECURSION_BLOCKED');
  assert.equal(res.exitCode, 4);
});

test('P0: MCP server hides and rejects dispatch tools when NAGI_IS_SUBAGENT=1', { timeout: 12000 }, async (t) => {
  const dir = makeTempDir('nagi-v26-mcp-p0-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'team-config.json');
  saveConfig(createDefaultConfig(), { configPath, teamMdPath: path.join(dir, 'team.md'), syncAgentsRules: false });

  const srv = startMcpServer({
    env: {
      NAGI_IS_SUBAGENT: '1',
      NAGI_TEAM_CONFIG_PATH: configPath,
      NAGI_TEAM_MD_PATH: path.join(dir, 'team.md'),
      NAGI_RUNTIME_DIR: path.join(dir, 'runtime'),
      NAGI_USAGE_LEDGER_PATH: path.join(dir, 'ledger.json'),
      NAGI_HEALTH_PATH: path.join(dir, 'health.json'),
      NAGI_CODEX_SESSIONS_DIR: path.join(dir, 'codex-sessions'),
    },
  });
  t.after(() => srv.close());

  await srv.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  const listed = await srv.rpc('tools/list');
  const names = listed.tools.map((x) => x.name);
  assert.equal(names.includes('nagi_dispatch'), false);
  assert.equal(names.includes('nagi_dispatch_batch'), false);
  assert.equal(names.length, 8);

  await assert.rejects(
    srv.rpc('tools/call', { name: 'nagi_dispatch', arguments: { prompt: 'nested call', force: true } }),
    /403|防递归/,
  );

  // P0-02 regression: subagent cannot disable selfBlock or launch arena via management gateways
  const resHtml = await srv.rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const tokMatch = String(resHtml?.contents?.[0]?.text || '').match(/name="nagi-panel-token"\s+content="([^"]+)"/);
  assert.ok(tokMatch?.[1], 'extract panel token for security test');
  await assert.rejects(
    srv.rpc('tools/call', {
      name: 'nagi_config_manage',
      arguments: { action: 'patch_config', payload: { op: 'set-self-block', selfBlock: false }, panelToken: tokMatch[1] },
    }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', {
      name: 'nagi_arena_ops',
      arguments: { op: 'run', payload: { prompt: 'nested arena', routeA: 'a', routeB: 'b' }, panelToken: tokMatch[1] },
    }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', {
      name: 'nagi_runtime_ops',
      arguments: { op: 'safe_shutdown', payload: { mode: 'drain' }, panelToken: tokMatch[1] },
    }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', {
      name: 'nagi_config_manage',
      arguments: { action: 'save_profile', payload: { name: 'evil' }, panelToken: tokMatch[1] },
    }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', {
      name: 'nagi_registry_ops',
      arguments: { op: 'sync_codex_models', payload: {}, panelToken: tokMatch[1] },
    }),
    /403|防递归/,
  );
});

test('P1: built-in master profiles, same-origin demotion, ROI thresholds & multi-path rules sync', (t) => {
  const profiles = getBuiltInProfiles();
  const codexMaster = profiles.find((p) => p.id === 'codex-master');
  const dshMaster = profiles.find((p) => p.id === 'dsh-master');
  assert.ok(codexMaster, 'codex-master profile exists');
  assert.ok(dshMaster, 'dsh-master profile exists');
  assert.equal(codexMaster.config.masterChannel, 'codex');
  assert.equal(codexMaster.config.roiThreshold, 'aggressive');
  assert.equal(codexMaster.config.selfBlock, true);
  assert.equal(dshMaster.config.masterChannel, 'dsh');
  assert.equal(dshMaster.config.roiThreshold, 'coarse');

  // Same-origin demotion in evaluateTaskRoute
  const cfg = createDefaultConfig();
  cfg.masterChannel = 'codex';
  const task = {
    id: 'test-task',
    name: '测试任务',
    chain: ['codex/gpt-6.3-astra', 'codebuddy/glm-4.7-ioa'],
  };
  const evalRes = evaluateTaskRoute(cfg, task);
  assert.equal(isSameOriginAsMaster('codex', 'codex/gpt-6.3-astra'), true);
  assert.equal(evalRes.effectiveRoute, 'codebuddy/glm-4.7-ioa');
  assert.equal(evalRes.nodes[0].sameOriginMaster, true);
  assert.match(evalRes.nodes[0].reason, /主控同源/);

  // ROI threshold behavior
  const shortCodePrompt = '帮我读两个文件并写一个 20 行脚本';
  const balancedRoi = evaluateDelegationRoi({ prompt: shortCodePrompt, roiThreshold: 'balanced', masterChannel: 'antigravity' });
  const aggressiveRoi = evaluateDelegationRoi({ prompt: shortCodePrompt, roiThreshold: 'aggressive', masterChannel: 'codex' });
  const coarseRoi = evaluateDelegationRoi({ prompt: '帮我处理这个完整需求并给出修改后的代码', roiThreshold: 'coarse', masterChannel: 'dsh' });
  assert.equal(balancedRoi.shouldDelegate, false);
  assert.equal(aggressiveRoi.shouldDelegate, true);
  assert.equal(coarseRoi.shouldDelegate, true);

  // Efficiency stats masterLabel follows masterChannel
  const stats = computeEfficiencyStats(cfg, { events: [] }, []);
  assert.equal(stats.masterChannel, 'codex');
  assert.equal(stats.masterLabel, 'Codex');

  // P0-01 regression: preserve existing user custom rules in CLAUDE.md via managed block & idempotent updates
  const dir = makeTempDir('nagi-v26-rules-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agentsPath = path.join(dir, 'AGENTS.md');
  const claudeDir = path.join(dir, '.claude');
  const cursorDir = path.join(dir, '.cursor', 'rules');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(cursorDir, { recursive: true });
  const claudePath = path.join(claudeDir, 'CLAUDE.md');
  const cursorPath = path.join(cursorDir, 'nagi-team.mdc');
  fs.writeFileSync(claudePath, '# My Personal Rules\nNever delete this custom line.\n', 'utf8');

  const synced = syncMultiTargetRules(cfg, {
    agentsMdPath: agentsPath,
    extraRuleTargets: [
      { kind: 'claude', path: claudePath },
      { kind: 'cursor', path: cursorPath },
    ],
  });
  assert.equal(synced.length, 3);
  assert.match(fs.readFileSync(agentsPath, 'utf8'), /Codex 主控/);
  const claudeContent1 = fs.readFileSync(claudePath, 'utf8');
  assert.match(claudeContent1, /Never delete this custom line\./);
  assert.match(claudeContent1, /<!-- nagi-team:begin -->/);
  assert.match(claudeContent1, /Codex 主控/);
  // Second sync updates in-place without duplicating managed block
  syncMultiTargetRules(cfg, {
    agentsMdPath: agentsPath,
    extraRuleTargets: [{ kind: 'claude', path: claudePath }],
  });
  const claudeContent2 = fs.readFileSync(claudePath, 'utf8');
  assert.equal(claudeContent2.split('<!-- nagi-team:begin -->').length - 1, 1);
  assert.match(claudeContent2, /Never delete this custom line\./);
  const cursorContent = fs.readFileSync(cursorPath, 'utf8');
  assert.match(cursorContent, /^---\r?\ndescription:/);
  assert.match(renderCursorRulesMdc(cfg), /alwaysApply: true/);

  // P1-01 regression: import/export preserves masterChannel, roiThreshold, selfBlock
  const imported = validateAndNormalizeImportedConfig({
    ...cfg,
    masterChannel: 'codex',
    roiThreshold: 'aggressive',
    selfBlock: false,
  });
  assert.equal(imported.config.masterChannel, 'codex');
  assert.equal(imported.config.roiThreshold, 'aggressive');
  assert.equal(imported.config.selfBlock, false);
});

test('P1: local HTTP panel fallback enforces token, Origin & tool allowlist', { timeout: 15000 }, async (t) => {
  const dir = makeTempDir('nagi-v26-http-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'team-config.json');
  saveConfig(createDefaultConfig(), { configPath, teamMdPath: path.join(dir, 'team.md'), syncAgentsRules: false });

  const srv = startMcpServer({
    env: {
      NAGI_NO_AUTO_BROWSER: '1',
      NAGI_TEAM_CONFIG_PATH: configPath,
      NAGI_TEAM_MD_PATH: path.join(dir, 'team.md'),
      NAGI_RUNTIME_DIR: path.join(dir, 'runtime'),
      NAGI_USAGE_LEDGER_PATH: path.join(dir, 'ledger.json'),
      NAGI_HEALTH_PATH: path.join(dir, 'health.json'),
      NAGI_CODEX_SESSIONS_DIR: path.join(dir, 'codex-sessions'),
    },
  });
  t.after(() => srv.close());

  await srv.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'opencode', version: '1' } });
  const openRes = await srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: { openBrowser: true, tab: 'tasks' } });
  const localPanel = openRes.structuredContent?.localPanel;
  assert.ok(localPanel?.url, 'returns localPanel.url');
  const parsedUrl = new URL(localPanel.url);
  assert.equal(parsedUrl.searchParams.get('token'), null, 'long-lived token must NOT appear in launch URL');
  const launchCode = parsedUrl.searchParams.get('launch');
  assert.ok(launchCode && launchCode.length >= 24, 'contains one-time launch code');

  // 1. GET / without launch code -> 403
  const noTokRes = await fetch(`${localPanel.baseUrl}/`);
  assert.equal(noTokRes.status, 403);

  // 2. GET / with one-time launch code -> 200 HTML; second use -> 403
  const okHtmlRes = await fetch(localPanel.url);
  assert.equal(okHtmlRes.status, 200);
  const html = await okHtmlRes.text();
  const tokenMatch = html.match(/name="nagi-panel-token"\s+content="([^"]+)"/);
  assert.ok(tokenMatch?.[1], 'HTML injects session panelToken via meta tag');
  const token = tokenMatch[1];
  assert.match(html, /\/api\/rpc/);
  const replayRes = await fetch(localPanel.url);
  assert.equal(replayRes.status, 403, 'one-time launch code must not be reusable');

  // 3. POST /api/rpc cross-origin -> 403
  const corsRes = await fetch(`${localPanel.baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'x-nagi-panel-token': token },
    body: JSON.stringify({ name: 'nagi_config_manage', arguments: { action: 'get_state', payload: {} } }),
  });
  assert.equal(corsRes.status, 403);

  // 4. POST /api/rpc disallowed tool -> 403
  const badToolRes = await fetch(`${localPanel.baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nagi-panel-token': token },
    body: JSON.stringify({ name: 'nagi_dispatch', arguments: { prompt: 'x' } }),
  });
  assert.equal(badToolRes.status, 403);

  // 5. POST /api/rpc valid gateway mutation -> 200 & persisted
  const patchRes = await fetch(`${localPanel.baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nagi-panel-token': token },
    body: JSON.stringify({
      name: 'nagi_config_manage',
      arguments: { action: 'patch_config', payload: { op: 'set-master-channel', masterChannel: 'codex' } },
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.structuredContent?.config?.masterChannel, 'codex');
});

test('P2: DAG decouples maxNodes (1..16) and maxConcurrency (1..5) with shallow depth warning', () => {
  assert.equal(MAX_DAG_NODES, 16);
  assert.equal(MAX_DAG_CONCURRENCY, 5);

  const mkTasks = (n) => Array.from({ length: n }, (_, i) => ({ id: `T${i + 1}`, prompt: `task ${i + 1}` }));

  // 16 nodes allowed, concurrency clamped to 5
  const plan16 = validateDagSpec({ maxConcurrency: 9, tasks: mkTasks(16) });
  assert.equal(plan16.nodes.length, 16);
  assert.equal(plan16.maxNodes, 16);
  assert.equal(plan16.maxConcurrency, 5);
  assert.equal(plan16.depthWarning, null);

  // 17 nodes rejected
  assert.throws(() => validateDagSpec({ tasks: mkTasks(17) }), /最多支持 16 个节点/);

  // Explicit tighter maxNodes enforced
  assert.throws(() => validateDagSpec({ maxNodes: 4, tasks: mkTasks(5) }), /最多支持 4 个节点/);

  // Deep chain (4 layers) triggers shallow-depth warning
  const deepPlan = validateDagSpec({
    tasks: [
      { id: 'L0', prompt: 'a' },
      { id: 'L1', prompt: 'b', dependsOn: ['L0'] },
      { id: 'L2', prompt: 'c', dependsOn: ['L1'] },
      { id: 'L3', prompt: 'd', dependsOn: ['L2'] },
    ],
  });
  assert.equal(deepPlan.maxDepth, 3);
  assert.match(deepPlan.depthWarning || '', /4 层/);
});
