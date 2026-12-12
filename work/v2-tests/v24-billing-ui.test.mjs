import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ROOT =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team');

const ticketMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'ticket-engine.mjs')).href);
const configMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'config-store.mjs')).href);
const dagMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', 'dag-runner.mjs')).href);

test('1. Codex cached input tokens are weighted at 10% so saved AG tokens are not inflated', () => {
  const s = ticketMod.computeRunSavings({
    channel: 'codex',
    route: 'codex/gpt-6.3-astra',
    ok: true,
    inputTokens: 100_000,
    cachedInputTokens: 90_000,
    outputTokens: 5_000,
    primaryQuotaDeltaPct: 4,
  });

  assert.equal(s.billingType, 'subscription');
  assert.equal(s.isFree, false);
  assert.equal(s.cachedInputTokens, 90_000);
  assert.equal(s.uncachedInputTokens, 10_000);
  // 10,000 uncached + 90,000 * 0.1 cached + 5,000 output = 24,000
  assert.equal(s.effectiveWorkTokens, 24_000);
  assert.equal(s.savedAgTokens, Math.round(24_000 * 1.15)); // 27,600
  assert.equal(s.netSavedAgTokens, 27_600 - 350); // 27,250
  assert.equal(s.subagentCostLabel, 'Codex 订阅 (5h -4%)');
  assert.equal(s.agOrchestrationLossTokens, 0);

  const { markdown } = ticketMod.formatDeliveryTicket({
    status: 'OK',
    hitRoute: 'codex/gpt-6.3-astra',
    durationMs: 12_000,
    savings: s,
    summary: '完成审计',
  });
  assert.match(markdown, /含缓存 90000 已10%折算/);
  assert.match(markdown, /净省 AG 27250 tok/);
});

test('2. DSH OFM MiniMax account route is labeled MiniMax 账号 instead of 费用未知', () => {
  const s = ticketMod.computeRunSavings({
    channel: 'ofm-minimax',
    route: 'minimax/MiniMax-M3.1-Flash',
    free: false,
    multiplier: 0,
    ok: true,
    inputTokens: 2_000,
    outputTokens: 1_000,
  });

  assert.equal(s.billingType, 'account');
  assert.equal(s.subagentCostLabel, 'MiniMax 账号');
  assert.equal(s.isFree, false);
  assert.equal(s.savedAgTokens, Math.round(3_000 * 1.15));
  assert.equal(s.netSavedAgTokens, Math.round(3_000 * 1.15) - 350);
});

test('3. Multi-channel retry waste is tracked per channel while AG net savings only deduct orchestration overhead', () => {
  const s = ticketMod.computeRunSavings({
    route: 'our-free-model/meta/muse-ember-1.1:free',
    ok: true,
    attempts: [
      {
        channel: 'codex',
        route: 'codex/gpt-6.3-astra',
        inputTokens: 15_000,
        outputTokens: 500,
        primaryQuotaDeltaPct: 6,
      },
      {
        channel: 'codebuddy',
        route: 'codebuddy/deepseek-v4-pro',
        multiplier: 0.5,
        inputTokens: 18_000,
        outputTokens: 2_000,
      },
      {
        channel: 'ofm-kilo',
        route: 'our-free-model/meta/muse-ember-1.1:free',
        free: true,
        inputTokens: 50_000,
        outputTokens: 0,
      },
      {
        channel: 'ofm-kilo',
        route: 'our-free-model/meta/muse-ember-1.1:free',
        free: true,
        inputTokens: 2_000,
        outputTokens: 1_000,
      },
    ],
  });

  assert.equal(s.wastedByChannel.codex.calls, 1);
  assert.equal(s.wastedByChannel.codex.quotaDeltaPct, 6);
  assert.equal(s.wastedByChannel.codebuddy.calls, 1);
  assert.equal(s.wastedByChannel.codebuddy.credits, 1);
  assert.equal(s.wastedByChannel.free.calls, 1);
  assert.equal(s.wastedByChannel.free.tokens, 50_000);
  assert.match(s.wastedChannelSummary, /Codex 5h -6% \(1次\)/);
  assert.match(s.wastedChannelSummary, /CB 1积分 \(1次\)/);
  assert.match(s.wastedChannelSummary, /免费池 1次\(仅耗时\)/);
  // 3,000 * 1.15 = 3,450; orchestration overhead = 350 + 3 * 150 = 800 => net = 2,650 (not wiped by free 50k fail)
  assert.equal(s.netSavedAgTokens, 2_650);

  // Full failure on free tier: net saved = 0, AG loss = 350, free waste tracked separately
  const fail = ticketMod.computeRunSavings({
    channel: 'ofm-kilo',
    route: 'our-free-model/meta/muse-ember-1.1:free',
    free: true,
    ok: false,
    inputTokens: 50_000,
    outputTokens: 0,
  });
  assert.equal(fail.netSavedAgTokens, 0);
  assert.equal(fail.agOrchestrationLossTokens, 350);
  assert.equal(fail.wastedByChannel.free.calls, 1);
  const { markdown } = ticketMod.formatDeliveryTicket({
    status: 'FAIL',
    hitRoute: 'our-free-model/meta/muse-ember-1.1:free',
    durationMs: 4_000,
    savings: fail,
    summary: '免费模型超时',
  });
  assert.match(markdown, /AG 编排损耗 350 tok/);
  assert.match(markdown, /免费池 1次\(仅耗时\)/);
});

test('4. Usage ledger & computeEfficiencyStats aggregate channel waste cleanly without deducting free-model waste from AG net', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-billing-test-'));
  const ledgerPath = path.join(tmpDir, 'usage-ledger.json');
  try {
    const nowIso = new Date().toISOString();
    configMod.recordUsageEvent(
      {
        channel: 'codex',
        route: 'codex/gpt-6.3-astra',
        model: 'gpt-6.3-astra',
        ok: true,
        durationMs: 10_000,
        inputTokens: 50_000,
        cachedInputTokens: 40_000,
        outputTokens: 2_000,
        savedAgTokens: 18_050,
        savedAgTurns: 3,
        billingType: 'subscription',
        subagentCostLabel: 'Codex 订阅 (5h -3%)',
        attemptUid: 'u1',
        timestamp: nowIso,
      },
      ledgerPath,
    );
    configMod.recordUsageEvent(
      {
        channel: 'codex',
        route: 'codex/gpt-6.3-astra',
        model: 'gpt-6.3-astra',
        ok: false,
        durationMs: 20_000,
        inputTokens: 20_000,
        outputTokens: 0,
        wastedTokens: 20_000,
        wastedQuotaPct: 5,
        agOrchestrationLossTokens: 350,
        billingType: 'subscription',
        subagentCostLabel: 'Codex 订阅 (5h -5%)',
        attemptUid: 'u2',
        timestamp: nowIso,
      },
      ledgerPath,
    );
    configMod.recordUsageEvent(
      {
        channel: 'ofm-kilo',
        route: 'our-free-model/meta/muse-ember-1.1:free',
        model: 'meta/muse-ember-1.1:free',
        ok: false,
        durationMs: 5_000,
        inputTokens: 50_000,
        outputTokens: 0,
        wastedTokens: 50_000,
        agOrchestrationLossTokens: 350,
        billingType: 'free',
        subagentCostLabel: '免费 ¥0',
        attemptUid: 'u3',
        timestamp: nowIso,
      },
      ledgerPath,
    );

    const ledger = configMod.loadUsageLedger(ledgerPath);
    const eff = configMod.computeEfficiencyStats(configMod.createDefaultConfig(), ledger, []);

    assert.equal(eff.todaySavedAgTokens, 18_050);
    assert.equal(eff.todayAgLossTokens, 700);
    assert.equal(eff.signedNetSavedAgTokens, 17_350);
    assert.equal(eff.netSavedAgTokens, 17_350);
    assert.equal(eff.todayWastedQuotaPct, 5);
    assert.equal(eff.todayWastedByChannel.codex.calls, 1);
    assert.equal(eff.todayWastedByChannel.codex.quotaDeltaPct, 5);
    assert.equal(eff.todayWastedByChannel.free.calls, 1);
    assert.equal(eff.todayWastedByChannel.free.tokens, 50_000);
    assert.equal(eff.todayWastedByChannel.codebuddy.calls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. Team markdown labels CodeBuddy credits explicitly and DAG ticket separates Codex/CB/AG waste', () => {
  const md = configMod.renderTeamMarkdown(configMod.createDefaultConfig());
  assert.match(md, /CodeBuddy 单日 ≥ 50 积分/);

  const ticket = dagMod.formatBatchTicket({
    batchId: 'dag-test-01',
    label: '计费分栏测试',
    status: 'PARTIAL',
    durationMs: 12_300,
    batchDir: 'C:/tmp/dag-test-01',
    nodeResults: [
      { id: 'n1', depth: 0, dependsOn: [], status: 'OK', hitRoute: 'codex/gpt-6.3-astra', durationMs: 8000, summary: '完成' },
      { id: 'n2', depth: 1, dependsOn: ['n1'], status: 'FAIL', hitRoute: 'codebuddy/step-5', durationMs: 4300, reason: '超时' },
    ],
    stats: {
      counts: { total: 2, ok: 1, partial: 0, failed: 1, skipped: 0 },
      savedAgTokens: 12_000,
      netSavedAgTokens: 11_650,
      savedAgTurns: 2,
      wastedTokens: 8_000,
      wastedCredits: 0.25,
      wastedQuotaPct: 3,
      agOrchestrationLossTokens: 350,
      subagentCredits: 0.25,
      subagentQuotaDeltaPct: 4,
      touchedFiles: [],
    },
  });
  assert.match(ticket, /净省 AG 11650 tok/);
  assert.match(ticket, /Codex 5h -4%/);
  assert.match(ticket, /CB 0.25 积分/);
  assert.match(ticket, /AG编排 350 tok/);

  // Verify UI source & HUD reflect new channel-separated labels
  const appJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp', 'ui-src', 'app.js'), 'utf8');
  assert.match(appJs, /今日净省 AG 等效/);
  assert.match(appJs, /CodeBuddy 单日积分上限/);
  assert.match(appJs, /formatChannelWasteLine/);

  const hudBuf = fs.readFileSync(path.join(PLUGIN_ROOT, 'scripts', 'nagi-hud.ps1'));
  assert.equal(hudBuf[0], 0xef, 'nagi-hud.ps1 must keep UTF-8 BOM');
  assert.equal(hudBuf[1], 0xbb);
  assert.equal(hudBuf[2], 0xbf);
  assert.match(hudBuf.toString('utf8'), /今日净省 AG/);
});
