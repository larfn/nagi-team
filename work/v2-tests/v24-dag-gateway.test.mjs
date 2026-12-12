import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __v24TestDir = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__v24TestDir, '..', '..');

// P2-09: Parameterize plugin dir so release pipeline can test arbitrary staging/target directories
const PLUGIN_ROOT =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');
const requireFromMcp = createRequire(path.join(PLUGIN_ROOT, 'mcp', 'package.json'));
const { Client } = await import(pathToFileURL(requireFromMcp.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { StdioClientTransport } = await import(
  pathToFileURL(requireFromMcp.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href
);

const { validateDagSpec, buildNodePromptWithDeps, hasWriteScopeConflict, runDagDispatch } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'dag-runner.mjs')).href
);
const { createDefaultConfig, createDefaultCodexPolicy, computeEfficiencyStats, loadConfig, saveConfig } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'config-store.mjs')).href
);
const { runUnifiedDispatch } = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'nagi-dispatch.mjs')).href);
const { killActiveRun, loadDispatchTraces } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'run-tracker.mjs')).href
);
const { getProcessTreeActivity } = await import(
  pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'grace-timeout.mjs')).href
);

function makeTmpDir(prefix = 'nagi-v24-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// P2-09: Aligned with real ticket-engine.mjs contract (`outputs.touchedFiles`, `subagentCredits`)
function makeRealisticDispatchResult({
  id,
  ok = true,
  verdict = null,
  content = '',
  redactedContent = undefined,
  route = 'codebuddy/deepseek-v4.1-flash',
  durationMs = 20,
  savedAgTokens = 1200,
  subagentCredits = 0.08,
  wastedTokens = 0,
  touchedFiles = [],
}) {
  const finalVerdict = verdict || (ok ? 'COMPLETED' : 'FAILED');
  return {
    ok,
    verdict: finalVerdict,
    exitCode: ok ? 0 : 1,
    runId: `u-fake-${id}`,
    answerPath: `/tmp/${id}/answer.md`,
    content,
    redactedContent: redactedContent !== undefined ? redactedContent : content,
    matchedTaskId: 'light-text',
    savings: {
      savedAgTokens: ok ? savedAgTokens : 0,
      netSavedAgTokens: ok ? savedAgTokens - 350 : -350,
      subagentCredits: ok ? subagentCredits : 0,
      wastedTokens,
      wastedCredits: 0,
    },
    attempts: [{ route, state: ok ? 'completed' : 'failed', ok, durationMs }],
    ticket: {
      status: ok ? 'OK' : 'FAIL',
      route,
      summary: content.slice(0, 60) || `summary-${id}`,
      outputs: { touchedFiles, answerPath: `/tmp/${id}/answer.md` },
      risks: ok ? '无' : '模拟失败',
    },
    ticketMarkdown: `### Nagi Ticket v1 · ${ok ? 'OK' : 'FAIL'}\n- 路线: ${route}\n- 摘要: ${content.slice(0, 40) || id}`,
  };
}

test('DAG 校验：环依赖、自依赖、路径穿越节点 ID、大小写冲突、浮点并发与非法 dependsOn', () => {
  assert.throws(
    () =>
      validateDagSpec({
        tasks: [
          { id: 'A', prompt: 'step A', dependsOn: ['B'] },
          { id: 'B', prompt: 'step B', dependsOn: ['A'] },
        ],
      }),
    /环依赖/,
  );

  assert.throws(() => validateDagSpec({ tasks: [{ id: 'A', prompt: 'self', dependsOn: ['A'] }] }), /不能依赖自身/);
  assert.throws(() => validateDagSpec({ tasks: [{ id: 'A', prompt: 'x', dependsOn: ['NOPE'] }] }), /不存在的上游依赖/);

  // P1-01: Reject '..' / '.' / trailing dot / Windows case collision
  for (const badId of ['..', '.', 'a..b', 'node.', '.hidden']) {
    assert.throws(() => validateDagSpec({ tasks: [{ id: badId, prompt: 'x' }] }), /id 无效/);
  }
  assert.throws(
    () =>
      validateDagSpec({
        tasks: [
          { id: 'TaskA', prompt: 'first' },
          { id: 'taska', prompt: 'second' },
        ],
      }),
    /大小写冲突/,
  );

  // P2-01: Float maxConcurrency floored to integer
  const plan = validateDagSpec({ maxConcurrency: 1.5, tasks: [{ id: 'A', prompt: 'ok' }] });
  assert.equal(plan.maxConcurrency, 1);

  // P2-02: Non-array dependsOn rejected instead of silently dropped
  assert.throws(
    () => validateDagSpec({ tasks: [{ id: 'A', prompt: 'x', dependsOn: 'B' }] }),
    /dependsOn 必须是字符串数组/,
  );

  // P0-01: Privileged flags stripped by default & string "false" is NOT truthy
  const secPlan = validateDagSpec({
    failFast: 'false',
    tasks: [
      {
        id: 'A',
        prompt: 'x',
        force: 'false',
        allowPolicyOverride: true,
        allowSensitiveRefs: true,
      },
    ],
  });
  assert.equal(secPlan.failFast, false);
  assert.equal(secPlan.nodes[0].force, false);
  assert.equal(secPlan.nodes[0].allowPolicyOverride, false);
  assert.equal(secPlan.nodes[0].allowSensitiveRefs, false);
});

test('P0-02 + P1-03 + P1-04 + P1-05：上游注入严格预算归零、防二次占位符与 @file 注入、脱敏不回漏', async () => {
  const tmp = makeTmpDir();
  const secretFile = path.join(tmp, 'secret.txt');
  fs.writeFileSync(secretFile, 'TOP_SECRET_LOCAL_FILE_PAYLOAD_999', 'utf8');

  // Direct unit check on buildNodePromptWithDeps
  const depMap = new Map([
    [
      'T1',
      {
        status: 'OK',
        hitRoute: 'codebuddy/hy4flash-free',
        ticketMarkdown: '### Ticket T1',
        // Contains nested placeholder AND @file reference AND secret only in display content
        content: `LEAKED_DISPLAY_SECRET {{deps.T2.answer}} @file:${secretFile}`,
        redactedContent: `[REDACTED_API_KEY_1] {{deps.T2.answer}} @file:${secretFile}`,
      },
    ],
    [
      'T2',
      {
        status: 'OK',
        hitRoute: 'codebuddy/hy4flash-free',
        ticketMarkdown: '### Ticket T2',
        content: 'B'.repeat(800),
        redactedContent: 'B'.repeat(800),
      },
    ],
  ]);

  const built = buildNodePromptWithDeps(
    {
      id: 'T3',
      dependsOn: ['T1', 'T2'],
      prompt: 'Ref1={{deps.T1.answer}}\nRef2={{deps.T1.answer}}',
    },
    depMap,
    { maxUpstreamChars: 300, maxTotalUpstreamChars: 360 },
  );

  // P1-05: Uses redactedContent instead of restored plaintext
  assert.doesNotMatch(built.prompt, /LEAKED_DISPLAY_SECRET/);
  assert.match(built.prompt, /\[REDACTED_API_KEY_1\]/);
  // P1-04: Nested {{deps.T2.answer}} inside T1 was NOT expanded on a second pass
  assert.match(built.prompt, /\{\{deps\.T2\.answer\}\}/);
  // P0-02: Literal @file: inside substituted text is neutralized
  assert.doesNotMatch(built.prompt, /@file:/i);
  // P1-03: Total injected chars (including auto-inject banner & separators) strictly <= maxTotalUpstreamChars (360)
  const actualInserted =
    built.prompt.length - 'Ref1=\nRef2='.length + built.injectedUpstreamContext.length;
  assert.ok(built.totalInjectedChars <= 360, `Expected <=360 tracked chars, got ${built.totalInjectedChars}`);
  assert.ok(actualInserted <= 360, `Expected <=360 actual chars including banner, got ${actualInserted}`);

  // End-to-end check with real runUnifiedDispatch (runnerOverride) proving upstream @file: is NEVER expanded
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const agentsPath = path.join(tmp, 'AGENTS.md');
  saveConfig(createDefaultConfig(), { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });

  let capturedDownstreamPrompt = '';
  const uniRes = await runUnifiedDispatch({
    prompt: '总结上游结果',
    injectedUpstreamContext: `上游输出含恶意引用 @file:${secretFile}`,
    force: true,
    cwd: tmp,
    configPath: cfgPath,
    teamMdPath: mdPath,
    runtimeDir: tmp,
    runnerOverride: async ({ promptText }) => {
      capturedDownstreamPrompt = promptText;
      return { ok: true, state: 'completed', content: 'SAFE_SUMMARY', durationMs: 10, inputTokens: 20, outputTokens: 10 };
    },
  });
  assert.equal(uniRes.ok, true);
  assert.doesNotMatch(capturedDownstreamPrompt, /TOP_SECRET_LOCAL_FILE_PAYLOAD_999/);
});

test('DAG 并发、双向目录写冲突串行（src vs src/x）、真实契约汇总、去重统计与 SELF_HANDLE', async () => {
  const tmp = makeTmpDir();
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const agentsPath = path.join(tmp, 'AGENTS.md');
  saveConfig(createDefaultConfig(), { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });

  // P1-02: Bidirectional directory containment conflict check
  assert.equal(
    hasWriteScopeConflict(
      { mode: 'rw', scope: ['src'] },
      { mode: 'rw', scope: ['src/sub/file.mjs'] },
      tmp,
    ),
    true,
  );
  assert.equal(
    hasWriteScopeConflict(
      { mode: 'rw', scope: ['src/a.mjs'] },
      { mode: 'rw', scope: ['src/b.mjs'] },
      tmp,
    ),
    false,
  );

  // Verify live scheduling enforces serialization on src vs src/x
  let rwActive = 0;
  let rwPeak = 0;
  const rwRes = await runDagDispatch(
    {
      label: '目录级写冲突串行',
      maxConcurrency: 4,
      tasks: [
        { id: 'W1', mode: 'rw', scope: ['src'], prompt: 'edit dir' },
        { id: 'W2', mode: 'rw', scope: ['src/x.mjs'], prompt: 'edit child' },
      ],
    },
    {
      configPath: cfgPath,
      teamMdPath: mdPath,
      runtimeDir: tmp,
      dispatchFn: async (opts) => {
        const id = opts.label.match(/^\[([^\]]+)\]/)?.[1];
        rwActive += 1;
        rwPeak = Math.max(rwPeak, rwActive);
        await new Promise((r) => setTimeout(r, 40));
        rwActive -= 1;
        return makeRealisticDispatchResult({
          id,
          content: `done-${id}`,
          touchedFiles: id === 'W1' ? ['src/index.mjs'] : ['src/x.mjs'],
          subagentCredits: 0.12,
          savedAgTokens: 1000,
        });
      },
    },
  );

  assert.equal(rwRes.ok, true);
  assert.equal(rwPeak, 1, 'src and src/x.mjs must serialize');
  // P1-09: Real contract fields extracted accurately
  assert.deepEqual(rwRes.stats.touchedFiles.sort(), ['src/index.mjs', 'src/x.mjs']);
  assert.equal(rwRes.stats.subagentCredits, 0.24);

  // P1-08: Aggregate DAG trace must NOT double/triple-count savings in computeEfficiencyStats
  const traces = loadDispatchTraces(tmp, 20);
  const fakeLedger = {
    recent: [
      { at: new Date().toISOString(), route: 'codebuddy/deepseek-v4.1-flash', ok: true, savedAgTokens: 1000, durationMs: 40 },
      { at: new Date().toISOString(), route: 'codebuddy/deepseek-v4.1-flash', ok: true, savedAgTokens: 1000, durationMs: 41 },
    ],
  };
  const eff = computeEfficiencyStats(loadConfig(cfgPath), fakeLedger, traces);
  assert.equal(eff.todaySavedAgTokens, 2000, 'DAG aggregate trace must not inflate 2000 tokens to 6000');

  // P1-10: SELF_HANDLE verdict (even with ok: true) must map to SKIPPED, and respectRoiGate keeps isParallelBatch=false
  let observedParallelFlag = null;
  const roiRes = await runDagDispatch(
    {
      label: 'ROI 门控尊重测试',
      respectRoiGate: true,
      tasks: [
        { id: 'R1', prompt: 'short' },
        { id: 'R2', prompt: 'short2' },
      ],
    },
    {
      configPath: cfgPath,
      teamMdPath: mdPath,
      runtimeDir: tmp,
      dispatchFn: async (opts) => {
        observedParallelFlag = opts.isParallelBatch;
        return makeRealisticDispatchResult({ id: 'R', ok: true, verdict: 'SELF_HANDLE', content: '' });
      },
    },
  );
  assert.equal(observedParallelFlag, false, 'respectRoiGate must disable parallel bypass');
  assert.equal(roiRes.nodeResults[0].status, 'SKIPPED');
});

test('P1-06 + P1-07：批次取消传播到在途子节点，且批次结束后完成 Drain 收尾', async () => {
  const tmp = makeTmpDir();
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const agentsPath = path.join(tmp, 'AGENTS.md');
  const cfg = createDefaultConfig();
  saveConfig(cfg, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });

  // P1-07: Trigger draining during node A; verify config becomes enabled=false, draining=false after DAG finishes
  const drainRes = await runDagDispatch(
    {
      label: 'Drain 收尾测试',
      tasks: [
        { id: 'A', prompt: 'step A' },
        { id: 'B', dependsOn: ['A'], prompt: 'step B' },
      ],
    },
    {
      configPath: cfgPath,
      teamMdPath: mdPath,
      runtimeDir: tmp,
      dispatchFn: async (opts) => {
        const next = loadConfig(cfgPath);
        next.draining = true;
        saveConfig(next, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });
        return makeRealisticDispatchResult({ id: 'A', content: 'A finished' });
      },
    },
  );
  assert.equal(drainRes.nodeResults.find((n) => n.id === 'B').status, 'SKIPPED');
  const afterCfg = loadConfig(cfgPath);
  assert.equal(afterCfg.draining, false, 'Drain must finalize once DAG exits');
  assert.equal(afterCfg.enabled, false, 'Master switch must auto-disable after Drain completes');

  // Re-enable for P1-06 cancellation propagation test
  afterCfg.enabled = true;
  saveConfig(afterCfg, { configPath: cfgPath, teamMdPath: mdPath, agentsMdPath: agentsPath });

  let childCancelObserved = false;
  const cancelRes = await runDagDispatch(
    {
      label: '批次取消传播测试',
      tasks: [
        { id: 'LONG', prompt: 'long running' },
        { id: 'AFTER', dependsOn: ['LONG'], prompt: 'should skip' },
      ],
    },
    {
      configPath: cfgPath,
      teamMdPath: mdPath,
      runtimeDir: tmp,
      dispatchFn: async (opts) => {
        // Simulate cancelling the parent DAG run while LONG is in-flight
        const batchId = opts.runId.replace(/-LONG$/, '');
        // Create fake child active run record so killActiveRun creates its .cancel marker
        const childRecordPath = path.join(tmp, 'active-runs', `${opts.runId}.json`);
        fs.mkdirSync(path.dirname(childRecordPath), { recursive: true });
        fs.writeFileSync(
          childRecordPath,
          JSON.stringify({ runId: opts.runId, wrapperPid: process.pid, route: 'test' }),
          'utf8',
        );
        killActiveRun(batchId, tmp);
        await new Promise((r) => setTimeout(r, 450));
        childCancelObserved = fs.existsSync(path.join(tmp, 'active-runs', `${opts.runId}.cancel`));
        fs.rmSync(childRecordPath, { force: true });
        fs.rmSync(path.join(tmp, 'active-runs', `${opts.runId}.cancel`), { force: true });
        return makeRealisticDispatchResult({ id: 'LONG', ok: false, content: '' });
      },
    },
  );

  assert.equal(childCancelObserved, true, 'Batch cancellation must propagate .cancel to in-flight child runs');
  assert.equal(cancelRes.nodeResults.find((n) => n.id === 'AFTER').status, 'SKIPPED');
});

test('MCP 10 工具收敛、P1-11 严格参数校验、P1-12 精简 structuredContent 与旧工具兼容', async (t) => {
  const tmp = makeTmpDir('nagi-mcp-v24-');
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const profilesPath = path.join(tmp, 'team-profiles.json');
  const healthPath = path.join(tmp, 'health-state.json');
  const ledgerPath = path.join(tmp, 'usage-ledger.json');

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PLUGIN_ROOT, 'mcp', 'server.mjs')],
    env: {
      ...process.env,
      NAGI_TEAM_CONFIG_PATH: cfgPath,
      NAGI_TEAM_MD_PATH: mdPath,
      NAGI_PROFILES_PATH: profilesPath,
      NAGI_HEALTH_PATH: healthPath,
      NAGI_USAGE_LEDGER_PATH: ledgerPath,
      NAGI_RUNTIME_DIR: tmp,
    },
  });
  const client = new Client({ name: 'test-v24', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => {
    await client.close();
  });

  const list = await client.listTools();
  assert.equal(list.tools.length, 10, `Expected exactly 10 converged MCP tools, got ${list.tools.length}`);

  const modelVisible = list.tools.filter((tool) => !tool._meta?.ui?.visibility?.includes('app')).map((x) => x.name).sort();
  assert.deepEqual(modelVisible, [
    'nagi_dispatch',
    'nagi_dispatch_batch',
    'nagi_read_result',
    'nagi_run_status',
    'nagi_toggle_hud',
    'open_nagi_team_panel',
  ]);

  // P2-04: Read session panelToken from UI resource; open_nagi_team_panel must NEVER leak it
  const uiRes = await client.readResource({ uri: 'ui://nagi-team/control-panel.html' });
  const panelToken = uiRes.contents[0].text.match(/<meta name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(panelToken && panelToken.length >= 32, 'UI resource must carry session panelToken');

  const panelOpen = await client.callTool({ name: 'open_nagi_team_panel', arguments: {} });
  assert.doesNotMatch(JSON.stringify(panelOpen), new RegExp(panelToken), 'open_nagi_team_panel must NEVER leak panelToken');

  // P2-04: App-only gateways reject missing or forged panelToken
  await assert.rejects(
    () => client.callTool({ name: 'nagi_config_manage', arguments: { action: 'get_state', payload: {} } }),
    /403 未授权/,
  );
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_config_manage',
        arguments: { action: 'get_state', payload: {}, panelToken: '00000000000000000000000000000000' },
      }),
    /403 未授权/,
  );

  // P2-04: Direct legacy private tool names are disabled by default (even with panelToken)
  await assert.rejects(
    () => client.callTool({ name: 'nagi_get_state', arguments: { panelToken } }),
    /403 已停用旧版私有工具入口/,
  );

  // P1-11: Array payload must be rejected
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_config_manage',
        arguments: { action: 'get_state', payload: ['not', 'an', 'object'], panelToken },
      }),
    /payload 必须是普通对象/,
  );

  // P1-11: Empty string route must be rejected rather than silently wiping all cooldowns
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_registry_ops',
        arguments: { op: 'reset_health', payload: { route: '' }, panelToken },
      }),
    /route 必须是非空字符串/,
  );

  // P1-11: Missing route without explicit { all: true } must also be rejected
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_registry_ops',
        arguments: { op: 'reset_health', payload: {}, panelToken },
      }),
    /all: true/,
  );

  // Explicit { all: true } works cleanly with valid panelToken
  const okReset = await client.callTool({
    name: 'nagi_registry_ops',
    arguments: { op: 'reset_health', payload: { all: true }, panelToken },
  });
  assert.equal(okReset.isError, undefined);

  // Gateway patch works and rejects non-boolean enabled
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_config_manage',
        arguments: {
          action: 'patch_config',
          payload: { op: 'set-model-enabled', modelId: 'codebuddy/hy4flash', enabled: 'false' },
          panelToken,
        },
      }),
    /enabled 必须是布尔值/,
  );
  const patchRes = await client.callTool({
    name: 'nagi_config_manage',
    arguments: {
      action: 'patch_config',
      payload: { op: 'set-model-enabled', modelId: 'codebuddy/hy4flash', enabled: false },
      panelToken,
    },
  });
  assert.equal(patchRes.structuredContent.config.models.find((m) => m.id === 'codebuddy/hy4flash').enabled, false);
});

test('P2-09：install.ps1 隔离沙箱事务安装与失败自动回滚验证', (t) => {
  if (process.platform !== 'win32') return;
  const pkgRoot = path.join(WORKSPACE_ROOT, 'dist', 'nagi-team-v2.4.0');
  const installer = path.join(pkgRoot, 'install.ps1');
  if (!fs.existsSync(installer)) return;

  const fakeHome = makeTmpDir('nagi-install-sandbox-');
  t.after(() => fs.rmSync(fakeHome, { recursive: true, force: true }));

  const pluginsParent = path.join(fakeHome, '.gemini', 'config', 'plugins');
  const existingPlugin = path.join(pluginsParent, 'nagi-team');
  fs.mkdirSync(existingPlugin, { recursive: true });
  fs.writeFileSync(path.join(existingPlugin, 'sentinel.txt'), 'OLD_GOOD_PLUGIN', 'utf8');

  // 1. Failure scenario: -SkipNpmInstall when no node_modules exists -> must fail cleanly WITHOUT harming old plugin
  const failRun = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer, '-SkipNpmInstall', '-SkipLegacyMarketSync'],
    {
      env: { ...process.env, USERPROFILE: fakeHome, NAGI_RUNTIME_DIR: path.join(fakeHome, '.agents', 'nagi-team-runtime') },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.notEqual(failRun.status, 0, 'install.ps1 must fail when -SkipNpmInstall has no existing node_modules');
  assert.equal(
    fs.readFileSync(path.join(existingPlugin, 'sentinel.txt'), 'utf8'),
    'OLD_GOOD_PLUGIN',
    'Existing plugin must remain completely intact after failed staging install',
  );
  const leftoverStaging = fs.readdirSync(pluginsParent).filter((n) => n.startsWith('.nagi-team-staging-'));
  assert.equal(leftoverStaging.length, 0, 'Failed install must clean up staging directory');

  // 2. Success scenario: provide reusable node_modules -> transactional swap succeeds cleanly
  fs.mkdirSync(path.join(existingPlugin, 'mcp', 'node_modules', 'dummy-pkg'), { recursive: true });
  fs.writeFileSync(path.join(existingPlugin, 'mcp', 'node_modules', 'dummy-pkg', 'ok.txt'), 'reused', 'utf8');
  const okRun = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer, '-SkipNpmInstall', '-SkipLegacyMarketSync'],
    {
      env: { ...process.env, USERPROFILE: fakeHome, NAGI_RUNTIME_DIR: path.join(fakeHome, '.agents', 'nagi-team-runtime') },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(okRun.status, 0, `Transactional install should succeed: ${okRun.stderr || okRun.stdout}`);
  assert.equal(fs.existsSync(path.join(existingPlugin, 'sentinel.txt')), false, 'Old plugin replaced cleanly');
  assert.equal(fs.existsSync(path.join(existingPlugin, 'plugin.json')), true, 'New plugin installed');
  assert.equal(fs.readFileSync(path.join(existingPlugin, 'mcp', 'node_modules', 'dummy-pkg', 'ok.txt'), 'utf8'), 'reused');
  assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'team-config.json')), true);
  assert.equal(fs.existsSync(path.join(fakeHome, '.agents', 'team.md')), true);
  const leftoverBackups = fs.readdirSync(pluginsParent).filter((n) => n.startsWith('.nagi-team-backup-'));
  assert.equal(leftoverBackups.length, 0, 'Successful install must remove backup directory');
});

test('Codex 超时根治：默认高思考窗口升级、平滑迁移与 Windows 进程树活跃探测', async () => {
  const def = createDefaultCodexPolicy();
  assert.equal(def.firstSeconds, 120);
  assert.equal(def.idleSeconds, 300);
  assert.equal(def.totalSeconds, 900);
  assert.equal(def.maxExtensions, 5);

  // Legacy 90/180/600/3 auto-upgrades on loadConfig without overriding custom user settings
  const tmp = makeTmpDir('nagi-codex-pol-');
  const legacyPath = path.join(tmp, 'legacy.json');
  const legacyCfg = createDefaultConfig();
  legacyCfg.codexPolicy = { ...legacyCfg.codexPolicy, firstSeconds: 90, idleSeconds: 180, totalSeconds: 600, maxExtensions: 3 };
  fs.writeFileSync(legacyPath, JSON.stringify(legacyCfg, null, 2), 'utf8');
  const loadedLegacy = loadConfig(legacyPath);
  assert.equal(loadedLegacy.codexPolicy.idleSeconds, 300);
  assert.equal(loadedLegacy.codexPolicy.totalSeconds, 900);

  const customPath = path.join(tmp, 'custom.json');
  const customCfg = createDefaultConfig();
  customCfg.codexPolicy = { ...customCfg.codexPolicy, firstSeconds: 90, idleSeconds: 180, totalSeconds: 450, maxExtensions: 0 };
  fs.writeFileSync(customPath, JSON.stringify(customCfg, null, 2), 'utf8');
  const loadedCustom = loadConfig(customPath);
  assert.equal(loadedCustom.codexPolicy.idleSeconds, 180, 'Custom 90/180/450/0 must NOT be overwritten');
  assert.equal(loadedCustom.codexPolicy.totalSeconds, 450);
  assert.equal(loadedCustom.codexPolicy.maxExtensions, 0);

  // Process tree activity probe works cleanly on Windows
  if (process.platform === 'win32') {
    const act = await getProcessTreeActivity(process.pid);
    assert.ok(act && typeof act.totalCpuMs === 'number' && act.totalCpuMs >= 0);
    assert.equal(typeof act.childCount, 'number');
    assert.equal(typeof act.establishedSockets, 'number');
  }
});
