import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const plugin = process.env.NAGI_TEST_PLUGIN_DIR || fileURLToPath(new URL('../../plugin/', import.meta.url));
const url = rel => pathToFileURL(path.join(plugin, rel));
const {
  captureAccount, listAccounts, prepareIsolatedAccountEnv, removeAccount, renameAccount, setActiveAccount,
} = await import(url('scripts/lib/cb-account-pool.mjs'));
const { expandCompactTaskPrompt } = await import(url('scripts/lib/ticket-engine.mjs'));
const { collectAllQuotas, probeOfmQuota } = await import(url('scripts/lib/quota-probe.mjs'));
const { renderHeaderCockpit } = await import(url('mcp/ui-src/components/header-cockpit.js'));

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v251-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const runtimeDir = path.join(homeDir, 'runtime');
  const root = path.join(runtimeDir, 'cb-accounts');
  const poolFile = path.join(root, 'pool.json');
  const auth = path.join(homeDir, '.codebuddy');
  fs.mkdirSync(path.join(auth, 'local_storage'), { recursive: true });
  return {
    homeDir, runtimeDir, root, poolFile, read: () => JSON.parse(fs.readFileSync(poolFile, 'utf8')),
    write: (name, text) => fs.writeFileSync(path.join(auth, name), text),
  };
}

test('相同核心凭据刷新原快照，保留自定义名称，只公开脱敏尾号和短指纹', t => {
  const f = fixture(t);
  f.write('local_storage/entry_a.info', '{"token":"private-token","cookie":"private-cookie","userId":"12345678"}');
  f.write('settings.json', '{}');
  const first = captureAccount('a', { ...f, label: '主账号' });
  assert.match(first.authFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.accountHint, '尾号 5678');
  f.write('settings.json', '{"theme":"dark"}');
  f.write('user-state.json', '{"token":"private-token"}');
  const second = captureAccount('b', { ...f, label: '账号2' });
  assert.equal(second.deduplicated, true);
  assert.equal(second.updatedExisting, true);
  assert.equal(second.matchedSlotId, 'a');
  assert.equal(second.id, 'a');
  assert.equal(second.filesCount, 3);
  assert.notEqual(second.snapshotDir, first.snapshotDir);
  assert.equal(f.read().slots.a.snapshotDir, second.snapshotDir);
  assert.ok(fs.existsSync(path.join(f.root, 'a', first.snapshotDir)));
  assert.ok(!fs.existsSync(path.join(f.root, 'b')));
  const accounts = listAccounts(f);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].label, '主账号');
  assert.equal(accounts[0].authFingerprintShort, first.authFingerprint.slice(0, 8));
  assert.ok(!JSON.stringify(accounts).includes(first.authFingerprint));
  assert.doesNotMatch(JSON.stringify([accounts, f.read()]), /private-token|private-cookie|12345678/);
  f.write('local_storage/entry_a.info', 'opaque-secret');
  f.write('user-state.json', '{"user":{"uid":87654321}}');
  assert.equal(captureAccount('b', f).accountHint, '尾号 4321');
  assert.equal(listAccounts(f).length, 2);
});

test('删除非激活、激活和最后一个槽位，同步清理所有快照', t => {
  const f = fixture(t);
  for (const id of ['a', 'b', 'c', 'd']) {
    f.write('auth.json', JSON.stringify({ token: id }));
    captureAccount(id, f);
  }
  setActiveAccount('c', f);
  for (const [id, activeSlot, remainingCount] of [['b', 'c', 3], ['c', 'a', 2], ['a', 'd', 1], ['d', null, 0]]) {
    assert.deepEqual(removeAccount(id, f), { removedSlotId: id, activeSlot, remainingCount });
    assert.equal(f.read().activeSlot, activeSlot);
    assert.equal(listAccounts(f).length, remainingCount);
    assert.ok(!fs.existsSync(path.join(f.root, id)));
  }
  assert.deepEqual(fs.readdirSync(f.root), ['pool.json']);
  assert.throws(() => removeAccount('d', f), /未托管/);
  assert.throws(() => removeAccount('../d', f), /slotId/);
});

test('拒绝通过槽位符号链接访问和删除外部目录', t => {
  const f = fixture(t);
  f.write('auth.json', '{}');
  captureAccount('a', f);
  const slot = path.join(f.root, 'a');
  const outside = path.join(f.homeDir, 'outside');
  fs.renameSync(slot, outside);
  fs.symlinkSync(outside, slot, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareIsolatedAccountEnv('a', f), /真实目录/);
  assert.throws(() => removeAccount('a', f), /真实目录/);
  assert.ok(fs.existsSync(path.join(outside, f.read().slots.a.snapshotDir, 'auth.json')));
});

test('删除提交失败时恢复原槽位和完整快照', t => {
  const f = fixture(t);
  f.write('auth.json', '{}');
  const slot = captureAccount('a', f);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === f.poolFile) throw new Error('模拟写入失败');
    return rename(src, dst);
  });
  assert.throws(() => removeAccount('a', f), /模拟写入失败/);
  assert.equal(f.read().activeSlot, 'a');
  assert.ok(fs.existsSync(path.join(f.root, 'a', slot.snapshotDir, 'auth.json')));
});

test('重命名去控制字符、按 Unicode 字符裁剪并拒绝空名称及非法槽位', t => {
  const f = fixture(t);
  f.write('auth.json', '{}');
  captureAccount('a', f);
  assert.throws(() => renameAccount('a', '\0\t \x7f', f), /不能为空/);
  assert.throws(() => renameAccount('a', 1, f), /字符串/);
  assert.throws(() => renameAccount('../a', '新名称', f), /slotId/);
  assert.throws(() => renameAccount('b', '新名称', f), /未托管/);
  renameAccount('a', '  主\n账\u0080号  ', f);
  assert.equal(listAccounts(f)[0].label, '主账号');
  renameAccount('a', '🌙'.repeat(25), f);
  assert.equal(f.read().slots.a.label, '🌙'.repeat(24));
});

test('拒绝空凭据和非法快照路径，仍支持无版本目录的旧账号池', t => {
  const f = fixture(t);
  f.write('auth.json', '');
  f.write('local_storage/entry_a.info', '');
  f.write('settings.json', '{}');
  assert.throws(() => captureAccount('a', f), /认证凭据/);
  f.write('auth.json', '{}');
  const slot = captureAccount('a', f);
  assert.equal(slot.filesCount, 2);
  const pool = f.read();
  for (const bad of ['../other', '..\\other', 'v-1-12345678/..', 'v-1-1234567G', '', null, [slot.snapshotDir]]) {
    pool.slots.a.snapshotDir = bad;
    fs.writeFileSync(f.poolFile, JSON.stringify(pool));
    assert.throws(() => listAccounts(f), /snapshotDir/);
    assert.throws(() => prepareIsolatedAccountEnv('a', f), /snapshotDir/);
  }
  delete pool.slots.a.snapshotDir;
  delete pool.slots.a.authFingerprint;
  fs.writeFileSync(f.poolFile, JSON.stringify(pool));
  fs.writeFileSync(path.join(f.root, 'a/auth.json'), '{}');
  assert.equal(prepareIsolatedAccountEnv('a', { ...f, baseHomeDir: f.homeDir }).snapshotDir, null);
  const refreshed = captureAccount('b', f);
  assert.equal(refreshed.matchedSlotId, 'a');
  assert.equal(refreshed.deduplicated, true);
  assert.equal(f.read().slots.a.authFingerprint, slot.authFingerprint);
  assert.equal(listAccounts(f).length, 1);
});

test('DSH 分级标签、降级提示和两种面板密度与可用通道一致', async t => {
  const { homeDir } = fixture(t);
  const dir = path.join(homeDir, '.dsh/openai-gateway');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'api-key'), 'mock');
  let online = true;
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: online, json: async () => ({ data: [{ id: 'mock' }] }) }));
  const pending = await probeOfmQuota({ homeDir });
  assert.equal(pending.statusLabel, '待探测 · Kilo 直连可用');
  assert.equal(fetch.mock.callCount(), 0);
  const full = await probeOfmQuota({ homeDir, activeProbe: true });
  assert.equal(full.statusLabel, '网关在线（全通道）');
  online = false;
  const fallback = await probeOfmQuota({ homeDir, activeProbe: true });
  assert.equal(fallback.gatewayPort, 8326);
  assert.equal(fallback.statusLabel, '网关离线 · Kilo 直连可用');
  assert.match(fallback.statusHint, /8326 DSH\/OpenCode 网关不可用，EAC\/MiniMax 暂不可用；11 条 Kilo 免费路线仍可直连使用/);
  const offline = await probeOfmQuota({ homeDir, activeProbe: true, directKiloAvailable: false });
  assert.equal(offline.statusLabel, '网关离线');
  for (const compact of [true, false]) {
    const render = ofm => renderHeaderCockpit({ quotas: { ofm } }, { compact });
    assert.match(render(full), /pill ok".*网关在线/);
    assert.match(render(pending), /待探测 · Kilo 直连可用/);
    assert.match(render(fallback), /pill warn".*Kilo直连可用/);
    assert.match(render(fallback), /8326 网关离线 · 11 条 Kilo 可用/);
    assert.ok(render(fallback).includes(`title="${fallback.statusHint}"`));
    assert.match(render(offline), /pill danger".*网关离线/);
    assert.match(render(offline), />0\/26</);
  }
});

test('构建产物包含账号管理、去重反馈和 Kilo 降级提示', () => {
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || url('mcp/ui/dist/app.html'), 'utf8');
  for (const part of ['remove_cb_account', 'rename_cb_account', 'data-remove-cb-account', '确认删除',
    'lastCbAccountOp', '已刷新快照', 'Kilo直连可用', '条 Kilo 可用']) assert.ok(html.includes(part), part);
});

test('MCP 保持 10 个工具，面板鉴权后按实际槽位展示新增、去重、改名和删除', { timeout: 12000 }, async t => {
  const f = fixture(t);
  f.write('auth.json', '{"token":"private-value"}');
  f.write('user-state.json', '{"userId":"12345678"}');
  const worker = new Worker(url('mcp/server.mjs'), {
    stdin: true, stdout: true,
    env: {
      ...process.env, USERPROFILE: f.homeDir, HOME: f.homeDir, NAGI_RUNTIME_DIR: f.runtimeDir,
      NAGI_USAGE_LEDGER_PATH: path.join(f.runtimeDir, 'usage-ledger.json'),
      NAGI_TEAM_CONFIG_PATH: path.join(f.homeDir, 'config.json'), NAGI_TEAM_MD_PATH: path.join(f.homeDir, 'team.md'),
      NAGI_AGENTS_MD_PATH: path.join(f.homeDir, 'AGENTS.md'), NAGI_PROFILES_PATH: path.join(f.homeDir, 'profiles.json'),
      NAGI_CODEX_SESSIONS_DIR: path.join(f.homeDir, 'sessions'), NAGI_UI_HTML: process.env.NAGI_UI_HTML || path.join(plugin, 'mcp/ui/dist/app.html'),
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
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'v251', version: '1' } });
  worker.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { tools } = await rpc('tools/list', {});
  assert.equal(tools.length, 10);
  const ops = tools.find(tool => tool.name === 'nagi_registry_ops').inputSchema.properties.op.enum;
  const ui = await rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const token = ui.contents[0].text.match(/name="nagi-panel-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  const invoke = (op, payload, panelToken = token) => rpc('tools/call', {
    name: 'nagi_registry_ops', arguments: { op, payload, panelToken },
  });
  for (const op of ['remove_cb_account', 'rename_cb_account']) {
    assert.ok(ops.includes(op));
    await assert.rejects(invoke(op, { slotId: 'a' }, 'invalid'), /403/);
  }
  const first = await invoke('capture_cb_account', { slotId: 'a', label: '账号1' });
  assert.match(renderHeaderCockpit(first.structuredContent), /✓ 已捕获为 账号1（共 1 个）/);
  const renamed = await invoke('rename_cb_account', { slotId: 'a', label: '<主账号>' });
  assert.equal(renamed.structuredContent.quotas.codebuddy.accounts[0].label, '<主账号>');
  const result = await invoke('capture_cb_account', { slotId: 'b', label: '账号2' });
  const op = result.structuredContent.lastCbAccountOp;
  assert.deepEqual(JSON.parse(result.content[0].text).lastCbAccountOp, op);
  assert.equal(op.slotId, 'a');
  assert.equal(op.accountHint, '尾号 5678');
  assert.equal(op.deduplicated, true);
  assert.ok(!JSON.stringify(result).includes(f.read().slots.a.authFingerprint));
  assert.doesNotMatch(JSON.stringify(result), /private-value|12345678/);
  const html = renderHeaderCockpit(result.structuredContent);
  assert.match(html, /当前登录态与「&lt;主账号&gt;」相同，已刷新快照。如需新增第 2 个号/);
  assert.match(html, /data-remove-cb-account="a"/);
  assert.match(html, /尾号 5678/);
  const removed = await invoke('remove_cb_account', { slotId: 'a' });
  assert.deepEqual(removed.structuredContent.quotas.codebuddy.accounts, []);
});

test('稳定身份优先于凭据指纹，刷新和显式覆盖均检查全池，兼容旧快照', t => {
  const f = fixture(t);
  f.write('auth.json', '{"token":"token-1"}');
  f.write('user-state.json', '{"user":{"userId":"account-12345"}}');
  const a = captureAccount('a', f);
  assert.match(a.identityHash, /^[a-f0-9]{64}$/);
  f.write('user-state.json', '{"user":{"userId":"account-54321"}}');
  const b = captureAccount('b', f);
  assert.equal(b.authFingerprint, a.authFingerprint);
  assert.notEqual(b.identityHash, a.identityHash);
  const legacy = f.read();
  delete legacy.slots.a.identityHash;
  fs.writeFileSync(f.poolFile, JSON.stringify(legacy));
  f.write('auth.json', '{"token":"token-2","user_id":"account-12345"}');
  fs.unlinkSync(path.join(f.homeDir, '.codebuddy/user-state.json'));
  const refreshed = captureAccount('b', f);
  assert.equal(refreshed.matchedSlotId, 'a');
  assert.notEqual(refreshed.authFingerprint, a.authFingerprint);
  assert.equal(refreshed.identityHash, a.identityHash);
  assert.equal(f.read().slots.b.snapshotDir, b.snapshotDir);
  assert.equal(listAccounts(f).length, 2);
  assert.ok(!JSON.stringify(listAccounts(f)).includes(a.identityHash));
  assert.doesNotMatch(JSON.stringify(f.read()), /account-12345|account-54321/);
});

test('删除槽位清除签到、冷却和校准，保留其他账号与历史调用，独立 runtimeDir 生效', async t => {
  const f = fixture(t);
  for (const id of ['a', 'b']) {
    f.write('auth.json', JSON.stringify({ token: id }));
    captureAccount(id, f);
  }
  const recent = [{ channel: 'codebuddy', slotId: 'a', inputTokens: 12 }];
  const files = {
    'cb-checkin-state.json': { slots: { a: { ok: true }, b: { ok: true } } },
    'health-state.json': { routes: { 'codebuddy:a': {}, 'codebuddy:b': {}, 'codebuddy/test': {} } },
    'usage-ledger.json': { channels: {}, recent, cbCalibration: { a: {}, b: {} } },
  };
  const file = name => path.join(f.runtimeDir, name);
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  for (const [name, value] of Object.entries(files)) fs.writeFileSync(file(name), JSON.stringify(value));
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (src, dst) => {
    if (dst === f.poolFile) throw new Error('模拟失败');
    return rename(src, dst);
  });
  assert.throws(() => removeAccount('a', f), /模拟失败/);
  mock.mock.restore();
  for (const [name, value] of Object.entries(files)) assert.deepEqual(read(name), value);
  removeAccount('a', f);
  assert.deepEqual(read('cb-checkin-state.json').slots, { b: { ok: true } });
  assert.deepEqual(read('health-state.json').routes, { 'codebuddy:b': {}, 'codebuddy/test': {} });
  assert.deepEqual(read('usage-ledger.json'), { channels: {}, recent, cbCalibration: { b: {} } });
  const quotas = await collectAllQuotas({ runtimeDir: f.runtimeDir, config: {} });
  assert.deepEqual(quotas.codebuddy.accounts.map(a => a.id), ['b']);
});

test('两种引用入口均拒绝凭据目录和指向它们的目录链接', t => {
  const f = fixture(t);
  const cwd = f.homeDir;
  const specs = [];
  for (const dir of ['.codebuddy', '.agents/nagi-team-runtime/cb-accounts', '.agents/nagi-team-runtime/secrets', 'runtime/secrets']) {
    const target = path.join(cwd, dir);
    const link = 'alias-' + specs.length;
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'entry_a.info'), 'PRIVATE_CREDENTIAL');
    fs.symlinkSync(target, path.join(cwd, link), process.platform === 'win32' ? 'junction' : 'dir');
    specs.push(dir + '/entry_a.info', link + '/entry_a.info');
  }
  fs.writeFileSync(path.join(cwd, 'public.txt'), 'PUBLIC');
  fs.symlinkSync(cwd, path.join(cwd, '.codebuddy', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  specs.push('.codebuddy/alias/public.txt');
  for (const allowSensitiveRefs of [false, true]) {
    const expanded = expandCompactTaskPrompt({ cwd, runtimeDir: f.runtimeDir, allowSensitiveRefs,
      prompt: specs.map(s => '@file:' + s).join(' '), refs: [...specs, 'public.txt'] });
    assert.doesNotMatch(expanded.text, /PRIVATE_CREDENTIAL/);
    assert.equal(expanded.resolvedRefs.length, 1);
    assert.equal(expanded.resolvedRefs[0].text, 'PUBLIC');
  }
});

test('主动探测缺 Key 或空列表不能全通道在线，按真实渠道扣除冷却', async t => {
  const { homeDir } = fixture(t);
  const dir = path.join(homeDir, '.dsh/openai-gateway');
  fs.mkdirSync(dir, { recursive: true });
  const cooldown = { cooldownUntil: new Date(Date.now() + 60000).toISOString() };
  const health = { routes: {
    'our-free-model/openrouter/free': cooldown, 'our-free-model/reflection/beam-contributor': cooldown,
    'our-free-model/poolside/laguna-xs-2.1': cooldown, 'our-free-model/fake:free': cooldown,
  } };
  const probe = () => probeOfmQuota({ homeDir, health, activeProbe: true });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }));
  const missing = await probe();
  assert.equal(missing.gatewayOnline, false);
  assert.equal(missing.gatewayConfigured, false);
  assert.equal(missing.readyCount, 9);
  assert.equal(missing.availableKiloCount, 9);
  assert.equal(fetch.mock.callCount(), 0);
  fs.writeFileSync(path.join(dir, 'api-key'), 'mock');
  const empty = await probe();
  assert.equal(empty.gatewayOnline, false);
  assert.equal(empty.gatewayConfigured, true);
  assert.equal(empty.activeCooldownCount, 3);
  assert.equal(empty.status, 'direct-kilo-fallback');
  for (const compact of [true, false]) {
    const html = renderHeaderCockpit({ quotas: { ofm: empty } }, { compact });
    assert.match(html, /9 条 Kilo 可用/);
    assert.match(html, />9\/26</);
  }
  fetch.mock.mockImplementation(async () => Response.json({ data: [{ id: 'mock' }] }));
  assert.equal((await probe()).readyCount, 23);
});
