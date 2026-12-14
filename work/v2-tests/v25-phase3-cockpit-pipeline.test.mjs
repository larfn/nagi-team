import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginDir =
  process.env.NAGI_TEST_PLUGIN_DIR ||
  [new URL('../../plugin/', import.meta.url), new URL('../nagi-team/', import.meta.url)]
    .map((u) => fileURLToPath(u))
    .find((p) => fs.existsSync(path.join(p, 'mcp', 'ui-src', 'components', 'header-cockpit.js'))) ||
  fileURLToPath(new URL('../../plugin/', import.meta.url));
const mcp = pathToFileURL(path.join(pluginDir, 'mcp') + path.sep);
const cockpit = new URL('ui-src/components/header-cockpit.js', mcp);
const pipeline = new URL('ui-src/components/route-pipeline.js', mcp);
const now = Date.parse('2026-12-13T12:00:00Z');

test('驾驶舱可独立渲染两种密度，按成功明细拆分今日和近 7 日，余额相对校准锚点显示', async () => {
  const { renderHeaderCockpit } = await import(cockpit);
  const recent = [
    { route: 'our-free-model/a', savedAgTokens: 200 },
    { route: 'codebuddy/hy4flash-free', savedAgTokens: 100 },
    { route: 'codebuddy/mimo', savedAgTokens: 400 },
    { route: 'codex/main', inputTokens: 1900, cachedInputTokens: 1000 },
    { route: 'codex/main', ok: false, savedAgTokens: 9000 },
    { route: 'codex/main', at: '2026-12-07T00:00:00Z', savedAgTokens: 500 },
    { route: 'codex/main', at: '2026-12-06T23:59:59Z', savedAgTokens: 6000 },
  ].map(row => ({ ok: true, at: new Date(now).toISOString(), ...row }));
  const data = {
    ledger: { recent },
    efficiency: {
      todaySavedAgTokens: 1500, netSavedAgTokens: 1150, todayAgLossTokens: 350,
      weeklySavedAgTokens: 2200, weeklyNetSavedAgTokens: 1850, weeklyAgLossTokens: 350,
      todayWastedByChannel: { codebuddy: { calls: 1, credits: 0.25 } },
    },
    quotas: {
      codex: { primaryWindow: { remainingPercent: 70 }, secondaryWindow: { remainingPercent: 25 } },
      codebuddy: {
        authenticated: true, activeSlot: 'b',
        accounts: [{ id: 'a', label: '账号1' }, { id: 'b', label: '账号2' }],
        remainingCredits: 60,
        calibration: { calibrated: true, officialRemaining: 150, calibratedAt: new Date(now).toISOString() },
      },
      ofm: { gatewayOnline: true, confirmedTotal: 26, readyCount: 24, activeCooldownCount: 2 },
    },
  };
  for (const compact of [false, true]) {
    const html = renderHeaderCockpit(data, { compact, pulse: true, now });
    assert.equal(html.match(/class="roi-energy"/g).length, 2);
    assert.match(html, /roi-free" style="flex-grow:300"/);
    assert.match(html, /roi-codebuddy" style="flex-grow:400"/);
    assert.match(html, /roi-codex" style="flex-grow:800"/);
    assert.match(html, /roi-codex" style="flex-grow:1300"/);
    assert.match(html, /roi-other" style="flex-grow:200"/);
    assert.match(html, /缓存 1000 tok[\s\S]+10% 折算去水分/);
    assert.match(html, /CB 0\.25积分 \(1次\) · AG编排 -350 tok/);
    assert.match(html, /cockpit-codex codex-pulse/);
    assert.match(html, /codex-5h".*width:70%/);
    assert.match(html, /codex-7d".*width:25%/);
    assert.match(html, /data-switch-cb-account="a"\s+aria-pressed="false"/);
    assert.match(html, /cb-slot is-active" data-switch-cb-account="b"\s+aria-pressed="true"/);
    assert.match(html, /cb-balance".*width:40%/);
    assert.match(html, /24\/26/);
    for (const id of ['btnCaptureCb', 'btnCalibrateCb', 'cbCalibrationForm', 'cbRemaining', 'btnCancelCb']) {
      assert.equal(html.split(`id="${id}"`).length, 2);
    }
  }
  const empty = renderHeaderCockpit({ quotas: { codebuddy: { accounts: [{ id: 'a', label: '<b>' }] } } });
  assert.match(empty, /&lt;b&gt;/);
  assert.doesNotMatch(empty, /codex-pulse|NaN|undefined|<b>/);
});

test('轨道实际首发、冷却环、单路线解封、预算绕行和链路编辑', async () => {
  const { evaluateRoutePipeline, renderRoutePipeline } = await import(pipeline);
  const config = {
    enabled: true, budgetMode: 'free-only',
    models: ['paid', 'cool', 'first', 'disabled', 'backup'].map(id => ({
      id, label: id, enabled: id !== 'disabled', free: id !== 'paid', channel: 'codebuddy',
    })),
  };
  const task = { chain: config.models.map(m => m.id) };
  const health = { routes: { cool: {
    lastCategory: 'rate-limited', lastFailureAt: new Date(now - 60000).toISOString(),
    cooldownUntil: new Date(now + 60000).toISOString(),
  } } };
  const ev = evaluateRoutePipeline(config, task, {}, { health }, now);
  assert.equal(ev.effectiveIndex, 2);
  assert.equal(ev.effectiveRoute, 'first');
  assert.equal(ev.fallbackTriggered, true);
  const preview = renderRoutePipeline(ev.nodes, { compact: true, preview: true });
  assert.match(preview, /pipeline-preview/);
  assert.match(preview, /pipeline-stop is-effective/);
  assert.match(preview, /pipeline-stop is-blocked bypass/);
  assert.match(preview, /data-pipeline-cd="cool"/);
  for (const compact of [false, true]) {
    const html = renderRoutePipeline(ev.nodes, { taskIndex: 2, compact });
    assert.match(html, /route-pipeline/);
    assert.equal(html.match(/pipeline-node is-blocked bypass/g).length, 2);
    assert.match(html, /pipeline-node is-cooling/);
    assert.match(html, /429 · 剩余 01:00/);
    assert.match(html, /--remaining:50%/);
    assert.equal(html.match(/data-reset-route=/g).length, 1);
    assert.match(html, /data-reset-route="cool"[^>]*>立即解封/);
    assert.equal(html.match(/pipeline-node is-effective/g).length, 1);
    assert.match(html, /pipeline-node is-effective[^>]*data-drag-task="2" data-drag-idx="2"/);
    assert.match(html, /pipeline-node is-ready/);
    for (const action of ['move-top', 'move-up', 'move-down', 'remove-chain']) {
      assert.ok(html.includes(`data-${action}="2:2"`));
    }
  }
  assert.equal(evaluateRoutePipeline(config, task, { budgetMode: 'all' }, { health }, now).effectiveIndex, 0);
  assert.equal(evaluateRoutePipeline(config, task, {}, { health }, now + 60000).effectiveIndex, 1);
  assert.equal(evaluateRoutePipeline(config, task, { disabledChannels: ['codebuddy'] }).allBlocked, true);
  assert.equal(evaluateRoutePipeline({ ...config, draining: true }, task).allBlocked, true);
});

test('单文件 HTML 同时包含新组件、原有交互入口和回归文案', () => {
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || new URL('ui/dist/app.html', mcp), 'utf8');
  const js = html.split('<script type="module">')[1].split('</script>')[0];
  for (const text of [
    'header-cockpit', 'roi-energy', 'cockpit-waterlines', 'codex-pulse', 'data-switch-cb-account',
    'capture_cb_account', 'switch_cb_account', 'calibrate_cb_quota', 'btnCalibrateCb', 'btnCaptureCb',
    'route-pipeline', 'pipeline-signal', 'data-pipeline-cd', 'reset_health', 'data-reset-route',
    'data-drag-task', 'data-add-chain', 'data-task-preset', 'data-sim-mode', 'simModeSelectCompact',
    '今日净省 AG 等效（估算）', 'CodeBuddy 单日积分上限', '本周省钱 & 提速战报', 'data-resume-run',
    'btnToggleHud', 'btnKillAllRuns', 'btnDrainShutdown', 'btnSyncCodexModels', 'btnToggleAutoDelegate',
    '隐式路由分类测试', '同会话避坑记忆', '双路并发赛马', '核心差异 Diff',
  ]) assert.ok(js.includes(text), text);
  assert.ok(html.includes('@keyframes codex-sync'));
  assert.ok(html.includes('conic-gradient('));
  assert.ok(html.includes(fs.readFileSync(new URL('ui-src/styles.css', mcp), 'utf8').trim()));
  const entry = fs.readFileSync(new URL('ui-src/app.js', mcp), 'utf8');
  for (const text of ['今日净省 AG 等效', 'CodeBuddy 单日积分上限', 'formatChannelWasteLine']) {
    assert.ok(entry.includes(text), text);
  }
});

test('node --check 检查入口、两个组件及本测试', () => {
  for (const file of [new URL('ui-src/app.js', mcp), cockpit, pipeline, import.meta.url]) {
    const result = spawnSync(process.execPath, ['--check', fileURLToPath(file)], { stdio: 'inherit' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, String(file));
  }
});
