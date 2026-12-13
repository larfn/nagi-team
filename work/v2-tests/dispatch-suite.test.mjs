import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const pluginScripts = path.join(
  process.env.NAGI_TEST_PLUGIN_DIR ||
    path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team'),
  'scripts',
);

const resilience = await import(`file:///${path.join(pluginScripts, 'lib', 'resilience.mjs').replaceAll('\\', '/')}`);
const ofm = await import(`file:///${path.join(pluginScripts, 'ofm-dispatch.mjs').replaceAll('\\', '/')}`);
const codexMod = await import(`file:///${path.join(pluginScripts, 'codex-dispatch.mjs').replaceAll('\\', '/')}`);
const { runUnifiedDispatch } = await import(pathToFileURL(path.join(pluginScripts, 'nagi-dispatch.mjs')));
const { smartSlicePrompt } = await import(pathToFileURL(path.join(pluginScripts, 'lib/context-slicer.mjs')));
const { createDefaultConfig } = await import(pathToFileURL(path.join(pluginScripts, 'lib/config-store.mjs')));

function isolatedDispatch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-dispatch-test-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(createDefaultConfig()));
  const previous = new Map();
  function setEnv(name, value) {
    if (!previous.has(name)) previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  setEnv('USERPROFILE', root);
  setEnv('NAGI_PARENT_RUN_ID', undefined);
  t.after(() => {
    for (const [name, value] of previous) setEnv(name, value);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const run = (options) => runUnifiedDispatch({
    prompt: '分析这段代码', taskType: 'standard-code', force: true, cwd, configPath,
    runtimeDir: path.join(root, 'runtime'), healthPath: path.join(root, 'health.json'),
    teamMdPath: path.join(root, 'team.md'), ledgerPath: path.join(root, 'ledger.json'), ...options,
  });
  return { run, root, cwd, setEnv };
}

test('Windows Codex resolution prefers explicit config, WindowsApps, then PATH exe over cmd and extensionless shims',
  { skip: process.platform !== 'win32' }, (t) => {
    const { root, setEnv } = isolatedDispatch(t);
    const put = (rel, data = '') => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
      return file;
    };
    const cmd = put('npm/codex.cmd');
    put('npm/codex');
    const native = put('native/codex.exe');
    const older = put('WindowsApps/OpenAI.Codex_26.900.1.0_x64__test/app/resources/codex.exe');
    const desktop = put('WindowsApps/OpenAI.Codex_26.1209.5187.0_x64__test/app/resources/codex.exe');
    const newerBuild = put('WindowsApps/OpenAI.Codex_26.1209.5187.10_x64__test/app/resources/codex.exe');
    const configured = put('custom/codex.exe');
    const config = put('.codex/config.toml', `  # CODEX_CLI_PATH = '${older}'\n  CODEX_CLI_PATH = '${configured}'`);
    setEnv('NAGI_CODEX_BIN', undefined);
    setEnv('ProgramFiles', root);
    setEnv('PATH', [path.dirname(cmd), path.dirname(native), path.join(process.env.SystemRoot, 'System32')].join(';'));
    assert.equal(resilience.findCodexBinary(), configured);
    fs.writeFileSync(config, `# CODEX_CLI_PATH = '${configured}'`);
    assert.equal(resilience.findCodexBinary(), newerBuild);
    fs.unlinkSync(newerBuild);
    assert.equal(resilience.findCodexBinary(), desktop);
    fs.unlinkSync(desktop);
    assert.equal(resilience.findCodexBinary(), older);
    fs.unlinkSync(older);
    assert.equal(resilience.findCodexBinary().toLowerCase(), native.toLowerCase());
    fs.unlinkSync(native);
    assert.equal(resilience.findCodexBinary().toLowerCase(), cmd.toLowerCase());
    setEnv('NAGI_CODEX_BIN', configured);
    assert.equal(resilience.findCodexBinary(), configured);
    assert.equal(resilience.findCodexBinary(cmd), cmd);
  });

function installMockCodeBuddy(root, body) {
  const pkg = path.join(root, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'mock.cjs' }));
  fs.writeFileSync(path.join(pkg, 'mock.cjs'), body);
  return pkg;
}

test('unified rw selects staged isolation only for two real directories with no explicit scope', async (t) => {
  const { root, cwd, run } = isolatedDispatch(t);
  installMockCodeBuddy(root, `
    const { spawnSync } = require('node:child_process');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    const command = settings.hooks.PreToolUse[0].hooks[0].command;
    const hook = command.split('"')[3];
    const check = (tool_name, file_path) => {
      const input = JSON.stringify({ cwd: process.cwd(), tool_name, tool_input: { file_path } });
      const res = spawnSync(process.execPath, [hook], { encoding: 'utf8', input });
      return JSON.parse(res.stdout).hookSpecificOutput.permissionDecision;
    };
    const decisions = [
      check('Read', 'input/source.txt'), check('Edit', 'input/source.txt'),
      check('Write', 'output/new.txt'), check('Write', 'other.txt'),
    ];
    console.log(JSON.stringify({ type: 'result', result: decisions.join(',') }));
  `);
  fs.mkdirSync(path.join(cwd, 'input'));
  fs.writeFileSync(path.join(cwd, 'input/source.txt'), 'source');
  const check = async (scope, expected) => {
    const r = await run({ mode: 'rw', routes: ['codebuddy/hy4flash-free'], scope });
    assert.equal(r.ok, true, r.ticketMarkdown);
    assert.equal(r.content, expected);
  };
  await check([], 'allow,allow,allow,allow');
  fs.mkdirSync(path.join(cwd, 'output'));
  await check([], 'allow,deny,allow,deny');
  await check(['other.txt'], 'allow,deny,deny,allow');
  fs.renameSync(path.join(cwd, 'output'), path.join(cwd, 'target'));
  fs.symlinkSync(path.join(cwd, 'target'), path.join(cwd, 'output'), 'junction');
  await check([], 'allow,allow,deny,allow');
});

test('unified rw passes every scope to a CodeBuddy process in a normal project', async (t) => {
  const { root, cwd, run } = isolatedDispatch(t);
  installMockCodeBuddy(root, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const prompt = fs.readFileSync(0, 'utf8');
    assert.doesNotMatch(prompt, /没有任何文件或终端工具/);
    assert.equal(process.env.NAGI_CODEBUDDY_POLICY_MODE, 'workspace-rw');
    assert.deepEqual(JSON.parse(process.env.NAGI_CODEBUDDY_ALLOW_SCOPES), ['src', 'a.txt']);
    fs.writeFileSync('a.txt', 'done');
    console.log(JSON.stringify({type:'result',result:'ok'}));
  `);
  fs.mkdirSync(path.join(cwd, 'src'));
  const r = await run({ mode: 'rw', scope: ['src', 'a.txt'], routes: ['codebuddy/hy4flash-free'] });
  assert.equal(r.ok, true, r.ticketMarkdown);
  assert.equal(r.attempts[0].writeChangeStatus, 'changed');
  assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8'), 'done');
});

test('missing runtime surfaces actionable stderr once, including summary and risks', async (t) => {
  const { run } = isolatedDispatch(t);
  const r = await run({ routes: ['codebuddy/hy4flash-free', 'codebuddy/hy4flash'] });
  assert.equal(r.ok, false);
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0].errorCategory, 'preflight-error');
  for (const s of [r.attempts[0].errorMessage, r.ticket.summary, r.ticket.risks]) assert.match(s, /ENOENT.*package\.json/);
});

test('broken CodeBuddy package metadata and loader failures skip the remaining channel', async (t) => {
  const { root, run } = isolatedDispatch(t);
  const pkg = installMockCodeBuddy(root, "console.error(\"Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'missing'\"); process.exitCode = 1;");
  const routes = ['codebuddy/hy4flash-free', 'codebuddy/hy4flash', 'codebuddy/minimax-m4'];
  for (const [manifest, reason] of [
    ['{bad json', /package\.json.*SyntaxError/],
    ['{}', /package\.json.*bin/],
    ['{"bin":{"codebuddy":" "}}', /package\.json.*bin/],
    ['{"bin":"mock.cjs"}', /Cannot find package/],
  ]) {
    fs.writeFileSync(path.join(pkg, 'package.json'), manifest);
    const r = await run({ routes });
    assert.equal(r.ok, false);
    assert.equal(r.attempts.length, 1);
    assert.equal(r.attempts[0].errorCategory, 'preflight-error');
    assert.match(r.attempts[0].errorMessage, reason);
  }
});

test('preflight skips the failed channel only, ro instructions follow text-only routes across relays', async (t) => {
  const { run } = isolatedDispatch(t);
  const routes = ['codebuddy/hy4flash-free', 'codebuddy/hy4flash', 'our-free-model/meta/muse-ember-1.1:free', 'codex/gpt-6.2-sol'];
  const seen = [];
  const r = await run({ routes, maxRelays: 3, runnerOverride: async ({ routeId, promptText, taskFilePath }) => {
    seen.push(routeId);
    assert.equal(fs.readFileSync(taskFilePath, 'utf8').trim(), promptText.trim());
    if (routeId.startsWith('codex/')) {
      assert.doesNotMatch(promptText, /纯文本模式/);
      return { ok: true, state: 'completed', content: 'ok' };
    }
    assert.match(promptText, /纯文本模式.*Read.*Glob.*Bash.*伪工具调用/);
    return { ok: false, errorCategory: 'preflight-error', errorMessage: '环境不可用' };
  } });
  assert.equal(r.ok, true);
  assert.deepEqual(seen, [routes[0], routes[2], routes[3]]);
  assert.match(r.ticket.risks, /环境不可用/);
  assert.match(smartSlicePrompt('长'.repeat(10000), 2000).text, /不要调用工具补读/);
});

test('Codex catalog rejection after turn start relays, but actual output or tool progress still blocks replay', async (t) => {
  const { root, run, setEnv } = isolatedDispatch(t);
  const script = path.join(root, 'catalog.cjs');
  fs.writeFileSync(script, `
    const args = process.argv.slice(2);
    const model = args[args.indexOf('-m') + 1];
    const send = (type, data={}) => console.log(JSON.stringify({type,...data}));
    if (!process.env.TEST_NO_THREAD) send('thread.started', {thread_id:'mock-catalog-' + process.pid});
    send('turn.started');
    if (model === 'gpt-6.2-sol') {
      send('item.completed', {item:{type:'agent_message',text:'relay succeeded'}});
      send('turn.completed');
    } else {
      send('item.started', {item:{type:process.env.TEST_ITEM || 'agent_message'}});
      if (process.env.TEST_TEXT) send('item.completed', {item:{type:'agent_message',text:process.env.TEST_TEXT}});
      const usage = {output_tokens: Number(process.env.TEST_TOKENS || 0)};
      send('turn.failed', {usage, error:{code:process.env.TEST_CODE, message:'catalog rejection'}});
      process.exitCode = 1;
    }
  `);
  const cmd = path.join(root, 'catalog.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  setEnv('NAGI_CODEX_BIN', cmd);
  const models = ['gpt-6.3-astra', 'gpt-6.2-sol'];
  const routes = models.map((m) => 'codex/' + m);
  setEnv('TEST_CODE', 'model_not_found');
  const native = await codexMod.dispatchCodex({ codexBin: cmd, models, prompt: 'test', outDir: root,
    healthPath: path.join(root, 'native-health.json'), totalMs: 5000 });
  assert.equal(native.attemptCount, 2);
  assert.equal(native.final.content, 'relay succeeded');
  setEnv('TEST_CODE', 'model_not_in_accessible_catalog');
  const r = await run({ routes });
  assert.equal(r.ok, true, r.ticketMarkdown);
  assert.equal(r.attempts[0].errorCategory, 'model-not-found');
  assert.equal(r.attempts[0].relayBlocked, null);
  assert.equal(r.attempts[1].route, routes[1]);
  setEnv('TEST_ITEM', 'command_execution');
  const blocked = await run({ routes });
  assert.equal(blocked.attempts.length, 1);
  assert.equal(blocked.attempts[0].relayBlocked, 'progress-made-resume-instead');
  const setup = { threadId: 'x', turnStartedMs: 1, firstEventMs: 2, errorCategory: 'model_not_found', realUsage: { totalTokens: 30 } };
  assert.equal(resilience.hasCodexProgress(setup), false);
  assert.equal(resilience.hasCodexProgress(setup, 'partial answer'), true);
  assert.equal(resilience.hasCodexProgress({ ...setup, outputTokens: 3 }), true);
  setEnv('TEST_NO_THREAD', '1');
  setEnv('TEST_CODE', 'model_not_found');
  // Each failure must reach the primary model regardless of earlier cooldowns.
  const freshRun = (name) => run({
    routes, runtimeDir: path.join(root, name), healthPath: path.join(root, name, 'health.json'),
  });
  for (const [key, value] of [['TEST_ITEM', 'command_execution'], ['TEST_TEXT', 'partial answer'], ['TEST_TOKENS', '3']]) {
    setEnv(key, value);
    const guarded = await freshRun(key);
    assert.equal(guarded.attempts.length, 1, key);
    assert.equal(guarded.attempts[0].route, routes[0]);
    assert.equal(guarded.attempts[0].threadId, null);
    assert.equal(guarded.attempts[0].relayBlocked, 'progress-made-resume-instead', key);
    setEnv(key, undefined);
  }
  const empty = await freshRun('no-progress');
  assert.equal(empty.ok, true, empty.ticketMarkdown);
  assert.equal(empty.attempts.length, 2);
  assert.equal(empty.attempts[0].relayBlocked, null);
  const noThread = { ...setup, threadId: null };
  assert.equal(resilience.hasCodexProgress(noThread), false);
  assert.equal(resilience.hasCodexProgress(noThread, 'partial answer'), true);
  assert.equal(resilience.hasCodexProgress({ ...noThread, hasOutputOrTool: true }), true);
  assert.equal(resilience.hasCodexProgress({ ...noThread, realUsage: { outputTokens: 1 } }), true);
});

test('OFM allowlist keeps strictly the 26 confirmed usable routes and excludes failed/unverified models', () => {
  assert.equal(ofm.CONFIRMED_KILO_IDS.length, 11);
  assert.equal(ofm.CONFIRMED_EAC_IDS.length, 13);
  assert.equal(ofm.CONFIRMED_MINIMAX_IDS.length, 2);
  assert.equal(ofm.CONFIRMED_OFM_ROUTES.size, 26);

  for (const excluded of [
    'our-free-model/google/gemma-4-31b-it:free',
    'our-free-model/liquid/lfm-3-1.7b:free',
    'minimax/MiniMax-M4',
    'our-free-model/nvidia/ising-calibration-1.5-31b',
    'our-free-model/mimo-v2.6-flash-free',
    'our-free-model/combo:recommended-free',
  ]) {
    assert.equal(ofm.CONFIRMED_OFM_ROUTES.has(excluded), false, `should exclude ${excluded}`);
  }
  assert.equal(ofm.CONFIRMED_OFM_ROUTES.has('our-free-model/meta/muse-ember-1.1:free'), true);
  assert.equal(ofm.CONFIRMED_OFM_ROUTES.has('minimax/MiniMax-M3.1-Flash'), true);
});

test('resilience classifies failures and manages circuit-breaker cooldowns', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-resilience-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const healthPath = path.join(tmp, 'health.json');

  assert.equal(resilience.classifyFailure({ message: "You’ve hit your usage limit." }), 'quota-exceeded');
  assert.equal(resilience.classifyFailure({ upstreamHttp: 402 }), 'quota-exceeded');
  assert.equal(resilience.classifyFailure({ http: 429 }), 'rate-limited');
  assert.equal(resilience.classifyFailure({ http: 401 }), 'auth-failed');
  assert.equal(resilience.classifyFailure({ transportCode: 'ECONNREFUSED' }), 'gateway-down');
  assert.equal(resilience.classifyFailure({ timedOut: true }), 'timed-out');

  const state = resilience.loadHealth(healthPath);
  const now = Date.now();
  const cd = resilience.recordRouteFailure(state, 'route-a', { category: 'rate-limited', retryAfter: '60', nowMs: now });
  assert.equal(cd.cooldownMs, 60_000);
  resilience.saveHealth(state, healthPath);

  const reloaded = resilience.loadHealth(healthPath);
  const ordered = resilience.orderRoutesByHealth(['route-a', 'route-b'], reloaded, { nowMs: now + 1000 });
  assert.deepEqual(ordered.active, ['route-b']);
  assert.equal(ordered.skipped.length, 1);
  assert.equal(ordered.skipped[0].route, 'route-a');

  // When all routes are cooling down, picks the earliest-expiring route.
  resilience.recordRouteFailure(reloaded, 'route-b', { category: 'quota-exceeded', nowMs: now });
  const allCooling = resilience.orderRoutesByHealth(['route-a', 'route-b'], reloaded, { nowMs: now + 1000 });
  assert.deepEqual(allCooling.active, ['route-a']);
});

test('findCodexBinary discovers codex.exe on this machine', () => {
  const bin = resilience.findCodexBinary();
  assert.ok(fs.existsSync(bin), `discovered path should exist: ${bin}`);
  assert.match(bin, /codex/i);
});

test('ofm-dispatch falls back to direct Kilo when local gateway refuses connection and skips 429 cooldowns', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-ofm-v2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const healthPath = path.join(tmp, 'health.json');

  const kiloCalls = [];
  const kiloServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { model } = JSON.parse(body);
    kiloCalls.push(model);
    if (model === 'meta/muse-ember-1.1:free') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '120' });
      res.end(JSON.stringify({ error: { code: 'RATE_LIMIT', message: 'rate limited' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model, choices: [{ delta: { content: 'DIRECT_KILO_OK' }, finish_reason: 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(kiloServer, 'listening');
  t.after(() => { kiloServer.closeAllConnections(); kiloServer.close(); });

  // Use a closed port as dead local OFM gateway.
  const deadServer = http.createServer().listen(0, '127.0.0.1');
  await once(deadServer, 'listening');
  const deadPort = deadServer.address().port;
  deadServer.close();

  const routes = [
    'our-free-model/meta/muse-ember-1.1:free',
    'our-free-model/nvidia/nemotron-3.5-lightning:free',
  ];

  // First dispatch: local gateway fails -> direct Kilo fallback -> primary 429 -> backup succeeds.
  const res1 = await ofm.dispatch({
    routes,
    endpoint: `http://127.0.0.1:${deadPort}/v1`,
    directKiloEndpoint: `http://127.0.0.1:${kiloServer.address().port}`,
    allowDirectKiloFallback: true,
    prompt: 'hello',
    firstMs: 2000,
    extendedMs: 2000,
    idleMs: 2000,
    totalMs: 5000,
    healthPath,
  });
  assert.equal(res1.observed.state, 'completed');
  assert.equal(res1.observed.channel, 'direct-kilo');
  assert.equal(res1.content, 'DIRECT_KILO_OK');
  assert.deepEqual(kiloCalls, ['meta/muse-ember-1.1:free', 'nvidia/nemotron-3.5-lightning:free']);

  // Second dispatch: primary is now in 120s cooldown, so it is skipped immediately!
  kiloCalls.length = 0;
  const res2 = await ofm.dispatch({
    routes,
    endpoint: `http://127.0.0.1:${deadPort}/v1`,
    directKiloEndpoint: `http://127.0.0.1:${kiloServer.address().port}`,
    allowDirectKiloFallback: true,
    forceDirectKilo: true,
    prompt: 'hello again',
    firstMs: 2000,
    extendedMs: 2000,
    idleMs: 2000,
    totalMs: 5000,
    healthPath,
  });
  assert.equal(res2.observed.state, 'completed');
  assert.deepEqual(kiloCalls, ['nvidia/nemotron-3.5-lightning:free']);
});

test('codex-dispatch handles proxy flags, usage-limit circuit breaker, and timeout fallback', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-v2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mockScript = path.join(tmp, 'mock-codex.cjs');
  fs.writeFileSync(mockScript, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const model = args[args.indexOf('-m') + 1];
    const outFile = args[args.indexOf('-o') + 1];
    const stdin = fs.readFileSync(0, 'utf8');
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-' + model }));
    console.log(JSON.stringify({ type: 'turn.started' }));
    if (model === 'hang-model') {
      setInterval(() => {}, 1000);
      return;
    }
    if (model === 'quota-model') {
      console.log(JSON.stringify({ type: 'error', message: "You’ve hit your usage limit. Upgrade to Pro." }));
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You’ve hit your usage limit." } }));
      process.exit(1);
    }
    const reply = 'OK:' + model + ':' + stdin.trim() + ':proxy=' + args.includes('respect_system_proxy');
    fs.writeFileSync(outFile, reply, 'utf8');
    console.log(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: reply } }));
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
  `);
  const mockCmd = path.join(tmp, 'mock-codex.cmd');
  fs.writeFileSync(mockCmd, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`);

  // Case 1: timeout on primary -> fallback succeeds.
  const out1 = path.join(tmp, 'run-fallback');
  fs.mkdirSync(out1);
  const health1 = path.join(tmp, 'health1.json');
  const r1 = await codexMod.dispatchCodex({
    codexBin: mockCmd,
    models: ['hang-model', 'gpt-6.2-sol'],
    prompt: '中文测试',
    outDir: out1,
    firstMs: 800,
    idleMs: 800,
    totalMs: 4000,
    healthPath: health1,
  });
  assert.equal(r1.attemptCount, 2);
  assert.equal(r1.final.observed.state, 'completed');
  assert.equal(r1.final.observed.threadId, 'thr-gpt-6.2-sol');
  assert.equal(r1.final.content, 'OK:gpt-6.2-sol:中文测试:proxy=true');

  // Case 2: quota-exceeded stops immediately and cools down all candidate Codex models.
  const out2 = path.join(tmp, 'run-quota');
  fs.mkdirSync(out2);
  const health2 = path.join(tmp, 'health2.json');
  const r2 = await codexMod.dispatchCodex({
    codexBin: mockCmd,
    models: ['quota-model', 'gpt-6.2-sol'],
    prompt: 'test',
    outDir: out2,
    firstMs: 2000,
    idleMs: 2000,
    totalMs: 5000,
    healthPath: health2,
  });
  assert.equal(r2.attemptCount, 1);
  assert.equal(r2.final.observed.errorCategory, 'quota-exceeded');
  const h2 = resilience.loadHealth(health2);
  assert.ok(h2.routes['codex/quota-model'].cooldownUntil);
  assert.ok(h2.routes['codex/gpt-6.2-sol'].cooldownUntil);
});

test('codebuddy-text.cjs supports --idle-seconds and automatic --fallback on hang', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-cb-v2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const pkg = path.join(profile, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codebuddy: 'bin/codebuddy' } }));
  fs.writeFileSync(path.join(pkg, 'bin/codebuddy'), `
    const modelArg = process.argv.find((a) => a.startsWith('--model='));
    if (modelArg === '--model=hang-cb') {
      setInterval(() => {}, 1000);
      return;
    }
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', providerData: { model: 'fallback-ok' }, result: 'CB_FALLBACK_OK' }));
  `);
  fs.writeFileSync(path.join(root, 'task.md'), '测试回退', 'utf8');
  const launcher = path.join(pluginScripts, 'codebuddy-text.cjs');
  const run = spawnSync(
    process.execPath,
    [
      launcher,
      '--task', 'task.md',
      '--model', 'hang-cb',
      '--fallback', 'hy4flash-free',
      '--idle-seconds', '1',
      '--timeout-seconds', '10',
      '--out-dir', 'cb-out',
      '--health-file', path.join(root, 'health.json'),
    ],
    { cwd: root, env: { ...process.env, USERPROFILE: profile }, encoding: 'utf8', timeout: 20000 },
  );
  assert.equal(run.status, 0, run.stderr);
  const status = JSON.parse(fs.readFileSync(path.join(root, 'cb-out', 'status.json'), 'utf8'));
  assert.equal(status.attemptCount, 2);
  assert.equal(status.model, 'hy4flash-free');
  assert.equal(status.hasFinalResult, true);
  const attempts = fs.readFileSync(path.join(root, 'cb-out', 'attempts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(attempts[0].state, 'timed-out');
  assert.equal(attempts[0].timeoutStage, 'idle');
  assert.equal(attempts[1].state, 'exited');
});
