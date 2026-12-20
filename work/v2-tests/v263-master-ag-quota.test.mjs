import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectAllQuotas, probeAntigravityQuota } from '../../plugin/scripts/lib/quota-probe.mjs';
import { renderHeaderCockpit } from '../../plugin/mcp/ui-src/components/header-cockpit.js';
import { computeEfficiencyStats, createDefaultConfig, recordUsageEvent } from '../../plugin/scripts/lib/config-store.mjs';

function fixture(t) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-ag-quota-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  return { runtimeDir, agDir: path.join(runtimeDir, 'antigravity'), health: {}, ledger: {} };
}

test('AG detection reads metadata only and respects explicit directory over NAGI_AG_DIR', t => {
  const opts = fixture(t);
  const previous = process.env.NAGI_AG_DIR;
  process.env.NAGI_AG_DIR = opts.agDir;
  t.after(() => {
    if (previous == null) delete process.env.NAGI_AG_DIR;
    else process.env.NAGI_AG_DIR = previous;
  });
  const probe = () => probeAntigravityQuota({ health: {}, ledger: {} });
  const missing = probe();
  assert.equal(missing.installed, false);
  assert.equal(missing.status, 'offline');
  assert.equal(missing.statusLabel, '未检测到本机 AG');
  assert.equal(missing.remainingPercent, null);
  assert.equal(fs.existsSync(opts.agDir), false);
  fs.mkdirSync(opts.agDir);
  assert.equal(probe().installed, true);
  fs.writeFileSync(path.join(opts.agDir, 'antigravity_state.pbtxt'), 'opaque');
  const read = t.mock.method(fs, 'readFileSync');
  const list = t.mock.method(fs, 'readdirSync');
  const ready = probe();
  assert.equal(read.mock.callCount(), 0);
  assert.equal(list.mock.callCount(), 0);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.statusLabel, '本机就绪');
  assert.equal(probeAntigravityQuota({ ...opts, agDir: path.join(opts.runtimeDir, 'missing') }).installed, false);
});

test('AG counts only active AG cooldowns and separates master savings from actual usage', t => {
  const opts = fixture(t);
  fs.mkdirSync(opts.agDir);
  const future = { cooldownUntil: new Date(Date.now() + 60000).toISOString() };
  opts.health.routes = {
    'antigravity/a': future, 'antigravity/b': future, 'codex/c': future,
    'antigravity/old': { cooldownUntil: new Date(0).toISOString() },
  };
  const today = new Date().toISOString().slice(0, 10);
  opts.ledger = {
    dailySavedAgTokens: { [today]: 1234 }, dailySavedAgTurns: { [today]: 3 },
    channels: { antigravity: { calls: 'bad', inputTokens: -5, outputTokens: Infinity } },
  };
  opts.config = { channels: { antigravity: { remainingPercent: 63 } } };
  const ag = probeAntigravityQuota(opts);
  assert.equal(ag.status, 'cooling-down');
  assert.equal(ag.statusLabel, '冷却中');
  assert.equal(ag.activeCooldownCount, 2);
  assert.deepEqual([ag.todayCalls, ag.totalCalls, ag.todayTokens, ag.totalTokens], [0, 0, 0, 0]);
  assert.deepEqual([ag.todaySavedAgTokens, ag.todaySavedAgTurns], [1234, 3]);
  assert.equal(ag.remainingPercent, 63);
  opts.ledger.agCalibration = { remainingPercent: 0 };
  assert.equal(probeAntigravityQuota(opts).remainingPercent, 0);
  opts.config.channels.antigravity.remainingPercent = 150;
  opts.ledger.agCalibration.remainingPercent = null;
  assert.equal(probeAntigravityQuota(opts).remainingPercent, null);
});

test('collectAllQuotas retains existing channels and counts real AG ledger events once across UTC days', async t => {
  const { agDir, runtimeDir } = fixture(t);
  fs.mkdirSync(agDir);
  const ledgerPath = path.join(runtimeDir, 'usage-ledger.json');
  const event = { channel: 'antigravity', route: 'antigravity/a', ok: true, inputTokens: 100, outputTokens: 30 };
  recordUsageEvent({ ...event, timestamp: new Date(Date.now() - 86400000).toISOString() }, ledgerPath);
  recordUsageEvent({ ...event, channel: 'codex', route: 'codex/b' }, ledgerPath);
  recordUsageEvent({ ...event, inputTokens: 20 }, ledgerPath);
  const quotas = await collectAllQuotas({ runtimeDir, config: {}, env: { NAGI_AG_DIR: agDir } });
  for (const key of ['antigravity', 'codex', 'codebuddy', 'ofm']) assert.equal(quotas[key].channel, key);
  const ag = quotas.antigravity;
  assert.equal(ag.installed, true);
  assert.deepEqual([ag.todayCalls, ag.totalCalls, ag.todayTokens, ag.totalTokens], [1, 2, 50, 180]);
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  ledger.recent = [];
  const partial = probeAntigravityQuota({ agDir, ledger, health: {} });
  assert.equal(partial.todayTokensPartial, true);
  assert.equal(partial.totalTokens, 180);
  ledger.channels.antigravity.todayTokens = 50;
  const daily = probeAntigravityQuota({ agDir, ledger, health: {} });
  assert.equal(daily.todayTokens, 50);
  assert.equal(daily.todayTokensPartial, false);
});

for (const [masterChannel, label, slots] of [
  ['antigravity', 'AG', ['codex', 'cb', 'ofm']],
  ['codex', 'Codex', ['ag', 'cb', 'ofm']],
  ['dsh', 'DSH', ['codex', 'cb', 'ag']],
]) {
  for (const compact of [true, false]) {
    test(`${masterChannel} / ${compact ? 'compact' : 'detailed'} preserves ordered slots and master labels`, () => {
      const config = { ...createDefaultConfig(), masterChannel };
      const efficiency = {
        ...computeEfficiencyStats(config, {}),
        latestRunSavings: { savedAgTokens: 300, savedAgTurns: 1, subagentCostLabel: 'free' },
        todayAgLossTokens: 350,
      };
      const quotas = { antigravity: { status: 'ready', statusLabel: '本机就绪', remainingPercent: 42,
        todayCalls: 2, totalCalls: 3, todayTokens: 123, totalTokens: 400 } };
      const html = renderHeaderCockpit({ config, efficiency, quotas }, { compact, pulse: true });
      const [report, cards] = html.split('cockpit-waterlines">');
      assert.deepEqual([...cards.matchAll(/<section class="card cockpit-(\w+)/g)].map(m => m[1]), slots);
      const names = { codex: 'Codex CLI', cb: 'CodeBuddy CLI', ofm: 'DSH OFM', ag: 'Antigravity' };
      for (const [key, name] of Object.entries(names)) assert.equal(html.includes(name), slots.includes(key), name);
      for (const text of [`今日净省 ${label} 等效（估算）`, `上次子代理消耗 / 净省${label}`,
        `近 7 日净省 ${label}`, `${label}编排 -350 tok`]) assert.ok(report.includes(text), text);
      if (masterChannel !== 'antigravity') {
        assert.doesNotMatch(report, /净省\s*AG|AG\s*编排/);
        assert.match(cards, /ag-balance".*width:42%/);
        assert.match(cards, /今日 AG 2 次.*123 tok/);
        assert.equal(cards.includes('AG 累计调用'), !compact);
      }
    });
  }
}

test('default layout, escaped AG data, uncalibrated savings and explicit zero balance', () => {
  assert.equal(renderHeaderCockpit({}), renderHeaderCockpit({ config: { masterChannel: 'antigravity' } }));
  const data = {
    config: { masterChannel: 'codex' },
    efficiency: { masterLabel: 'Codex <test>', todaySavedAgTokens: 432, todaySavedAgTurns: 2 },
    quotas: { antigravity: { statusLabel: '<test>', note: '"<test>&' } },
  };
  const html = renderHeaderCockpit(data);
  assert.match(html, /今日净省 Codex &lt;test&gt;/);
  assert.match(html, /title="&quot;&lt;test&gt;&amp;"/);
  assert.match(html, /今日 Codex 分流.*2 轮 · 432 tok/);
  assert.match(html, /未校准/);
  assert.doesNotMatch(html, /ag-balance|<test>|undefined|NaN/);
  data.quotas.antigravity.remainingPercent = 0;
  assert.match(renderHeaderCockpit(data), /ag-balance".*width:0%/);
});

test('built panel includes the AG card and its styles', () => {
  const html = fs.readFileSync(new URL('../../plugin/mcp/ui/dist/app.html', import.meta.url), 'utf8');
  assert.match(html, /\.card\.cockpit-ag/);
  assert.match(html, /<section class="card cockpit-ag"/);
});

test('P2 regressions: masterChannel normalization, disabled AG card, stale efficiency label, daily conflict & overflow', () => {
  const today = new Date().toISOString().slice(0, 10);
  // Conflicting daily aggregate (0) vs actual today rows (30) & huge-number overflow guard
  const agConflict = probeAntigravityQuota({
    agDir: path.join(os.tmpdir(), 'nagi-nonexistent-ag-dir-for-test'),
    health: { routes: {} },
    ledger: {
      channels: { antigravity: { todayDate: today, today: 1, calls: 2, todayTokens: 0 } },
      recent: [
        { channel: 'antigravity', at: `${today}T01:00:00Z`, inputTokens: 10, outputTokens: 20 },
        { channel: 'antigravity', at: '2020-01-01T01:00:00Z', inputTokens: 1e308, outputTokens: 1e308 },
      ],
    },
  });
  assert.equal(agConflict.todayTokens, 30);
  assert.equal(agConflict.todayTokensPartial, true);
  assert.equal(Number.isFinite(agConflict.totalTokens), true);

  // Mixed-case whitespace masterChannel, disabled AG channel, stale efficiency masterLabel, and HTML escaping
  const html = renderHeaderCockpit({
    config: {
      masterChannel: ' CoDeX ',
      channels: { antigravity: { enabled: false }, codex: { enabled: true }, codebuddy: { enabled: true } },
    },
    quotas: {
      antigravity: { status: 'ready', statusLabel: '本机就绪', remainingPercent: null, totalCalls: 0, totalTokens: 0 },
      codex: {},
      codebuddy: {},
      ofm: { readyCount: '<b>1</b>', confirmedTotal: 26 },
    },
    efficiency: {
      masterChannel: 'dsh',
      masterLabel: 'DSH / 应被忽略',
      weeklyFreeCalls: '<img src=x>',
      weeklyTotalCalls: 5,
      freeSharePct: 50,
    },
  });
  assert.match(html, /cockpit-ag/);
  assert.doesNotMatch(html, /cockpit-codex/);
  assert.match(html, /已关闭/);
  assert.match(html, /今日净省 Codex 等效/);
  assert.doesNotMatch(html, /DSH \/ 应被忽略/);
  assert.doesNotMatch(html, /<img src=x>|<b>1<\/b>/);
});
