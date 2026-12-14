import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const plugin = process.env.NAGI_TEST_PLUGIN_DIR || fileURLToPath(new URL('../../plugin/', import.meta.url));
const lib = (name) => import(pathToFileURL(path.join(plugin, 'scripts', 'lib', name)).href);
const { readLatestCodexRateLimitTail, startCodexSessionWatcher } = await lib('codex-usage.mjs');
const { probeCodexQuota, probeCodeBuddyQuota } = await lib('quota-probe.mjs');
const { setCodeBuddyCalibration, computeCalibratedCodeBuddyBalance, recordUsageEvent, loadUsageLedger } = await lib('config-store.mjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v25-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const sessionsDir = path.join(root, 'sessions');
  fs.mkdirSync(sessionsDir);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const day = path.join(sessionsDir, String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
  return {
    root, sessionsDir, day, runtimeDir: root,
    file: path.join(day, 'rollout-test.jsonl'),
    live: path.join(root, 'codex-live-quota.json'),
    ledger: path.join(root, 'usage-ledger.json'),
    hud: path.join(root, 'hud-snapshot.json'),
  };
}

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const reset = Math.floor(Date.now() / 1000) + 3600;
function event(used, timestamp = new Date().toISOString()) {
  return JSON.stringify({
    timestamp, type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { total_tokens: 321 } },
      rate_limits: {
        primary: { used_percent: used, resets_at: reset, window_minutes: 300 },
        secondary: { used_percent: 36, resets_at: reset + 86400, window_minutes: 10080 },
        plan_type: 'pro', credits: { balance: '12' },
      },
    },
  }) + '\n';
}

async function waitFor(check) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for live quota');
    await delay(20);
  }
}

test('Codex tail reads exactly the final 8192 bytes and skips partial records', (t) => {
  const { day, file } = fixture(t);
  fs.mkdirSync(day, { recursive: true });
  const timestamp = new Date().toISOString();
  fs.writeFileSync(file, event(1) + '大'.repeat(500000) + '\n' + event(22) + event(74, timestamp) +
    '{"payload":{"type":"token_count","rate_limits":null}}\n{"rate_limits":');
  const size = fs.statSync(file).size;
  const spy = t.mock.method(fs, 'readSync');
  const snap = readLatestCodexRateLimitTail(file);
  assert.equal(spy.mock.callCount(), 1);
  assert.deepEqual(spy.mock.calls[0].arguments.slice(2), [0, 8192, size - 8192]);
  assert.equal(snap.updatedAt, timestamp);
  assert.equal(snap.primaryWindow.usedPercent, 74);
  assert.equal(snap.primaryWindow.remainingPercent, 26);
  assert.equal(snap.primaryWindow.resetsAt, new Date(reset * 1000).toISOString());
  assert.equal(snap.secondaryWindow.remainingPercent, 64);
  assert.equal(snap.secondaryWindow.resetsAt, new Date((reset + 86400) * 1000).toISOString());
  assert.equal(snap.planType, 'pro');
  assert.equal(snap.credits.balance, '12');
  assert.equal(readLatestCodexRateLimitTail(file, 32), null);
});

test('fs.watch handles late day creation, coalesces writes, merges cooldowns and stops', async (t) => {
  const f = fixture(t);
  const updates = [];
  const watcher = startCodexSessionWatcher({ ...f, debounceMs: 60, onUpdate: (s) => updates.push(s) });
  t.after(() => watcher.stop());
  fs.mkdirSync(f.day, { recursive: true });
  fs.writeFileSync(f.file, event(3));
  fs.appendFileSync(f.file, event(20));
  await waitFor(() => updates.length === 1);
  assert.deepEqual(read(f.live), updates[0]);
  assert.equal(updates[0].sourceFile, f.file);
  fs.appendFileSync(f.file, event(49));
  await waitFor(() => updates.length === 2);
  fs.writeFileSync(path.join(f.root, 'health-state.json'), JSON.stringify({
    routes: { 'codex/one': { cooldownUntil: new Date(Date.now() + 60000).toISOString() } },
  }));
  const open = t.mock.method(fs, 'openSync');
  const quota = probeCodexQuota(f);
  assert.equal(open.mock.calls.some((c) => c.arguments[0] === f.file), false);
  open.mock.restore();
  assert.match(quota.source, /codex-live-quota/);
  assert.equal(quota.activeCooldownCount, 1);
  assert.equal(quota.latestSessionTokens, 321);
  assert.equal(quota.primaryWindow.remainingPercent, 51);
  fs.writeFileSync(path.join(f.day, 'rollout-older.jsonl'), event(2, '2020-01-01T00:00:00Z'));
  assert.equal(watcher.refreshNow().primaryWindow.remainingPercent, 51);
  watcher.stop();
  await delay(20);
  fs.appendFileSync(f.file, event(83));
  await delay(140);
  assert.equal(updates.length, 2);
  assert.equal(read(f.live).primaryWindow.remainingPercent, 51);
  assert.equal(probeCodexQuota(f).primaryWindow.remainingPercent, 17);
});

test('watcher switches to the new year at local midnight and respects window resets', (t) => {
  const midnight = new Date(2027, 0, 1).getTime();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: midnight - 1000 });
  const f = fixture(t);
  const day = path.join(f.sessionsDir, '2027', '01', '01');
  fs.mkdirSync(day, { recursive: true });
  const row = JSON.parse(event(77, new Date(midnight).toISOString()));
  row.payload.rate_limits.primary.resets_at = midnight / 1000 + 1;
  row.payload.rate_limits.secondary.resets_at = midnight / 1000 + 3600;
  fs.writeFileSync(path.join(day, 'rollout-next.jsonl'), JSON.stringify(row));
  const watcher = startCodexSessionWatcher(f);
  t.after(() => watcher.stop());
  assert.equal(fs.existsSync(f.live), false);
  t.mock.timers.tick(1000);
  assert.equal(read(f.live).primaryWindow.remainingPercent, 23);
  t.mock.timers.tick(1500);
  const quota = probeCodexQuota(f);
  assert.equal(quota.primaryWindow.remainingPercent, 100);
  assert.equal(quota.secondaryWindow.remainingPercent, 64);
});

test('a corrupt live file falls back to rollouts and newer usage errors still override the 5h window', (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.day, { recursive: true });
  fs.writeFileSync(f.live, '{');
  fs.writeFileSync(f.file, event(9, new Date(Date.now() - 1000).toISOString()));
  const message = 'try again at 12:00.';
  fs.writeFileSync(path.join(f.day, 'rollout-limit.jsonl'), JSON.stringify({
    timestamp: new Date().toISOString(),
    payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded', message } },
  }));
  const quota = probeCodexQuota(f);
  assert.equal(quota.primaryWindow.remainingPercent, 0);
  assert.equal(quota.primaryWindow.resetHint, '12:00');
  assert.equal(quota.lastLimitError, message);
});

test('CodeBuddy anchors exclude history, equal timestamps, other slots and channels', (t) => {
  const f = fixture(t);
  assert.equal(probeCodeBuddyQuota({ runtimeDir: f.root, ledger: {} }).remainingCredits, null);
  const record = (estimatedCredits, timestamp, slotId, channel = 'codebuddy') =>
    recordUsageEvent({ channel, route: channel + '/test', ok: true, estimatedCredits, timestamp, slotId }, f.ledger);
  record(80, '2020-01-01T00:00:00Z');
  const anchor = setCodeBuddyCalibration({ officialRemaining: 10, note: '本机' }, f.ledger);
  setCodeBuddyCalibration({ officialRemaining: 3, slotId: 'other' }, f.ledger);
  const after = new Date(Date.now() + 1000).toISOString();
  record(40, anchor.calibratedAt);
  record(1.1, after);
  record(2.2, after, 'default');
  record(50, after, 'other');
  record(30, after, 'default', 'codex');
  const ledger = loadUsageLedger(f.ledger);
  assert.equal(ledger.cbCalibration.default.note, '本机');
  assert.deepEqual(computeCalibratedCodeBuddyBalance(ledger), {
    calibrated: true, officialRemaining: 10, deltaSinceCalibration: 3.3, estimatedRemaining: 6.7,
    calibratedAt: anchor.calibratedAt, source: 'manual',
  });
  assert.equal(computeCalibratedCodeBuddyBalance(ledger, { slotId: 'other' }).estimatedRemaining, 0);
  assert.equal(probeCodeBuddyQuota({ runtimeDir: f.root, ledger }).remainingCredits, 6.7);
  assert.throws(() => setCodeBuddyCalibration({ officialRemaining: Infinity }, f.ledger), /officialRemaining/);
  assert.throws(() => setCodeBuddyCalibration({ slotId: '__proto__', officialRemaining: 1 }, f.ledger), /slotId/);
  assert.equal(fs.existsSync(f.ledger + '.lock'), false);
  fs.writeFileSync(f.ledger, '{');
  assert.throws(() => setCodeBuddyCalibration({ officialRemaining: 3 }, f.ledger));
  assert.equal(fs.readFileSync(f.ledger, 'utf8'), '{');
});

// Exercise the real stdio server with isolated environment and streams, without installing SDK files.
async function connectServer(t, f) {
  const mcp = path.join(plugin, 'mcp');
  const installed = path.join(process.env.USERPROFILE || os.homedir(), '.gemini/config/plugins/nagi-team/mcp');
  const sdkRoot = fs.existsSync(path.join(mcp, 'node_modules/@modelcontextprotocol/sdk')) ? mcp : installed;
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    require('node:module').registerHooks({
      resolve(name, context, next) {
        return next(name, name.startsWith('@modelcontextprotocol/sdk/') ? { ...context, parentURL: workerData.parentURL } : context);
      },
    });
    import(workerData.entry);
  `, {
    eval: true, stdin: true, stdout: true,
    workerData: {
      entry: pathToFileURL(path.join(mcp, 'server.mjs')).href,
      parentURL: pathToFileURL(path.join(sdkRoot, 'package.json')).href,
    },
    env: {
      ...process.env, USERPROFILE: f.root, NAGI_RUNTIME_DIR: f.root, NAGI_CODEX_SESSIONS_DIR: f.sessionsDir,
      NAGI_USAGE_LEDGER_PATH: f.ledger, NAGI_TEAM_CONFIG_PATH: path.join(f.root, 'config.json'),
      NAGI_TEAM_MD_PATH: path.join(f.root, 'team.md'), NAGI_PROFILES_PATH: path.join(f.root, 'profiles.json'),
      NAGI_AGENTS_MD_PATH: path.join(f.root, 'AGENTS.md'), NAGI_UI_HTML: process.env.NAGI_UI_HTML || path.join(mcp, 'ui/dist/app.html'),
    },
  });
  t.after(async () => { await worker.terminate(); });
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    assert.equal(reply.id, id);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'v25', version: '1' } });
  worker.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return rpc;
}

test('MCP calibration enforces panelToken and persists the anchor, live writes update both HUD and panel', { timeout: 12000 }, async (t) => {
  const f = fixture(t);
  const rpc = await connectServer(t, f);
  const tools = await rpc('tools/list', {});
  const gateway = tools.tools.find((tool) => tool.name === 'nagi_config_manage');
  assert.ok(gateway.inputSchema.properties.action.enum.includes('calibrate_cb_quota'));
  const ui = await rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const panelToken = ui.contents[0].text.match(/name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(panelToken);
  const calibrate = (token, officialRemaining, slotId) => rpc('tools/call', {
    name: 'nagi_config_manage',
    arguments: { action: 'calibrate_cb_quota', panelToken: token, payload: { officialRemaining, slotId, note: '控制台' } },
  });
  await assert.rejects(calibrate(undefined, 20), /403/);
  await assert.rejects(calibrate('invalid', 20), /403/);
  await assert.rejects(calibrate(panelToken, -1), /officialRemaining/);
  await assert.rejects(calibrate(panelToken, '1'), /officialRemaining/);
  assert.equal(fs.existsSync(f.ledger), false);
  const result = await calibrate(panelToken, 12.5);
  assert.equal(result.structuredContent.quotas.codebuddy.remainingCredits, 12.5);
  assert.equal((await calibrate(panelToken, 0, 'work')).structuredContent.quotas.codebuddy.remainingCredits, 0);
  assert.equal(read(f.ledger).cbCalibration.default.officialRemaining, 12.5);
  assert.equal(read(f.ledger).cbCalibration.work.note, '控制台');
  const before = read(f.hud);
  fs.mkdirSync(f.day, { recursive: true });
  const timestamp = new Date().toISOString();
  fs.writeFileSync(f.file, event(55, timestamp));
  await waitFor(() => read(f.hud).codexLiveUpdatedAt === timestamp);
  const hud = read(f.hud);
  assert.equal(hud.codex5hRem, 45);
  assert.equal(hud.codexWeekRem, 64);
  assert.equal(hud.ofmTotal, before.ofmTotal);
  const poll = await rpc('tools/call', {
    name: 'nagi_runtime_ops', arguments: { panelToken, op: 'poll_runs', payload: { codexOnly: true } },
  });
  assert.equal(poll.structuredContent.codex.primaryWindow.remainingPercent, 45);
  const unchanged = await rpc('tools/call', {
    name: 'nagi_runtime_ops',
    arguments: { panelToken, op: 'poll_runs', payload: { codexOnly: true, since: timestamp, five: 45, week: 64 } },
  });
  assert.equal(unchanged.structuredContent, undefined);
});

test('HUD retains UTF-8 BOM, parses in PowerShell and selects the newest window readings', (t) => {
  const f = fixture(t);
  const hud = path.join(plugin, 'scripts/nagi-hud.ps1');
  assert.deepEqual([...fs.readFileSync(hud).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  fs.writeFileSync(f.live, JSON.stringify({
    updatedAt: '2026-03-01T00:00:00Z', primaryWindow: { remainingPercent: 0 }, secondaryWindow: { remainingPercent: 36 },
  }));
  const command = `
    $ErrorActionPreference = 'Stop'
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($env:HUD_PATH, [ref]$null, [ref]$errors)
    if ($errors.Count) { throw ($errors -join ' ') }
    foreach ($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst]}, $false)) {
      if ($fn.Name -in 'Read-JsonSafe','Get-QuotaTime','Get-CodexRemaining','Update-CodexQuota') {
        . ([scriptblock]::Create($fn.Extent.Text))
      }
    }
    $liveFile = $env:LIVE_PATH
    $snapFile = $env:SNAP_PATH
    $lblMiniQuota = @{ Text = '' }
    $lblCodex = @{ Text = '' }
    $snap = @{ codex5hRem = 99; codexWeekRem = 81; codexLiveUpdatedAt = '2026-02-01T00:00:00Z' }
    Update-CodexQuota $snap
    if ($lblCodex.Text -ne '0%/36%') { throw $lblCodex.Text }
    $snap.codexLiveUpdatedAt = '2026-04-01T00:00:00Z'
    Update-CodexQuota $snap
    if ($lblMiniQuota.Text -ne 'CX 99%/81%') { throw $lblMiniQuota.Text }
  `;
  const ps = spawnSync(process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { env: { ...process.env, HUD_PATH: hud, LIVE_PATH: f.live, SNAP_PATH: f.hud }, windowsHide: true, stdio: 'inherit', timeout: 10000 });
  assert.ifError(ps.error);
  assert.equal(ps.status, 0);
});
