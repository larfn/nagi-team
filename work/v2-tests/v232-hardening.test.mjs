import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const pluginDir =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');
const toUrl = (rel) => pathToFileURL(path.join(pluginDir, ...rel)).href;

const configStore = await import(toUrl(['scripts', 'lib', 'config-store.mjs']));
const codexSync = await import(toUrl(['scripts', 'lib', 'codex-sync.mjs']));
const graceMod = await import(toUrl(['scripts', 'lib', 'grace-timeout.mjs']));
const ticketMod = await import(toUrl(['scripts', 'lib', 'ticket-engine.mjs']));
const nagiDispatch = await import(toUrl(['scripts', 'nagi-dispatch.mjs']));
const resilience = await import(toUrl(['scripts', 'lib', 'resilience.mjs']));

test('v2.3.2 P0-02/P1-14: BOM config preserved, corrupt config never overwritten, import keeps autoDelegate', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-cfg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. UTF-8 BOM config with enabled=false must load as enabled=false (NEVER reset to default enabled=true)
  const bomPath = path.join(tmp, 'bom-config.json');
  const base = configStore.createDefaultConfig();
  base.enabled = false;
  base.activeProfileId = 'cat-rides-dragon';
  fs.writeFileSync(bomPath, `\uFEFF${JSON.stringify(base, null, 2)}\n`, 'utf8');
  const loadedBom = configStore.loadConfig(bomPath);
  assert.equal(loadedBom.enabled, false);
  assert.equal(loadedBom.activeProfileId, 'cat-rides-dragon');
  assert.equal(loadedBom._configCorrupt, undefined);

  // 2. Corrupt JSON config must NOT overwrite original file and must fail-safe to enabled=false
  const corruptPath = path.join(tmp, 'corrupt-config.json');
  const brokenContent = '{ "enabled": false, BROKEN_JSON';
  fs.writeFileSync(corruptPath, brokenContent, 'utf8');
  const loadedCorrupt = configStore.loadConfig(corruptPath);
  assert.equal(loadedCorrupt.enabled, false);
  assert.equal(loadedCorrupt._configCorrupt, true);
  assert.equal(fs.readFileSync(corruptPath, 'utf8'), brokenContent, 'Corrupt config file must remain untouched on disk');

  // 3. Import preserves autoDelegate=false and codexPolicy
  const exported = JSON.stringify({ ...base, autoDelegate: false, codexPolicy: { reasoningEffort: 'xhigh', fastMode: false } });
  const imported = configStore.validateAndNormalizeImportedConfig(exported);
  assert.equal(imported.config.autoDelegate, false);
  assert.equal(imported.config.codexPolicy.reasoningEffort, 'xhigh');
  assert.equal(imported.config.codexPolicy.fastMode, false);
});

test('v2.3.2 P0-04/P1-15/P1-16: Cat-Rides-Dragon blocks disabled channels, unique resolvedTask & runId', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-dispatch-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const healthPath = path.join(tmp, 'health.json');
  const ledgerPath = path.join(tmp, 'ledger.json');

  const dragon = configStore.getBuiltInProfiles().find((p) => p.id === 'cat-rides-dragon').config;
  configStore.saveConfig(dragon, { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: false, syncAgentsRules: false });

  // 1. Explicit disabled channel model must be blocked even with force=true
  const blocked = await nagiDispatch.runUnifiedDispatch({
    prompt: '写一段很长的代码用来测试显式渠道拦截',
    model: 'codebuddy/step-5',
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath,
    ledgerPath,
    runtimeDir: tmp,
  });
  assert.equal(blocked.ok, false);

  // 2. Unmatched task falls back to standard-code consistently (gpt-6.2-sol, NOT light-text gpt-6-luna)
  const visited = [];
  const res = await nagiDispatch.runUnifiedDispatch({
    prompt: '请帮我做一段常规工程实现并输出完整模块设计，满足多项边界约束与单元测试要求。',
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath,
    ledgerPath,
    runtimeDir: tmp,
    runnerOverride: async ({ routeId }) => {
      visited.push(routeId);
      return {
        ok: true,
        route: routeId,
        channel: 'codex',
        model: routeId.slice('codex/'.length),
        exitCode: 0,
        state: 'completed',
        durationMs: 1200,
        inputTokens: 1500,
        outputTokens: 600,
        content: 'DRAGON_OK',
      };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.matchedTaskId, 'standard-code');
  assert.deepEqual(visited, ['codex/gpt-6.2-sol']);
  // P1-16: output directory name contains exact runId
  assert.ok(res.outDir.endsWith(res.runId), `Expected outDir (${res.outDir}) to match runId (${res.runId})`);
});

test('v2.3.2 P1-01/P1-13/P2-02: Grace maxExtensions=0 hard cap, older Astra never demotes flagship, honest billingType & wasted cost', async () => {
  // 1. P1-01: touch() cannot cancel grace period when maxExtensions=0
  let hardTimedOut = false;
  const g = graceMod.createGracefulTimer({
    softMs: 40,
    graceMs: 80,
    pollMs: 25,
    maxExtensions: 0,
    onHardTimeout: () => { hardTimedOut = true; },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(g.getState().phase, 'grace');
  g.touch();
  assert.equal(g.getState().phase, 'grace', 'touch() must NOT reset grace when maxExtensions=0');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(hardTimedOut, true);
  g.stop();

  // 2. P1-13: older Astra in cache must NOT demote newer gpt-6.3-astra
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-sync-'));
  try {
    const cachePath = path.join(tmp, 'models_cache.json');
    fs.writeFileSync(
      cachePath,
      JSON.stringify({
        fetched_at: new Date().toISOString(),
        client_version: '0.181.0',
        models: [
          { slug: 'gpt-6.1-astra', display_name: 'GPT-6.1-Astra', visibility: 'list', supported_in_api: true, priority: 1, context_window: 272000 },
          { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true, priority: 2, context_window: 272000 },
        ],
      }),
      'utf8',
    );
    const cfg = configStore.createDefaultConfig();
    const synced = codexSync.syncCodexModelsIntoConfig(cfg, { cachePath, promoteFlagship: true });
    assert.equal(synced.config.tasks.find((x) => x.id === 'complex-code').chain[0], 'codex/gpt-6.3-astra');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 3. P2-02 & honest wasted cost: Codex timed-out attempt must NOT be labeled 免费 ¥0
  const wasted = ticketMod.computeRunSavings({
    channel: 'codex',
    route: 'codex/gpt-6.3-astra',
    free: false,
    multiplier: null,
    inputTokens: 100000,
    outputTokens: 5000,
    ok: false,
    wastedTokens: 105000,
    primaryQuotaDeltaPct: 9,
  });
  assert.equal(wasted.billingType, 'subscription');
  assert.equal(wasted.isFree, false);
  assert.equal(wasted.savedAgTokens, 0);
  assert.equal(wasted.wastedTokens, 105000);
  assert.match(wasted.subagentCostLabel, /Codex 订阅/);
  const { markdown } = ticketMod.formatDeliveryTicket({
    status: 'FAIL',
    hitRoute: 'codex/gpt-6.3-astra',
    durationMs: 352000,
    savings: wasted,
    summary: '超时中断',
    threadId: 'thr-resume-123',
  });
  assert.match(markdown, /子代理损耗 Codex 5h -9%/);
  assert.match(markdown, /AG 编排损耗 350 tok/);
  assert.doesNotMatch(markdown, /免费 ¥0/);
});

test('v2.3.2 P1-11: withJsonFileLock refuses lock-free execution on contention & updateHealthLocked does not deadlock', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-lock-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const hPath = path.join(tmp, 'health.json');
  resilience.updateHealthLocked(hPath, (h) => {
    resilience.recordRouteSuccess(h, 'codex/gpt-6.3-astra');
  });
  const loaded = resilience.loadHealth(hPath);
  assert.equal(loaded.routes['codex/gpt-6.3-astra'].consecutiveFailures, 0);

  // Simulate active lock held by current live PID
  const lockedTarget = path.join(tmp, 'contended.json');
  fs.writeFileSync(`${lockedTarget}.lock`, `${process.pid}:${Date.now()}:holder\n`, 'utf8');
  assert.throws(
    () => resilience.withJsonFileLock(lockedTarget, () => 'should-not-run', { timeoutMs: 80 }),
    /NAGI_JSON_LOCK_TIMEOUT|锁获取超时/,
  );
});

test('v2.3.2 P0-A/P0-B: model disable survives stale overwrite, profile switch, OFM rescan; rw success stays OK', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-p0ab-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ofmScanner = await import(toUrl(['scripts', 'lib', 'ofm-scanner.mjs']));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');
  const healthPath = path.join(tmp, 'health.json');
  const ledgerPath = path.join(tmp, 'ledger.json');

  // 1. Stale full-config overwrite with old expectedRevision MUST be rejected
  const saved1 = configStore.saveConfig(configStore.createDefaultConfig(), {
    configPath: cfgPath,
    teamMdPath: mdPath,
    syncMarkdown: false,
    syncAgentsRules: false,
  });
  const staleCopy = structuredClone(saved1);
  // Atomically disable a single model -> bumps revision
  const afterDisable = configStore.mutateConfigLocked(
    (c) => {
      c.models.find((m) => m.id === 'codebuddy/step-5').enabled = false;
      return c;
    },
    { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: false, syncAgentsRules: false },
  );
  assert.equal(afterDisable.models.find((m) => m.id === 'codebuddy/step-5').enabled, false);
  assert.throws(
    () => configStore.saveConfig(staleCopy, { configPath: cfgPath, expectedRevision: staleCopy.revision, syncMarkdown: false }),
    /NAGI_CONFIG_CONFLICT|版本冲突/,
  );

  // 2. Switching built-in profile preserves manually disabled single models
  const { config: afterProfile } = configStore.applyProfileById('cat-rides-dragon', {
    configPath: cfgPath,
    teamMdPath: mdPath,
    profilesPath: path.join(tmp, 'profiles.json'),
  });
  assert.equal(afterProfile.models.find((m) => m.id === 'codebuddy/step-5').enabled, false);

  // 3. OFM scanner re-checking an existing disabled model must NOT silently re-enable it
  configStore.mutateConfigLocked(
    (c) => {
      c.models.find((m) => m.id === 'our-free-model/meta/muse-ember-1.1:free').enabled = false;
      return c;
    },
    { configPath: cfgPath, teamMdPath: mdPath, syncMarkdown: false, syncAgentsRules: false },
  );
  ofmScanner.applyScannedModelsToConfig(
    [{ id: 'our-free-model/meta/muse-ember-1.1:free', modelId: 'meta/muse-ember-1.1:free', channel: 'ofm-kilo', latencyMs: 850 }],
    { configPath: cfgPath, teamMdPath: mdPath, healthPath },
  );
  assert.equal(
    configStore.loadConfig(cfgPath).models.find((m) => m.id === 'our-free-model/meta/muse-ember-1.1:free').enabled,
    false,
    'OFM rescan must NOT re-enable a model the user manually disabled',
  );

  // 4. Corrupt config cannot be overwritten by mutateConfigLocked or saveConfig without explicit allowCorruptOverwrite
  const corruptPath = path.join(tmp, 'corrupt2.json');
  fs.writeFileSync(corruptPath, '{BROKEN', 'utf8');
  assert.throws(
    () => configStore.mutateConfigLocked((c) => c, { configPath: corruptPath, syncMarkdown: false }),
    /NAGI_CONFIG_CORRUPT_PROTECTED|损坏保护/,
  );

  // 5. P0-B: Successful rw write task MUST return OK (NOT downgraded to PARTIAL)
  const wsDir = path.join(tmp, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  const targetFile = path.join(wsDir, 'out.txt');
  fs.writeFileSync(targetFile, 'before\n', 'utf8');
  const rwOk = await nagiDispatch.runUnifiedDispatch({
    prompt: '修改 out.txt 内容为 after',
    mode: 'rw',
    scope: ['out.txt'],
    cwd: wsDir,
    taskType: 'standard-code',
    force: true,
    configPath: cfgPath,
    teamMdPath: mdPath,
    healthPath,
    ledgerPath,
    runtimeDir: tmp,
    runnerOverride: async ({ routeId }) => {
      fs.writeFileSync(targetFile, 'after\n', 'utf8');
      return {
        ok: true,
        route: routeId,
        channel: 'codex',
        model: routeId.slice('codex/'.length),
        exitCode: 0,
        state: 'completed',
        durationMs: 900,
        inputTokens: 1000,
        outputTokens: 300,
        touchedFiles: ['out.txt'],
        writeChangeStatus: 'changed',
        content: '已修改 out.txt',
      };
    },
  });
  assert.equal(rwOk.ok, true);
  assert.equal(rwOk.verdict, 'COMPLETED');
  assert.equal(rwOk.ticket.status, 'OK');
  assert.match(rwOk.ticketMarkdown, /out\.txt/);
});

test('v2.3.2 final-seal: strict revision equality, invalid schema protection, truncated dir unknown guard, and profile lock merge', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v232-seal-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const taskEnvelope = await import(toUrl(['scripts', 'lib', 'task-envelope.mjs']));
  const cfgPath = path.join(tmp, 'team-config.json');
  const mdPath = path.join(tmp, 'team.md');

  // 1. Future expectedRevision must also be rejected (strict equality)
  const saved = configStore.saveConfig(configStore.createDefaultConfig(), {
    configPath: cfgPath,
    teamMdPath: mdPath,
    syncMarkdown: false,
    syncAgentsRules: false,
  });
  assert.throws(
    () => configStore.saveConfig(saved, { configPath: cfgPath, expectedRevision: saved.revision + 5, syncMarkdown: false }),
    /NAGI_CONFIG_CONFLICT|版本冲突/,
  );

  // 2. Parseable JSON with invalid schema on disk must be protected from silent overwrite
  const badSchemaPath = path.join(tmp, 'bad-schema.json');
  fs.writeFileSync(badSchemaPath, JSON.stringify({ hello: 'world' }), 'utf8');
  assert.throws(
    () => configStore.saveConfig(configStore.createDefaultConfig(), { configPath: badSchemaPath, syncMarkdown: false }),
    /NAGI_CONFIG_CORRUPT_PROTECTED|损坏|结构无效/,
  );

  // 3. Truncated workspace scan must conservatively return 'unknown' even when scope is non-empty
  const beforeScope = new Map([['a.txt', '1:sha']]);
  const afterScope = new Map([['a.txt', '1:sha']]);
  const beforeDir = new Map();
  beforeDir.truncated = true;
  const afterDir = new Map();
  afterDir.truncated = true;
  const assess = taskEnvelope.assessWriteChanges({ beforeScope, afterScope, beforeDir, afterDir });
  assert.equal(assess.status, 'unknown');

  // 4. applyProfileById runs beforePersist inside the same lock and aborts cleanly when blocked
  const blockedRes = configStore.applyProfileById('offline-solo', {
    configPath: cfgPath,
    teamMdPath: mdPath,
    profilesPath: path.join(tmp, 'profiles.json'),
    persist: true,
    beforePersist: (merged) => (merged.enabled === false ? { activeCount: 1 } : null),
  });
  assert.deepEqual(blockedRes.blocked, { activeCount: 1 });
  assert.equal(configStore.loadConfig(cfgPath).enabled, true, 'Blocked profile switch must NOT disable disk config');
});
