import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const PLUGIN_ROOT =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');

const runTracker = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'run-tracker.mjs')).href);
const nagiDispatch = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'nagi-dispatch.mjs')).href);
const dagRunner = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'dag-runner.mjs')).href);
const configStore = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'config-store.mjs')).href);
const resilience = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'resilience.mjs')).href);

const mcpRequire = createRequire(path.join(PLUGIN_ROOT, 'mcp', 'package.json'));
const { Client } = mcpRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = mcpRequire('@modelcontextprotocol/sdk/client/stdio.js');

test('1. pruneRuntimeArtifacts reaps dead locks, aged runs, and orphan temps while preserving active runs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-prune-'));
  try {
    const locksDir = path.join(tmp, 'file-locks');
    const runsDir = path.join(tmp, 'runs');
    fs.mkdirSync(locksDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    // Dead PID lock -> must be reaped
    const deadLock = path.join(locksDir, 'dead.lock');
    fs.writeFileSync(deadLock, JSON.stringify({ pid: 999999, acquiredAt: new Date().toISOString() }), 'utf8');
    // Live current-PID lock -> must be preserved
    const liveLock = path.join(locksDir, 'live.lock');
    fs.writeFileSync(liveLock, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), 'utf8');

    // Orphan .tmp older than 2 hours -> must be reaped
    const oldTmp = path.join(tmp, 'orphan.tmp');
    fs.writeFileSync(oldTmp, 'x', 'utf8');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);

    // 4 runs: 1 active (aged 10d, must survive), 1 aged 10d inactive (prune), 2 fresh (keep 1 due to maxRuns=2 with active)
    const activeDir = path.join(runsDir, 'run-active-old');
    const oldDeadDir = path.join(runsDir, 'run-old-dead');
    const fresh1 = path.join(runsDir, 'run-fresh-1');
    const fresh2 = path.join(runsDir, 'run-fresh-2');
    for (const d of [activeDir, oldDeadDir, fresh1, fresh2]) fs.mkdirSync(d, { recursive: true });

    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000);
    fs.utimesSync(activeDir, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(oldDeadDir, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(fresh1, fiveMinAgo, fiveMinAgo);

    const active = runTracker.createActiveRun(
      { runId: 'run-active-old', outDir: activeDir, channel: 'codex', route: 'codex/gpt-6.3-astra', model: 'gpt-6.3-astra' },
      tmp,
    );
    try {
      const res = runTracker.pruneRuntimeArtifacts({
        runtimeDir: tmp,
        maxRuns: 2,
        maxAgeDays: 7,
        maxLockAgeHours: 24,
      });
      assert.equal(res.removedLocks, 1);
      assert.equal(res.removedTemps, 1);
      assert.equal(res.removedRuns, 1);
      assert.equal(fs.existsSync(deadLock), false);
      assert.equal(fs.existsSync(liveLock), true);
      assert.equal(fs.existsSync(oldTmp), false);
      assert.equal(fs.existsSync(activeDir), true, 'active run directory must never be pruned');
      assert.equal(fs.existsSync(oldDeadDir), false, 'aged inactive run directory must be pruned');
    } finally {
      active.cleanup();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. resumeFromRunId extracts Codex threadId natively, carries partial output for non-Codex, and rejects traversal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-resume-'));
  try {
    const cfgPath = path.join(tmp, 'team-config.json');
    const mdPath = path.join(tmp, 'team.md');
    const healthPath = path.join(tmp, 'health.json');
    const ledgerPath = path.join(tmp, 'ledger.json');
    configStore.saveConfig(configStore.createDefaultConfig(), { configPath: cfgPath, teamMdPath: mdPath, syncAgentsRules: false });

    // Reject path traversal
    assert.throws(() => nagiDispatch.resolveResumeContext('../evil', tmp), /无效的 resumeFromRunId/);

    // 2a. Seed an interrupted Codex trace with threadId
    const prevCodexDir = path.join(tmp, 'runs', 'run-codex-prev');
    fs.mkdirSync(prevCodexDir, { recursive: true });
    runTracker.recordDispatchTrace(
      {
        runId: 'run-codex-prev',
        outDir: prevCodexDir,
        channel: 'codex',
        taskLabel: '重构路由模块',
        state: 'partial',
        ok: false,
        hitRoute: 'codex/gpt-6.3-astra',
        threadId: 'thr-codex-resume-999',
        matchedTaskId: 'complex-code',
        attempts: [{ route: 'codex/gpt-6.3-astra', state: 'partial', ok: false, threadId: 'thr-codex-resume-999' }],
      },
      tmp,
    );

    const captured = [];
    const res1 = await nagiDispatch.runUnifiedDispatch({
      resumeFromRunId: 'run-codex-prev',
      configPath: cfgPath,
      teamMdPath: mdPath,
      healthPath,
      ledgerPath,
      runtimeDir: tmp,
      runnerOverride: async (opts) => {
        captured.push(opts);
        return { ok: true, state: 'completed', content: '已接续完成剩余重构', durationMs: 800, threadId: opts.resumeThreadId };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].routeId, 'codex/gpt-6.3-astra');
    assert.equal(captured[0].resumeThreadId, 'thr-codex-resume-999');
    assert.match(res1.ticketMarkdown, /断点续跑（Codex thread thr-codex-resume-999）/);

    // 2b. Seed a partial CodeBuddy run with answer.md -> should inject partial output as prefix context
    const prevCbDir = path.join(tmp, 'runs', 'run-cb-partial');
    fs.mkdirSync(prevCbDir, { recursive: true });
    fs.writeFileSync(path.join(prevCbDir, 'answer.md'), '已完成前半段章节 A 与 B', 'utf8');
    runTracker.recordDispatchTrace(
      {
        runId: 'run-cb-partial',
        outDir: prevCbDir,
        channel: 'codebuddy',
        taskLabel: '长文档汇总',
        state: 'partial',
        ok: false,
        hitRoute: 'codebuddy/minimax-m4',
        matchedTaskId: 'long-doc',
        attempts: [{ route: 'codebuddy/minimax-m4', state: 'partial', ok: false }],
      },
      tmp,
    );

    const cbCaptured = [];
    const res2 = await nagiDispatch.runUnifiedDispatch({
      resumeFromRunId: 'run-cb-partial',
      prompt: '继续补齐章节 C',
      configPath: cfgPath,
      teamMdPath: mdPath,
      healthPath,
      ledgerPath,
      runtimeDir: tmp,
      runnerOverride: async (opts) => {
        cbCaptured.push(opts);
        return { ok: true, state: 'completed', content: '章节 C 已补齐', durationMs: 500 };
      },
    });
    assert.equal(res2.ok, true);
    assert.match(cbCaptured[0].promptText, /已完成前半段章节 A 与 B/);
    assert.match(cbCaptured[0].promptText, /继续补齐章节 C/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. DAG dryRun previews topology layers, cooldown-adjusted routes, and rw write conflicts without running any child', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-dag-dry-'));
  try {
    const cfgPath = path.join(tmp, 'team-config.json');
    const mdPath = path.join(tmp, 'team.md');
    const healthPath = path.join(tmp, 'health.json');
    const ledgerPath = path.join(tmp, 'ledger.json');
    configStore.saveConfig(configStore.createDefaultConfig(), { configPath: cfgPath, teamMdPath: mdPath, syncAgentsRules: false });

    // Cool down primary standard-code model so dryRun must show fallback route
    resilience.updateHealthLocked(healthPath, (h) => {
      resilience.recordRouteFailure(h, 'codex/gpt-6.2-sol', { category: 'rate-limited', message: '429', retryAfter: '300' });
    });

    const preview = await dagRunner.runDagDispatch(
      {
        label: '批量重构预演',
        cwd: tmp,
        tasks: [
          { id: 'T1', prompt: '修改 src 目录核心接口', taskType: 'standard-code', mode: 'rw', scope: ['src'] },
          { id: 'T2', prompt: '修改 src/a.js 单元测试', taskType: 'standard-code', mode: 'rw', scope: ['src/a.js'] },
          { id: 'T3', prompt: '基于 {{deps.T1}} 与 {{deps.T2}} 汇总发布说明', dependsOn: ['T1', 'T2'], taskType: 'light-text' },
        ],
      },
      {
        dryRun: true,
        configPath: cfgPath,
        healthPath,
        ledgerPath,
        runtimeDir: tmp,
        dispatchFn: async () => {
          assert.fail('dryRun must never invoke dispatchFn');
        },
      },
    );

    assert.equal(preview.dryRun, true);
    assert.equal(preview.status, 'DRY_RUN');
    assert.deepEqual(preview.layers, [['T1', 'T2'], ['T3']]);
    const t1 = preview.nodes.find((n) => n.id === 'T1');
    assert.notEqual(t1.effectiveRoute, 'codex/gpt-6.2-sol', 'cooling route must be skipped in dryRun');
    assert.ok(t1.skippedRoutes.some((s) => s.includes('codex/gpt-6.2-sol')));
    assert.equal(preview.writeConflicts.length, 1);
    assert.equal(preview.writeConflicts[0].a, 'T1');
    assert.equal(preview.writeConflicts[0].b, 'T2');
    assert.match(preview.ticketMarkdown, /Dry-Run · 未实际扣费/);
    assert.match(preview.ticketMarkdown, /写冲突自动串行提示/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. MCP server exposes dryRun on nagi_dispatch_batch, guards resume_run with panelToken, and UI bundle has resume button + estimation label', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-mcp-ops-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  configStore.saveConfig(configStore.createDefaultConfig(), { configPath: cfgPath, teamMdPath: mdPath, syncAgentsRules: false });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PLUGIN_ROOT, 'mcp', 'server.mjs')],
    env: {
      ...process.env,
      NAGI_TEAM_CONFIG_PATH: cfgPath,
      NAGI_TEAM_MD_PATH: mdPath,
      NAGI_RUNTIME_DIR: tmp,
      NAGI_HEALTH_PATH: path.join(tmp, 'health.json'),
      NAGI_USAGE_LEDGER_PATH: path.join(tmp, 'ledger.json'),
    },
  });
  const client = new Client({ name: 'v24-quality-test', version: '1.0.0' });
  await client.connect(transport);
  t.after(async () => {
    try { await client.close(); } catch {}
  });

  // 4a. nagi_dispatch_batch with dryRun: true returns plan cleanly
  const dryRes = await client.callTool({
    name: 'nagi_dispatch_batch',
    arguments: {
      label: 'MCP Dry-Run 测试',
      dryRun: true,
      tasks: [
        { id: 'A', prompt: '只读调研', taskType: 'light-text' },
        { id: 'B', prompt: '整理结论', dependsOn: ['A'], taskType: 'light-text' },
      ],
    },
  });
  assert.equal(dryRes.structuredContent?.dryRun, true);
  assert.deepEqual(dryRes.structuredContent?.layers, [['A'], ['B']]);

  // 4b. nagi_runtime_ops resume_run without panelToken is rejected (403)
  await assert.rejects(
    () =>
      client.callTool({
        name: 'nagi_runtime_ops',
        arguments: { op: 'resume_run', payload: { runId: 'run-missing' } },
      }),
    /403|令牌|token/i,
  );

  // 4c. Built UI bundle reflects new resume button & estimation wording
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || path.join(PLUGIN_ROOT, 'mcp', 'ui', 'dist', 'app.html'), 'utf8');
  assert.match(html, /data-resume-run/);
  assert.match(html, /今日净省 AG 等效（估算）/);
});
