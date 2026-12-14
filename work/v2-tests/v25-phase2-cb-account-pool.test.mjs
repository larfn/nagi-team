import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const plugin = process.env.NAGI_TEST_PLUGIN_DIR || fileURLToPath(new URL('../../plugin/', import.meta.url));
const lib = (name) => import(pathToFileURL(path.join(plugin, 'scripts', 'lib', name)).href);
const {
  captureAccount, detectCodeBuddyAuthDir, listAccounts, prepareIsolatedAccountEnv, selectBestAccount, setActiveAccount,
} = await lib('cb-account-pool.mjs');
const { recordRouteFailure, recordRouteSuccess, getRouteCooldown } = await lib('resilience.mjs');
const { setCodeBuddyCalibration, recordUsageEvent } = await lib('config-store.mjs');
const { probeCodeBuddyQuota } = await lib('quota-probe.mjs');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v25-pool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const auth = path.join(root, '.codebuddy');
  const runtimeDir = path.join(root, 'runtime');
  const ledgerPath = path.join(runtimeDir, 'usage-ledger.json');
  const login = (name) => {
    fs.mkdirSync(auth, { recursive: true });
    fs.writeFileSync(path.join(auth, 'auth.json'), JSON.stringify({ name }));
  };
  return {
    root, homeDir: root, auth, runtimeDir, ledgerPath, login,
    pool: path.join(runtimeDir, 'cb-accounts/pool.json'),
    healthPath: path.join(runtimeDir, 'health-state.json'),
    env: {
      ...process.env, HOME: root, USERPROFILE: root, NAGI_RUNTIME_DIR: runtimeDir, NAGI_PARENT_RUN_ID: '',
      NAGI_USAGE_LEDGER_PATH: ledgerPath, NAGI_TEAM_CONFIG_PATH: path.join(root, 'config.json'),
      NAGI_TEAM_MD_PATH: path.join(root, 'team.md'), NAGI_PROFILES_PATH: path.join(root, 'profiles.json'),
      NAGI_AGENTS_MD_PATH: path.join(root, 'AGENTS.md'), NAGI_CODEX_SESSIONS_DIR: path.join(root, 'sessions'),
    },
  };
}

function capturePair(f) {
  for (const id of ['slot-1', 'slot-2']) {
    f.login(id);
    captureAccount(id, f);
  }
  f.login('host');
}

test('capture filters caches, isolates profiles and replaces stale files on recapture', (t) => {
  const f = fixture(t);
  assert.equal(detectCodeBuddyAuthDir(f.root), null);
  assert.throws(() => captureAccount('slot-1', f), /登录/);
  f.login('first');
  assert.equal(detectCodeBuddyAuthDir(f.root), f.auth);
  for (const dir of ['logs', 'tmp', 'cache', 'projects', 'sessions', 'local_storage']) {
    fs.mkdirSync(path.join(f.auth, dir));
    fs.writeFileSync(path.join(f.auth, dir, 'entry_abc.info'), 'mock');
  }
  fs.writeFileSync(path.join(f.auth, 'local_storage/entry_abc.info.tmp'), 'ignore');
  fs.writeFileSync(path.join(f.auth, 'history.json'), 'ignore');
  fs.writeFileSync(path.join(f.auth, 'settings.json'), '{}');
  const slot = captureAccount('slot-1', { ...f, label: '主账号' });
  assert.equal(slot.filesCount, 3);
  assert.equal(read(f.pool).slots['slot-1'].sourceDir, f.auth);
  assert.equal(fs.existsSync(f.pool + '.lock'), false);
  f.login('second');
  captureAccount('slot-2', f);
  assert.equal(listAccounts(f).find((s) => s.active).label, '主账号');
  setActiveAccount('slot-2', f);
  assert.equal(read(f.pool).activeSlot, 'slot-2');
  assert.equal(listAccounts(f).find((s) => s.active).id, 'slot-2');
  assert.throws(() => setActiveAccount('unknown', f), /未托管/);
  for (const id of ['../other', '..\\other', 'a/b', 'a:b', 'a.b', 'a'.repeat(25), '__proto__', '', 3]) {
    for (const op of [captureAccount, setActiveAccount, prepareIsolatedAccountEnv]) assert.throws(() => op(id, f), /slotId/);
  }
  const opts = { ...f, baseHomeDir: f.root };
  const { profileDir, env } = prepareIsolatedAccountEnv('slot-1', opts);
  assert.equal(env.USERPROFILE, profileDir);
  assert.equal(env.HOME, profileDir);
  assert.equal(f.env.USERPROFILE, f.root);
  const auth = path.join(profileDir, '.codebuddy/auth.json');
  assert.equal(read(auth).name, 'first');
  assert.equal(fs.existsSync(path.join(profileDir, '.codebuddy/cache')), false);
  assert.ok(listAccounts(f).find((s) => s.id === 'slot-1').lastUsedAt);
  fs.writeFileSync(auth, '{"name":"refreshed"}');
  prepareIsolatedAccountEnv('slot-1', opts);
  assert.equal(read(auth).name, 'refreshed');
  fs.unlinkSync(path.join(f.auth, 'settings.json'));
  assert.equal(captureAccount('slot-1', f).matchedSlotId, 'slot-2');
  f.login('third');
  captureAccount('slot-1', f);
  const { profileDir: nextProfileDir } = prepareIsolatedAccountEnv('slot-1', opts);
  assert.notEqual(nextProfileDir, profileDir, 'recapture must use a new immutable snapshot version');
  assert.equal(read(auth).name, 'refreshed', 'in-flight CLI profile must stay untouched during recapture');
  assert.equal(read(path.join(nextProfileDir, '.codebuddy/auth.json')).name, 'third');
  assert.equal(fs.existsSync(path.join(nextProfileDir, '.codebuddy/settings.json')), false);
});

test('selection respects active, LRU, calibrated balances, excludes and independent cooldowns', (t) => {
  const f = fixture(t);
  assert.equal(selectBestAccount(f), null);
  assert.equal(fs.existsSync(f.pool), false);
  capturePair(f);
  captureAccount('slot-3', f);
  assert.equal(selectBestAccount(f).id, 'slot-1');
  setActiveAccount('slot-3', f);
  const exclude = { ...f, excludeSlots: ['slot-3'] };
  assert.equal(selectBestAccount(exclude).id, 'slot-1');
  prepareIsolatedAccountEnv('slot-1', { ...f, baseHomeDir: f.root });
  assert.equal(selectBestAccount(exclude).id, 'slot-2');
  setCodeBuddyCalibration({ slotId: 'slot-1', officialRemaining: 25 }, f.ledgerPath);
  setCodeBuddyCalibration({ slotId: 'slot-2', officialRemaining: 30 }, f.ledgerPath);
  // P1-04: Healthy activeSlot ('slot-3') takes precedence over higher-balance backups; backups sort by calibrated balance.
  assert.equal(selectBestAccount(f).id, 'slot-3');
  assert.equal(selectBestAccount(exclude).id, 'slot-2');
  recordUsageEvent({
    channel: 'codebuddy', accountSlot: 'slot-2', route: 'codebuddy/test', estimatedCredits: 8,
    timestamp: new Date(Date.now() + 1000).toISOString(),
  }, f.ledgerPath);
  assert.equal(selectBestAccount(exclude).id, 'slot-1');
  const health = { routes: {} };
  const nowMs = Date.now();
  const key = 'codebuddy:slot-1';
  recordRouteFailure(health, key, { http: 402, nowMs });
  assert.equal(getRouteCooldown(health, key, nowMs).remainingSec, 900);
  assert.equal(selectBestAccount({ ...f, health, preferredSlot: 'slot-1' }).id, 'slot-3');
  assert.equal(selectBestAccount({ ...exclude, health, preferredSlot: 'slot-1' }).id, 'slot-2');
  const quota = probeCodeBuddyQuota({ ...f, health });
  assert.equal(quota.activeSlot, 'slot-3');
  assert.equal(quota.accounts.find((s) => s.coolingDown).id, 'slot-1');
  assert.equal(quota.accounts.find((s) => s.id === 'slot-2').remainingCredits, 22);
  recordRouteSuccess(health, key, nowMs);
  assert.equal(getRouteCooldown(health, key, nowMs).coolingDown, false);
  for (const seconds of [120, 240, 480, 900, 900]) {
    recordRouteFailure(health, key, { category: 429, nowMs });
    assert.equal(getRouteCooldown(health, key, nowMs).remainingSec, seconds);
  }
});

// Some Windows sandboxes allow child processes but deny libuv's named pipes.
// In that case run the same CLI with file descriptors and replay its output on close.
function launchWrapper() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const { PassThrough } = require('node:stream');
  const spawn = cp.spawn;
  cp.spawn = (cmd, args, opts) => {
    try {
      return spawn(cmd, args, opts);
    } catch (error) {
      if (error.code !== 'EPERM' || process.platform !== 'win32') throw error;
    }
    const io = ['stdin', 'stdout', 'stderr'].map((name) => fs.openSync(name + '.tmp', 'w+'));
    const child = new (require('node:events').EventEmitter)();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    if (opts.stdio[0] !== 'pipe') child.stdin.end(fs.readFileSync(opts.stdio[0]));
    setImmediate(() => {
      const input = child.stdin.read();
      if (input) fs.writeSync(io[0], input, 0, input.length, 0);
      const run = cp.spawnSync(cmd, args, { ...opts, stdio: io, timeout: 5000 });
      io.forEach((fd) => fs.closeSync(fd));
      if (run.error) throw run.error;
      child.stdout.end(fs.readFileSync('stdout.tmp'));
      child.stderr.end(fs.readFileSync('stderr.tmp'));
      child.emit('close', run.status, run.signal);
    });
    return child;
  };
  require(process.argv.splice(1, 1)[0]);
}

function installMock(f) {
  const pkg = path.join(f.root, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'mock.cjs' }));
  fs.writeFileSync(path.join(pkg, 'mock.cjs'), [
    "const fs = require('node:fs'), path = require('node:path');",
    "const home = process.env.USERPROFILE;",
    "const auth = path.join(home, '.codebuddy/auth.json');",
    "const { name } = JSON.parse(fs.readFileSync(auth));",
    "const cli = fs.realpathSync(path.join(home, '.agents/nagi-team-runtime/codebuddy'));",
    "const input = fs.readFileSync(0, 'utf8');",
    "const model = process.argv.find(arg => arg.startsWith('--model='));",
    "fs.appendFileSync('calls.jsonl', JSON.stringify({ home, cli, name, model, input }) + '\\n');",
    "if (name === 'slot-1' || process.env.FAIL_ALL) {",
    "  fs.writeFileSync(auth, '{}');",
    "  if (process.env.RATE) console.log(JSON.stringify({ type: 'error', status: 429 }));",
    "  else console.log(JSON.stringify({ type: 'result', is_error: true, result: 'HTTP 402 余额不足', usage: { credits: 0 } }));",
    "  process.exitCode = 1;",
    "} else console.log(JSON.stringify({ type: 'result', result: 'done', usage: { credits: 2 } }));",
  ].join('\n'));
  fs.writeFileSync(path.join(f.root, 'task.md'), 'same task');
  return (out, args = [], overrides = {}) => {
    const log = path.join(f.root, out + '.log');
    const fd = fs.openSync(log, 'w');
    let run;
    try {
      run = spawnSync(process.execPath, [
        '-e', `(${launchWrapper.toString()})()`,
        path.join(plugin, 'scripts/codebuddy-text.cjs'), '--task', 'task.md', '--model', 'test', '--out-dir', out, ...args,
      ], { env: { ...f.env, ...overrides }, cwd: f.root, timeout: 10000, stdio: ['ignore', fd, fd], windowsHide: true });
    } finally {
      fs.closeSync(fd);
    }
    assert.ifError(run.error);
    run.stderr = fs.readFileSync(log, 'utf8');
    assert.ok(fs.existsSync(path.join(f.root, out, 'status.json')), run.stderr);
    const calls = fs.readFileSync(path.join(f.root, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    return { run, calls, status: read(path.join(f.root, out, 'status.json')) };
  };
}

for (const rate of [false, true]) {
  test('wrapper retries the same model on a separate profile after ' + (rate ? 'streamed 429' : '402'), (t) => {
    const f = fixture(t);
    capturePair(f);
    setActiveAccount('slot-2', f);
    setCodeBuddyCalibration({ slotId: 'slot-2', officialRemaining: 10 }, f.ledgerPath);
    const runMock = installMock(f);
    const { run, calls, status } = runMock('out', ['--account-slot', 'slot-1', ...(rate ? ['--stream'] : [])], { RATE: rate ? '1' : '' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(calls.map((c) => c.name), ['slot-1', 'slot-2']);
    assert.match(calls[0].input, /same task/);
    assert.equal(calls[0].model, calls[1].model);
    assert.equal(calls[0].input, calls[1].input);
    assert.equal(calls[0].cli, calls[1].cli);
    assert.notEqual(calls[0].home, calls[1].home);
    for (const c of calls) {
      assert.match(c.home, new RegExp(`[\\\\/]cb-accounts[\\\\/]${c.name}[\\\\/]v-[^\\\\/]+[\\\\/]\\.profile$`));
    }
    assert.equal(read(path.join(f.auth, 'auth.json')).name, 'host');
    assert.equal(status.accountSlot, 'slot-2');
    assert.equal(status.attemptCount, 2);
    assert.equal(read(path.join(f.root, 'out/result.json')).result, 'done');
    const health = read(f.healthPath);
    const cd = getRouteCooldown(health, 'codebuddy:slot-1');
    assert.equal(cd.coolingDown, true);
    assert.equal(cd.reason, rate ? 'rate-limited' : 'quota-exceeded');
    assert.equal(health.routes['codebuddy/test'].consecutiveFailures, 0);
    assert.equal(getRouteCooldown(health, 'codebuddy:slot-2').coolingDown, false);
    assert.deepEqual(read(f.ledgerPath).recent.map((row) => row.accountSlot), ['slot-2', 'slot-1']);
    assert.equal(probeCodeBuddyQuota(f).remainingCredits, 8);
    const next = runMock('next', ['--ignore-cooldown', '--account-slot', 'slot-1']);
    assert.equal(next.run.status, 0, next.run.stderr);
    assert.deepEqual(next.calls.map((c) => c.name), ['slot-1', 'slot-2', 'slot-2']);
  });
}

test('empty pool uses the host, exhausted pool never falls back to the host', (t) => {
  const f = fixture(t);
  const runMock = installMock(f);
  f.login('host');
  const legacy = runMock('legacy');
  assert.equal(legacy.run.status, 0, legacy.run.stderr);
  assert.equal(legacy.calls[0].home, f.root);
  assert.equal(legacy.status.accountSlot, undefined);
  assert.equal(fs.existsSync(f.pool), false);
  capturePair(f);
  const failed = runMock('failed', ['--fallback', 'backup'], { FAIL_ALL: '1' });
  assert.notEqual(failed.run.status, 0);
  assert.deepEqual(failed.calls.map((c) => c.name), ['host', 'slot-1', 'slot-2']);
  const rejected = runMock('blocked');
  assert.notEqual(rejected.run.status, 0);
  assert.equal(rejected.status.attemptCount, 0);
  assert.equal(rejected.calls.length, 3);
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
      ...f.env, NAGI_UI_HTML: process.env.NAGI_UI_HTML || path.join(mcp, 'ui/dist/app.html'),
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

test('MCP registry protects capture and switch with panelToken and returns fresh accounts', { timeout: 12000 }, async (t) => {
  const f = fixture(t);
  f.login('private-value');
  const rpc = await connectServer(t, f);
  const tools = await rpc('tools/list', {});
  const registry = tools.tools.find((tool) => tool.name === 'nagi_registry_ops');
  const ui = await rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const token = ui.contents[0].text.match(/name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  const invoke = (op, slotId, panelToken) => rpc('tools/call', {
    name: 'nagi_registry_ops', arguments: { op, panelToken, payload: { slotId, label: '账号 ' + slotId } },
  });
  for (const op of ['capture_cb_account', 'switch_cb_account']) {
    assert.ok(registry.inputSchema.properties.op.enum.includes(op));
    await assert.rejects(invoke(op, 'slot-1'), /403/);
    await assert.rejects(invoke(op, 'slot-1', 'invalid'), /403/);
    await assert.rejects(invoke(op, '../outside', token), /slotId/);
  }
  assert.equal(fs.existsSync(f.pool), false);
  const first = await invoke('capture_cb_account', 'slot-1', token);
  assert.equal(first.structuredContent.quotas.codebuddy.activeSlot, 'slot-1');
  assert.equal(JSON.stringify(first).includes('private-value'), false);
  f.login('second');
  await invoke('capture_cb_account', 'slot-2', token);
  await assert.rejects(invoke('switch_cb_account', 'slot-2', 'invalid'), /403/);
  assert.equal(read(f.pool).activeSlot, 'slot-1');
  const switched = await invoke('switch_cb_account', 'slot-2', token);
  const quota = switched.structuredContent.quotas.codebuddy;
  assert.equal(quota.activeSlot, 'slot-2');
  assert.equal(quota.accounts.length, 2);
  assert.equal(quota.accounts.find((s) => s.active).label, '账号 slot-2');
  assert.equal(read(f.pool).activeSlot, 'slot-2');
  const calibrated = await rpc('tools/call', {
    name: 'nagi_config_manage',
    arguments: { action: 'calibrate_cb_quota', panelToken: token, payload: { officialRemaining: 42 } },
  });
  assert.equal(calibrated.structuredContent.quotas.codebuddy.remainingCredits, 42);
  assert.equal(read(f.ledgerPath).cbCalibration['slot-2'].officialRemaining, 42);
});
