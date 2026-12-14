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
const lib = name => import(url('scripts/lib/' + name + '.mjs'));
const { FREE_API_PROVIDER_PRESETS, resolveFreeApiKey, probeFreeApiProviders, dispatchOpenAiCompat } = await lib('openai-compat-dispatch');
const { createDefaultConfig, saveConfig, loadConfig, validateAndNormalizeImportedConfig, isModelActive, computeEfficiencyStats } = await lib('config-store');
const { computeRunSavings } = await lib('ticket-engine');
const { collectAllQuotas } = await lib('quota-probe');
const { runUnifiedDispatch } = await import(url('scripts/nagi-dispatch.mjs'));
const { getCheckinStatus, markSlotCheckedIn, runCheckinAll } = await lib('cb-checkin');
const { renderHeaderCockpit } = await import(url('mcp/ui-src/components/header-cockpit.js'));
const secret = 'test-private-credential-1234';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function mockKeys(t) {
  for (const { apiKeyEnv } of FREE_API_PROVIDER_PRESETS) {
    const previous = process.env[apiKeyEnv];
    process.env[apiKeyEnv] = secret;
    t.after(() => {
      if (previous === undefined) delete process.env[apiKeyEnv];
      else process.env[apiKeyEnv] = previous;
    });
  }
}

function fixture(t) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-v251-direct-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 3 }));
  const file = name => path.join(runtimeDir, name);
  return {
    file, runtimeDir, cwd: runtimeDir, configPath: file('config.json'), ledgerPath: file('usage-ledger.json'),
    healthPath: file('health-state.json'), teamMdPath: file('team.md'), delayRangeMs: [0, 0],
  };
}

test('5 个直连预设默认关闭，探测只返回脱敏结果，配置与快照丢弃明文密钥', async t => {
  const f = fixture(t);
  const cfg = createDefaultConfig();
  assert.deepEqual(FREE_API_PROVIDER_PRESETS.map(p => p.id), ['modelscope', 'zhipu', 'groq', 'openrouter', 'gemini']);
  assert.equal(cfg.channels['free-api'].enabled, true);
  assert.ok(cfg.freeApiProviders.every(p => !p.enabled));
  assert.ok(!cfg.models.some(m => m.channel === 'free-api'));
  const p = cfg.freeApiProviders[0];
  p.apiKeyFile = f.file('external.key');
  fs.writeFileSync(p.apiKeyFile, 'local-file-secret-5678\n');
  const env = { MODELSCOPE_API_KEY: secret };
  p.apiKeyEnv = 'OTHER_SECRET';
  assert.equal(resolveFreeApiKey(p, { OTHER_SECRET: secret }).configured, false);
  assert.match(resolveFreeApiKey(p, env).masked, /1234$/);
  const statuses = probeFreeApiProviders(cfg, env);
  assert.equal(statuses.filter(s => s.configured).length, 1);
  assert.ok(!JSON.stringify(statuses).includes(secret));
  p.apiKey = secret;
  p.enabled = true;
  const imported = validateAndNormalizeImportedConfig({ config: cfg, customProfiles: [{ id: 'a', name: 'A', config: cfg }] });
  assert.ok(!JSON.stringify(imported).includes(secret));
  saveConfig(cfg, f);
  assert.ok(!fs.readFileSync(f.configPath, 'utf8').includes(secret));
  const loaded = loadConfig(f.configPath);
  const { freeApi } = await collectAllQuotas({ ...f, env });
  assert.equal(freeApi.configuredCount, 1);
  assert.equal(freeApi.enabledCount, 1);
  assert.ok(!JSON.stringify(freeApi).includes(secret));
  const id = 'free-api/modelscope/Qwen/Qwen2.5-Coder-32B-Instruct';
  for (const clean of [loaded, imported.config, imported.customProfiles[0].config]) {
    assert.doesNotMatch(JSON.stringify(clean), /"apiKey(File)?"|OTHER_SECRET|external\.key/);
    assert.deepEqual(clean.freeApiProviders.map(p => p.apiKeyEnv),
      ['MODELSCOPE_API_KEY', 'ZHIPU_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'GEMINI_API_KEY']);
  }
  assert.ok(isModelActive(loaded, id, { budgetMode: 'free-only', ofmGatewayOnline: false }).model.free);
  assert.equal(computeRunSavings({ route: id }).billingType, 'free');
  loaded.freeApiProviders[0].enabled = false;
  assert.equal(isModelActive(saveConfig(loaded, f), id).active, false);
});

const completion = () => Response.json({
  choices: [{ message: { content: '完成' } }],
  usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
});

test('兼容 API 使用 HTTPS、Bearer、可超时信号和标准消息，错误分类不泄露上游原文', async t => {
  const f = fixture(t);
  const provider = { ...FREE_API_PROVIDER_PRESETS[1], apiKeyEnv: 'NAGI_TEST_KEY_251', apiKeyFile: f.file('key') };
  mockKeys(t);
  fs.writeFileSync(provider.apiKeyFile, 'wrong-key');
  const send = fetchImpl => dispatchOpenAiCompat({ provider: { ...provider, baseUrl: 'https://other.invalid' }, prompt: '任务', systemPrompt: '规则', fetchImpl });
  let request;
  const result = await send(async (address, options) => { request = { address, ...options }; return completion(); });
  assert.equal(request.address, provider.baseUrl + '/chat/completions');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.Authorization, 'Bearer ' + secret);
  assert.ok(request.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(request.body), { model: 'glm-4-flash', messages: [
    { role: 'system', content: '规则' }, { role: 'user', content: '任务' },
  ] });
  assert.equal(result.content, '完成');
  assert.deepEqual(result.usage, { inputTokens: 15, outputTokens: 4, totalTokens: 19 });
  for (const [status, expected] of [[429, 'rate_limit'], [401, 'auth'], [402, 'quota'], [503, 'upstream_error']]) {
    const failed = await send(async () => new Response(secret, { status }));
    assert.equal(failed.errorCategory, expected);
    assert.ok(!JSON.stringify(failed).includes(secret));
  }
  const timeout = await send(async () => { throw new DOMException(secret, 'TimeoutError'); });
  assert.equal(timeout.errorCategory, 'timeout');
  assert.ok(!JSON.stringify(timeout).includes(secret));
});

test('统一派单直连 429 冷却并接力，免费分账且禁止写模式', async t => {
  const f = fixture(t);
  const cfg = createDefaultConfig();
  mockKeys(t);
  for (const p of cfg.freeApiProviders.slice(0, 2)) p.enabled = true;
  const routes = saveConfig(cfg, f).models.filter(m => m.channel === 'free-api').map(m => m.id);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async address => {
    requests.push(address);
    return requests.length === 1 ? new Response(secret, { status: 429 }) : completion();
  });
  const options = { ...f, routes, force: true, taskType: 'light-text', prompt: '文本提取' };
  assert.equal((await runUnifiedDispatch({ ...options, mode: 'rw' })).ok, false);
  assert.equal(requests.length, 0);
  const run = await runUnifiedDispatch(options);
  assert.equal(run.content, '完成');
  assert.equal(run.attempts[0].errorCategory, 'rate_limit');
  assert.equal(run.savings.isFree, true);
  assert.equal(run.savings.subagentCredits, 0);
  assert.deepEqual(requests, cfg.freeApiProviders.slice(0, 2).map(p => p.baseUrl + '/chat/completions'));
  assert.ok(read(f.healthPath).routes[routes[0]].cooldownUntil);
  const ledger = read(f.ledgerPath);
  assert.equal(ledger.channels['free-api'].calls, 2);
  assert.equal(ledger.channels['free-api'].inputTokens, 15);
  assert.equal(ledger.channels['free-api'].outputTokens, 4);
  assert.equal(ledger.channels.codebuddy, undefined);
  assert.ok(!JSON.stringify([ledger, run, read(f.healthPath)]).includes(secret));
});

test('无账号池默认主账号，未配置或非 HTTPS 不请求，人工标记按本地日期隔离', async t => {
  const f = fixture(t);
  let calls = 0;
  const run = () => runCheckinAll({ ...f, fetchImpl: () => { calls++; } });
  assert.equal(getCheckinStatus(f).slots[0].slotId, 'default');
  const status = await run();
  assert.equal(status.needsManual, true);
  assert.match(status.consoleUrl, /^https:/);
  fs.writeFileSync(f.file('cb-checkin-endpoints.json'), '{"checkinUrl":"http://example.invalid/sign"}');
  assert.equal((await run()).signedCount, 0);
  assert.equal(calls, 0);
  assert.throws(() => markSlotCheckedIn('missing', f), /槽位/);
  assert.ok(markSlotCheckedIn('default', { ...f, pointsGained: 5 }).allSigned);
  assert.equal((await run()).slots[0].pointsGained, 5);
  assert.equal(getCheckinStatus({ ...f, date: '2001-01-01' }).signedCount, 0);
});

function pair(t) {
  const f = fixture(t);
  fs.mkdirSync(f.file('cb-accounts'));
  fs.writeFileSync(f.file('cb-accounts/pool.json'), JSON.stringify({
    activeSlot: 'a', slots: { a: { id: 'a', label: '账号一' }, b: { id: 'b', label: '账号二' } },
  }));
  fs.writeFileSync(f.file('cb-checkin-endpoints.json'), JSON.stringify({
    checkinUrl: 'https://example.invalid/sign', claimUrl: 'https://example.invalid/claim',
  }));
  return f;
}

test('双槽位逐一签到、领奖，重复请求跳过已签槽位', async t => {
  const f = pair(t);
  const calls = [];
  const fetchImpl = async (url, options) => {
    const { slotId } = JSON.parse(options.body);
    calls.push(slotId + new URL(url).pathname);
    return Response.json({ success: true, data: url.endsWith('claim') ? { pointsGained: 3 } : { alreadySigned: slotId === 'b' } });
  };
  const state = await runCheckinAll({ ...f, fetchImpl });
  assert.equal(state.signedCount, 2);
  assert.ok(state.slots[1].alreadySigned);
  assert.equal(state.slots[0].pointsGained, 3);
  assert.ok(state.slots.every(s => s.checkedAt && s.mode === 'api'));
  await runCheckinAll({ ...f, fetchImpl });
  assert.deepEqual(calls, ['a/sign', 'a/claim', 'b/sign', 'b/claim']);
});

test('验证信号停止后续请求，不自动重试或记录原始响应', async t => {
  for (const status of [200, 401, 403]) {
    const f = pair(t);
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return Response.json({ message: 'captcha verify ' + secret }, { status });
    };
    const state = await runCheckinAll({ ...f, fetchImpl });
    assert.ok(state.slots.every(s => !s.ok && s.needsManual));
    assert.ok(!JSON.stringify(state).includes(secret));
    await runCheckinAll({ ...f, fetchImpl });
    assert.equal(calls, 1);
  }
});

test('已手动签到的账号不会重发，领奖遇到 HTML 验证页面转人工', async t => {
  const f = pair(t);
  markSlotCheckedIn('a', { ...f, pointsGained: 8 });
  const calls = [];
  const state = await runCheckinAll({ ...f, fetchImpl: async (url, options) => {
    calls.push([JSON.parse(options.body).slotId, new URL(url).pathname]);
    return url.endsWith('claim') ? new Response('<title>安全验证</title>') : Response.json({ ok: true, captcha: false });
  } });
  assert.deepEqual(calls, [['b', '/sign'], ['b', '/claim']]);
  assert.equal(state.signedCount, 1);
  assert.equal(state.slots[0].pointsGained, 8);
  assert.equal(state.slots[1].needsManual, true);
  assert.match(state.slots[1].message, /人工验证/);
});

test('MCP 保持 10 个工具，面板补丁与签到校准实际生效，产物包含控件', { timeout: 12000 }, async t => {
  const f = fixture(t);
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || url('mcp/ui/dist/app.html'), 'utf8');
  for (const text of ['今日未签 · 去签到', '✓ 今日已签', '标记已签并校准积分', '第三方免费 API 渠道（直连）',
    '已配置', 'expectedDate', 'data-expected-date', 'data-free-api-provider', 'cb_checkin_all', 'cb_checkin_mark', 'set-free-api-enabled']) assert.ok(html.includes(text), text);
  const worker = new Worker(url('mcp/server.mjs'), {
    stdin: true, stdout: true, env: {
      ...process.env, USERPROFILE: f.runtimeDir, HOME: f.runtimeDir, NAGI_RUNTIME_DIR: f.runtimeDir,
      NAGI_TEAM_CONFIG_PATH: f.configPath, NAGI_USAGE_LEDGER_PATH: f.ledgerPath, NAGI_TEAM_MD_PATH: f.teamMdPath,
      NAGI_AGENTS_MD_PATH: f.file('AGENTS.md'), NAGI_PROFILES_PATH: f.file('profiles.json'), NAGI_UI_HTML: process.env.NAGI_UI_HTML || fileURLToPath(url('mcp/ui/dist/app.html')),
      NAGI_CODEX_SESSIONS_DIR: f.file('sessions'), GROQ_API_KEY: secret,
    },
  });
  t.after(async () => { await worker.terminate(); });
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'v251', version: '1' } });
  worker.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { tools } = await rpc('tools/list', {});
  assert.equal(tools.length, 10);
  const ops = tools.find(tool => tool.name === 'nagi_registry_ops').inputSchema.properties.op.enum;
  for (const op of ['cb_checkin_all', 'cb_checkin_status', 'cb_checkin_mark']) assert.ok(ops.includes(op));
  const ui = await rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const panelToken = ui.contents[0].text.match(/name="nagi-panel-token" content="([a-f0-9]+)"/)[1];
  const invoke = async (op, payload = {}) => (await rpc('tools/call', {
    name: 'nagi_registry_ops', arguments: { op, payload, panelToken },
  })).structuredContent;
  const patched = await rpc('tools/call', { name: 'nagi_config_manage', arguments: {
    action: 'patch_config', panelToken, payload: { op: 'set-free-api-enabled', providerId: 'groq', enabled: true, apiKeyEnv: 'OTHER', apiKeyFile: 'external', apiKey: secret },
  } });
  assert.equal(patched.structuredContent.quotas.freeApi.enabledCount, 1);
  assert.ok(patched.structuredContent.quotas.freeApi.providers.find(p => p.id === 'groq').configured);
  assert.ok(!JSON.stringify(patched).includes(secret));
  const exported = await rpc('tools/call', { name: 'nagi_config_manage', arguments: { action: 'export_config', panelToken } });
  assert.doesNotMatch(exported.structuredContent.exportedJson, /"apiKey(File)?"|OTHER/);
  assert.equal(JSON.parse(exported.structuredContent.exportedJson).config.freeApiProviders[2].apiKeyEnv, 'GROQ_API_KEY');
  assert.ok(renderHeaderCockpit(await invoke('cb_checkin_status')).includes('今日未签'));
  assert.ok((await invoke('cb_checkin_all')).quotas.codebuddy.checkin.needsManual);
  await assert.rejects(invoke('cb_checkin_mark', { slotId: 'default', officialRemaining: -1 }), /officialRemaining/);
  assert.equal(getCheckinStatus(f).signedCount, 0);
  await assert.rejects(invoke('cb_checkin_mark', { slotId: 'default', expectedDate: '2001-01-01' }), /日期/);
  assert.equal(getCheckinStatus(f).signedCount, 0);
  const done = await invoke('cb_checkin_mark', { slotId: 'default', pointsGained: 2, officialRemaining: 0,
    expectedDate: getCheckinStatus(f).date });
  assert.equal(done.checkinOk, true);
  assert.equal(done.calibrationOk, true);
  assert.equal(done.calibrationError, null);
  assert.ok(renderHeaderCockpit(done).includes('✓ 今日已签'));
  assert.equal(read(f.ledgerPath).cbCalibration.default.officialRemaining, 0);
  assert.equal(done.quotas.codebuddy.checkin.slots[0].pointsGained, 2);
  fs.writeFileSync(f.ledgerPath, '{');
  const partial = await invoke('cb_checkin_mark', { slotId: 'default', officialRemaining: 5 });
  assert.equal(partial.checkinOk, true);
  assert.equal(partial.calibrationOk, false);
  assert.match(partial.calibrationError, /校准失败/);
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), '{');
  assert.ok(getCheckinStatus(f).allSigned);
});

test('自定义直连按预设与 :free 判费，伪造免费标记不能绕过预算或账本', async t => {
  const f = fixture(t);
  const cfg = createDefaultConfig();
  for (const p of cfg.freeApiProviders) p.enabled = true;
  cfg.freeApiProviders[0].modelId = 'glm-4-flash'; // 另一服务商的预设
  cfg.freeApiProviders[2].modelId = 'custom/a:free';
  const saved = saveConfig(cfg, f);
  const [paid, ...free] = saved.models.filter(m => m.channel === 'free-api');
  assert.equal(paid.free, false);
  assert.equal(paid.multiplier, null);
  assert.equal(paid.costTag, '第三方API·费用自理');
  assert.ok(free.every(m => m.free && m.multiplier === 0 && m.costTag === '免费·直连'));
  assert.equal(computeRunSavings({ route: paid.id, free: true }).isFree, false);
  paid.free = true;
  assert.equal(isModelActive(saved, paid.id, { budgetMode: 'free-only' }).active, false);
  assert.ok(isModelActive(saved, free[1].id, { budgetMode: 'free-only' }).active);
  const opts = { ...f, routes: [paid.id], prompt: '费用', force: true, runnerOverride: async () => ({ ok: true, content: 'ok' }) };
  assert.equal((await runUnifiedDispatch({ ...opts, taskType: 'light-text' })).verdict, 'NO_ROUTE');
  const run = await runUnifiedDispatch({ ...opts, taskType: 'complex-code' });
  assert.equal(run.ok, true);
  assert.equal(run.savings.isFree, false);
  const ledger = read(f.ledgerPath);
  assert.equal(ledger.recent[0].billingType, 'account');
  assert.equal(computeEfficiencyStats(loadConfig(f.configPath), ledger).weeklyFreeCalls, 0);
});

function directPair(t) {
  const f = fixture(t);
  mockKeys(t);
  const cfg = createDefaultConfig();
  for (const p of cfg.freeApiProviders.slice(0, 2)) p.enabled = true;
  const routes = saveConfig(cfg, f).models.filter(m => m.channel === 'free-api').map(m => m.id);
  return { ...f, routes, prompt: '文本提取', force: true, taskType: 'light-text' };
}

test('全部直连冷却时不强选最早恢复的渠道', async t => {
  const f = directPair(t);
  const routes = Object.fromEntries(f.routes.map((id, i) => [id, { cooldownUntil: new Date(Date.now() + 60000 + i).toISOString() }]));
  fs.writeFileSync(f.healthPath, JSON.stringify({ routes }));
  const fetch = t.mock.method(globalThis, 'fetch', completion);
  assert.equal((await runUnifiedDispatch(f)).verdict, 'NO_ROUTE');
  assert.equal(fetch.mock.callCount(), 0);
});

test('直连取消覆盖迟到的成功响应，不写成功记录、不接力', async t => {
  const f = directPair(t);
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    controller.abort();
    assert.ok(signal.aborted);
    return completion();
  });
  const run = await runUnifiedDispatch({ ...f, signal: controller.signal });
  assert.equal(run.verdict, 'CANCELLED');
  assert.equal(run.exitCode, 130);
  assert.equal(run.attempts[0].ok, false);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fs.existsSync(f.ledgerPath), false);
  assert.equal(fs.existsSync(f.healthPath), false);
});

test('父任务取消文件中断正在进行的 HTTP 请求', { timeout: 3000 }, async t => {
  const f = directPair(t);
  const parentCancelPath = f.file('parent.cancel');
  const fetch = t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    fs.writeFileSync(parentCancelPath, '');
  }));
  assert.equal((await runUnifiedDispatch({ ...f, parentCancelPath })).verdict, 'CANCELLED');
  assert.equal(fetch.mock.callCount(), 1);
});

function signFixture(t) {
  const f = fixture(t);
  fs.writeFileSync(f.file('cb-checkin-endpoints.json'), JSON.stringify({
    checkinUrl: 'https://example.invalid/sign', claimUrl: 'https://example.invalid/claim',
  }));
  return f;
}

test('签到及领奖逐层拒绝错误字段与未知结构', async t => {
  for (const body of [{}, [], { result: 'ok' }, { ok: true, data: null },
    ...[{ code: 500 }, { errno: 7 }, { errcode: '3' }, { ok: false }, { success: false }, { error: 'failed' }]
      .flatMap(error => [{ code: 0, data: error }, { data: { success: true }, ...error }])]) {
    const f = signFixture(t);
    let calls = 0;
    const status = await runCheckinAll({ ...f, fetchImpl: async () => { calls++; return Response.json(body); } });
    assert.equal(calls, 1, JSON.stringify(body));
    assert.equal(status.slots[0].stage, 'needs_manual');
    assert.equal(status.slots[0].signed, false);
    assert.ok(status.needsManual);
  }
});

test('先持久化 signed，领奖失败后仅重试领奖，奖励不重复累计', async t => {
  const f = signFixture(t);
  const calls = [];
  const fetchImpl = async url => {
    const action = new URL(url).pathname;
    calls.push(action);
    if (action === '/sign') return Response.json({ code: 0, data: { points: 2 } });
    const saved = read(f.file('cb-checkin-state.json')).slots.default;
    assert.equal(saved.stage, 'signed');
    assert.equal(saved.signed, true);
    return Response.json({ code: 0, data: { code: calls.length === 2 ? 500 : 0, points: 3 } });
  };
  const first = await runCheckinAll({ ...f, fetchImpl });
  assert.ok(first.slots[0].signed && first.needsManual && !first.allSigned);
  assert.equal(first.slots[0].pointsGained, 2);
  const second = await runCheckinAll({ ...f, fetchImpl });
  assert.equal(second.slots[0].stage, 'claimed');
  assert.equal(second.slots[0].pointsGained, 5);
  assert.ok(second.allSigned);
  assert.deepEqual(calls, ['/sign', '/claim', '/claim']);
});

test('签到在午夜前落盘，切换日期后不再发起领奖或提交旧表单', async t => {
  const f = signFixture(t);
  const before = new Date(2026, 6, 1, 23, 59, 59);
  t.mock.timers.enable({ apis: ['Date'], now: before.getTime() });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    rename(src, dst);
    if (dst === f.file('cb-checkin-state.json')) t.mock.timers.tick(2000);
  });
  let calls = 0;
  const status = await runCheckinAll({ ...f, fetchImpl: async () => { calls++; return Response.json({ ok: true }); } });
  assert.equal(calls, 1);
  assert.equal(status.date, '2026-07-02');
  assert.equal(status.signedCount, 0);
  assert.equal(read(f.file('cb-checkin-state.json')).slots.default.stage, 'signed');
  assert.throws(() => markSlotCheckedIn('default', { ...f, expectedDate: '2026-07-01' }), /日期/);
});

test('签到临时文件随机、独占、仅属主可读写，重命名失败不残留', t => {
  const f = fixture(t);
  const state = f.file('cb-checkin-state.json');
  fs.writeFileSync(state + '.tmp', 'keep');
  const writes = [];
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data, opts) => {
    if (typeof file === 'string' && file.endsWith('.tmp')) writes.push({ file, opts });
    return write(file, data, opts);
  });
  markSlotCheckedIn('default', f);
  t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed'); });
  assert.throws(() => markSlotCheckedIn('default', f), /rename failed/);
  assert.equal(writes.length, 2);
  assert.notEqual(writes[0].file, writes[1].file);
  for (const { file, opts } of writes) {
    assert.equal(path.dirname(file), f.runtimeDir);
    assert.equal(opts.flag, 'wx');
    assert.equal(opts.mode, 0o600);
    assert.ok(!fs.existsSync(file));
  }
  assert.equal(fs.readFileSync(state + '.tmp', 'utf8'), 'keep');
  assert.ok(getCheckinStatus(f).allSigned);
});

test('直连和签到均按实际响应字节限流，异常响应及时取消并释放流', async t => {
  mockKeys(t);
  for (const type of ['chunked', 'length', 'unauthorized']) {
    for (const signing of [false, true]) {
      let cancelled = false;
      const stream = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(type === 'chunked' ? 2097153 : 1)); },
        cancel() { cancelled = true; },
      });
      const fetchImpl = async () => new Response(stream, {
        headers: type === 'length' ? { 'Content-Length': '2097153' } : {}, status: type === 'unauthorized' ? 401 : 200,
      });
      if (signing) {
        assert.ok((await runCheckinAll({ ...signFixture(t), fetchImpl })).needsManual);
      } else {
        const res = await dispatchOpenAiCompat({ provider: FREE_API_PROVIDER_PRESETS[0], prompt: 'test', fetchImpl });
        assert.equal(res.ok, false);
      }
      assert.ok(cancelled);
      assert.equal(stream.locked, false);
    }
  }
});
