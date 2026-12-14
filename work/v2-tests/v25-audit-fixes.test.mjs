import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  [new URL('../../plugin/', import.meta.url), new URL('../nagi-team/', import.meta.url)]
    .map((u) => fileURLToPath(u))
    .find((p) => fs.existsSync(path.join(p, 'scripts', 'lib', 'config-store.mjs'))) ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');

const load = (rel) => import(pathToFileURL(path.join(PLUGIN_ROOT, rel)).href);
const configStore = await load('scripts/lib/config-store.mjs');
const cbPool = await load('scripts/lib/cb-account-pool.mjs');
const quotaProbe = await load('scripts/lib/quota-probe.mjs');
const codexUsage = await load('scripts/lib/codex-usage.mjs');
const dagRunner = await load('scripts/lib/dag-runner.mjs');
const cockpitMod = await load('mcp/ui-src/components/header-cockpit.js');

test('P1-01: Calibrated CodeBuddy balance never rebounds after 120+ subsequent records evict ledger.recent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-p101-'));
  try {
    const ledgerPath = path.join(tmp, 'usage-ledger.json');
    configStore.setCodeBuddyCalibration({ slotId: 'slot-1', officialRemaining: 10 }, ledgerPath);
    const t1 = new Date(Date.now() + 1000).toISOString();
    configStore.recordUsageEvent(
      { channel: 'codebuddy', accountSlot: 'slot-1', route: 'codebuddy/step-5', model: 'step-5', ok: true, estimatedCredits: 3, timestamp: t1 },
      ledgerPath,
    );
    // Push 125 other-channel records to completely evict the CodeBuddy record from ledger.recent[120]
    for (let i = 0; i < 125; i++) {
      configStore.recordUsageEvent(
        {
          channel: 'ofm-kilo',
          route: 'our-free-model/meta/muse-ember-1.1:free',
          model: 'meta/muse-ember-1.1:free',
          ok: true,
          estimatedCredits: 0,
          timestamp: new Date(Date.now() + 2000 + i).toISOString(),
        },
        ledgerPath,
      );
    }
    const ledger = configStore.loadUsageLedger(ledgerPath);
    const bal = configStore.computeCalibratedCodeBuddyBalance(ledger, { slotId: 'slot-1' });
    assert.equal(bal.calibrated, true);
    assert.equal(bal.deltaSinceCalibration, 3);
    assert.equal(bal.estimatedRemaining, 7, 'remaining balance must stay 7 and never rebound to 10');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-02: Codex watcher merges error-only usage_limit_exceeded events and watches yesterday session dir', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-p102-'));
  try {
    const sessionsDir = path.join(tmp, 'sessions');
    const runtimeDir = path.join(tmp, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const now = new Date();
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const pad = (n) => String(n).padStart(2, '0');
    const yDir = path.join(sessionsDir, String(yest.getFullYear()), pad(yest.getMonth() + 1), pad(yest.getDate()));
    fs.mkdirSync(yDir, { recursive: true });

    const rollout = path.join(yDir, 'rollout-yesterday.jsonl');
    const ts1 = new Date(now.getTime() - 60_000).toISOString();
    const resetAt = Math.floor((now.getTime() + 3600_000) / 1000);
    fs.writeFileSync(
      rollout,
      JSON.stringify({
        timestamp: ts1,
        payload: {
          type: 'token_count',
          rate_limits: { primary: { used_percent: 40, resets_at: resetAt, window_minutes: 300 }, secondary: { used_percent: 20, resets_at: resetAt + 86400, window_minutes: 10080 } },
        },
      }) + '\n',
      'utf8',
    );

    const watcher = codexUsage.startCodexSessionWatcher({ sessionsDir, runtimeDir, debounceMs: 50 });
    try {
      const snap1 = codexUsage.readLiveCodexQuota(runtimeDir);
      assert.equal(snap1?.primaryWindow?.remainingPercent, 60);

      // Append an error-only rollout in yesterday's dir with usage_limit_exceeded and NO token_count
      const errRollout = path.join(yDir, 'rollout-err-only.jsonl');
      fs.writeFileSync(
        errRollout,
        JSON.stringify({
          timestamp: new Date(now.getTime() + 5_000).toISOString(),
          payload: {
            type: 'task_complete',
            error: { codex_error_info: 'usage_limit_exceeded', message: 'Quota reached, try again at 15:00.' },
          },
        }) + '\n',
        'utf8',
      );
      watcher.refreshNow();
      const snap2 = codexUsage.readLiveCodexQuota(runtimeDir);
      assert.equal(snap2?.primaryWindow?.remainingPercent, 0, 'error-only usage_limit_exceeded must mark 5h window exhausted');
    } finally {
      watcher.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-03 + P1-04 + P1-06 + P1-07 + P2-06: Slot calibration binding, active-slot priority, strict auth filter, env strip, corrupt pool isolation & atomic cycle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-p104-'));
  try {
    const home = path.join(tmp, 'home');
    const runtimeDir = path.join(tmp, 'runtime');
    const ledgerPath = path.join(runtimeDir, 'usage-ledger.json');
    fs.mkdirSync(path.join(home, '.codebuddy'), { recursive: true });
    fs.mkdirSync(runtimeDir, { recursive: true });

    // P1-06: settings.json alone without core auth credential must be rejected
    fs.writeFileSync(path.join(home, '.codebuddy', 'settings.json'), '{"theme":"dark"}', 'utf8');
    assert.throws(() => cbPool.captureAccount('slot-a', { homeDir: home, runtimeDir }), /登录认证凭据/);

    // Add valid auth.json and capture slot-a & slot-b
    fs.writeFileSync(path.join(home, '.codebuddy', 'auth.json'), '{"token":"a"}', 'utf8');
    cbPool.captureAccount('slot-a', { homeDir: home, runtimeDir });
    fs.writeFileSync(path.join(home, '.codebuddy', 'auth.json'), '{"token":"b"}', 'utf8');
    cbPool.captureAccount('slot-b', { homeDir: home, runtimeDir });

    configStore.setCodeBuddyCalibration({ slotId: 'slot-a', officialRemaining: 30 }, ledgerPath);
    configStore.setCodeBuddyCalibration({ slotId: 'slot-b', officialRemaining: 10 }, ledgerPath);
    cbPool.setActiveAccount('slot-b', { runtimeDir });

    // P1-04: Manual activeSlot (slot-b, balance 10) must win over slot-a (balance 30)
    const picked = cbPool.selectBestAccount({ runtimeDir, ledger: configStore.loadUsageLedger(ledgerPath) });
    assert.equal(picked?.id, 'slot-b');

    // P1-03: Primary quota card stays aligned with activeSlot (slot-b -> 10), even if slotId='slot-a' is passed
    const probe = quotaProbe.probeCodeBuddyQuota({ runtimeDir, ledger: configStore.loadUsageLedger(ledgerPath), slotId: 'slot-a' });
    assert.equal(probe.activeSlot, 'slot-b');
    assert.equal(probe.remainingCredits, 10);

    // P1-06: Inherited sensitive CodeBuddy env vars are stripped
    const iso = cbPool.prepareIsolatedAccountEnv('slot-b', {
      runtimeDir,
      baseHomeDir: home,
      env: { PATH: process.env.PATH || '', CODEBUDDY_TOKEN: 'leaked-secret', KEEP_ME: '1' },
    });
    assert.equal(iso.env.CODEBUDDY_TOKEN, undefined);
    assert.equal(iso.env.KEEP_ME, '1');

    // P2-06: Atomic single-lock cycleActiveAccount switches slot-b -> slot-a
    const cycled = cbPool.cycleActiveAccount({ runtimeDir });
    assert.equal(cycled.id, 'slot-a');

    // P1-07: Corrupted pool.json must NOT throw from probeCodeBuddyQuota (keeps Codex/OFM dispatch healthy)
    fs.writeFileSync(path.join(runtimeDir, 'cb-accounts', 'pool.json'), '{broken-json', 'utf8');
    const brokenProbe = quotaProbe.probeCodeBuddyQuota({ runtimeDir });
    assert.equal(brokenProbe.status, 'pool-error');
    assert.ok(brokenProbe.poolError);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-08 + P1-09 + P2-05: Imported quotaPolicy sanitizes XSS, live DAG persists real dependency nodes, and MiniMax account is not counted as free', async () => {
  // P1-08: Malicious strings in imported quotaPolicy are normalized to safe numeric defaults
  const base = configStore.createDefaultConfig();
  base.quotaPolicy = {
    enabled: 'yes',
    dailyCreditsCap: '<img src=x onerror=alert(1)>',
    weeklyCreditsCap: -999,
    codexMinRemainingPct: 999,
    downgradeTarget: 'evil',
  };
  const { config: norm } = configStore.validateAndNormalizeImportedConfig(base);
  assert.equal(norm.quotaPolicy.dailyCreditsCap, 50);
  assert.equal(norm.quotaPolicy.weeklyCreditsCap, 200);
  assert.equal(norm.quotaPolicy.codexMinRemainingPct, 100);
  assert.equal(norm.quotaPolicy.downgradeTarget, 'free-only');

  // P2-05: MiniMax account route is classified as 'other' (account), not 'free'
  const html = cockpitMod.renderHeaderCockpit(
    {
      config: configStore.createDefaultConfig(),
      ledger: {
        recent: [
          { at: new Date().toISOString(), ok: true, channel: 'ofm-minimax', route: 'minimax/MiniMax-M3.1-Flash', billingType: 'account', savedAgTokens: 5000 },
        ],
      },
      efficiency: { todaySavedAgTokens: 5000, netSavedAgTokens: 5000, weeklySavedAgTokens: 5000, weeklyNetSavedAgTokens: 5000 },
      quotas: { codex: { primaryWindow: {}, secondaryWindow: {} }, codebuddy: { accounts: [] }, ofm: { confirmedTotal: 26, activeCooldownCount: 0 } },
    },
    { compact: false },
  );
  assert.doesNotMatch(html, /免费池 5\.0k/);

  // P1-09: Real DAG execution writes live topology nodes (with dependsOn) into active-runs/<batchId>.json
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-p109-'));
  try {
    let observedLiveNodes = null;
    await dagRunner.runDagDispatch(
      {
        label: 'Live Topo Test',
        cwd: tmp,
        tasks: [
          { id: 'T1', prompt: 'step 1' },
          { id: 'T2', prompt: 'step 2', dependsOn: ['T1'] },
        ],
      },
      {
        runtimeDir: tmp,
        skipLiveConfigCheck: true,
        dispatchFn: async () => {
          const activeDir = path.join(tmp, 'active-runs');
          if (!observedLiveNodes && fs.existsSync(activeDir)) {
            const files = fs.readdirSync(activeDir).filter((f) => f.endsWith('.json'));
            if (files.length) {
              const rec = JSON.parse(fs.readFileSync(path.join(activeDir, files[0]), 'utf8'));
              if (Array.isArray(rec.nodes)) observedLiveNodes = rec.nodes;
            }
          }
          return { ok: true, verdict: 'COMPLETED', content: 'done', hitRoute: 'ofm-kilo/mock', durationMs: 10, savings: { savedAgTokens: 500, netSavedAgTokens: 150 } };
        },
      },
    );
    assert.ok(Array.isArray(observedLiveNodes), 'active DAG run must publish live nodes');
    const t2 = observedLiveNodes.find((n) => n.id === 'T2');
    assert.deepEqual(t2?.dependsOn, ['T1']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
